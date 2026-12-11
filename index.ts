import { type ExtensionAPI, settings, truncateHead, truncateHeadBytes } from "@oh-my-pi/pi-coding-agent";
import { isApprovalPublicUrl } from "@oh-my-pi/pi-coding-agent/tools/approval-targets";
import { parseReadUrlTarget } from "@oh-my-pi/pi-coding-agent/tools/fetch";
import { isRawSelector, resolveTailSelector } from "@oh-my-pi/pi-coding-agent/tools/read-selector";
import { cfgFetchEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { readBoundedJson } from "@oh-my-pi/pi-utils/bounded-json";

const ENDPOINT = "https://api.perplexity.ai/v1/context";
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 50 * 1024;
const MAX_OUTPUT_LINES = 300;
const PAGE_CACHE_SIZE = 4;
const PAGE_CACHE_TTL_MS = 120_000;
const NATIVE_FILE = /\.(?:pdf|docx?|pptx?|xlsx?|rtf|epub|ipynb|sqlite[23]?|db|jsonl?|xml|csv|svg|png|jpe?g|gif|webp|avif|mp[34]|webm|zip|jar|whl|gz|bz2|xz|zst|tar|7z|rar)(?::|$)/i;
const CREDENTIAL_PARAM = /^(?:access[_-]?token|token|api[_-]?key|sig|signature|x-(?:amz|goog)-signature)$/i;

type ContextResponse = {
	results?: Array<{
		markdown?: string;
		metadata?: { source_url?: string; fetched_at?: string; origin?: string };
		status?: { type?: string; status_code?: number };
	}>;
};

type Page = { markdown: string; finalUrl: string; fetchedAt?: string; origin?: string; cachedAt: number };

async function fetchPage(url: string, apiKey: string, live: boolean, signal?: AbortSignal): Promise<Page> {
	const deadline = AbortSignal.timeout(45_000);
	const response = await fetch(ENDPOINT, {
		method: "POST",
		redirect: "error",
		headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
		body: JSON.stringify({
			urls: [url],
			formats: ["markdown"],
			markdown: { inline_links: true },
			timeout_ms: 40_000,
			...(live && { max_age_seconds: 0 }),
		}),
		signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
	});
	if (!response.ok) {
		await response.body?.cancel();
		const hint = response.status === 401 || response.status === 403 ? " Check PERPLEXITY_API_KEY and its Context API access." : "";
		throw new Error(`Perplexity Context API returned HTTP ${response.status}.${hint}`);
	}
	const data = await readBoundedJson(response, MAX_RESPONSE_BYTES) as ContextResponse;
	const result = data.results?.[0];
	if (result?.status?.type !== "ok") {
		const status = result?.status?.status_code;
		throw new Error(`Perplexity Context could not read the URL: ${result?.status?.type ?? "missing result"}${status ? ` (HTTP ${status})` : ""}.`);
	}
	if (!result.markdown?.trim()) throw new Error("Perplexity Context returned no Markdown for the URL.");
	return {
		markdown: result.markdown,
		finalUrl: result.metadata?.source_url ?? url,
		fetchedAt: result.metadata?.fetched_at,
		origin: result.metadata?.origin,
		cachedAt: Date.now(),
	};
}

export default function (pi: ExtensionAPI) {
	const apiKey = process.env.PERPLEXITY_API_KEY?.trim();
	if (!apiKey) return;

	const pages = new Map<string, Page>();
	const z = pi.zod;
	pi.registerTool({
		name: "read",
		label: "Read",
		loadMode: "essential",
		approval: "read",
		readsSkillUris: true,
		description: "Read local files, directories, documents, archives, images, internal URIs and web URLs. Local text uses OMP read and hashline anchors when available. Public web pages use Perplexity Context. Append :N, :N-M, :N+K, comma-separated ranges or :-N to page through text. Use :raw for the native raw read. See help://read/sources for other selectors.",
		parameters: z.object({
			path: z.string().describe("Local path, internal URI, or URL. Put selectors at the end of the path."),
			live: z.boolean().optional().describe("For a public web page, ask Perplexity to fetch a fresh copy."),
		}),
		async execute(_id, { path, live }, signal, onUpdate, ctx) {
			const nativeRead = () => {
				if (!ctx.invokeTool) throw new Error("The native read tool is unavailable in this session.");
				return ctx.invokeTool({ path }, { signal, onUpdate });
			};
			if (path.includes(";") || !cfgFetchEnabled.get(settings)) return nativeRead();
			const target = parseReadUrlTarget(path);
			if (!target || isRawSelector(target.sel)) return nativeRead();

			const url = new URL(/^https?:\/\//i.test(target.path) ? target.path : `https://${target.path}`);
			if (/^https?:\/\/[^/?#]*@/i.test(url.href) || !isApprovalPublicUrl(url.href) || NATIVE_FILE.test(url.pathname)
				|| /^\s*[.\[{]/.test(url.searchParams.get("q") ?? "") || [...url.searchParams.keys()].some(name => CREDENTIAL_PARAM.test(name))) {
				return nativeRead();
			}
			url.hash = "";
			const cached = !live && target.sel.kind !== "none" ? pages.get(url.href) : undefined;
			const page = cached && Date.now() - cached.cachedAt < PAGE_CACHE_TTL_MS
				? cached : await fetchPage(url.href, apiKey, live === true, signal);
			pages.delete(url.href);
			if (pages.size === PAGE_CACHE_SIZE) pages.delete(pages.keys().next().value!);
			pages.set(url.href, page);

			const lines = page.markdown.split(/\r?\n/);
			if (lines.at(-1) === "") lines.pop();
			const selected = resolveTailSelector(target.sel, lines.length);
			const ranges = selected.kind === "lines" ? selected.ranges : [{ startLine: 1, endLine: undefined }];
			const sections: string[] = [];
			let linesLeft = MAX_OUTPUT_LINES;
			let bytesLeft = MAX_OUTPUT_BYTES;
			for (const [index, { startLine, endLine }] of ranges.entries()) {
				if (startLine > lines.length) {
					sections.push(`[Line ${startLine} is past the end of the page (${lines.length} lines).]`);
					continue;
				}
				const last = Math.min(endLine ?? lines.length, lines.length);
				const text = lines.slice(startLine - 1, Math.min(last, startLine - 1 + linesLeft)).join("\n");
				const preview = truncateHead(text, { maxBytes: bytesLeft, maxLines: linesLeft });
				if (preview.firstLineExceedsLimit && sections.length === 0) {
					sections.push(truncateHeadBytes(text, bytesLeft).text);
					sections.push(`[Line ${startLine} exceeds the ${MAX_OUTPUT_BYTES / 1024} KiB display limit.]`);
					break;
				}
				sections.push(preview.content);
				const shown = preview.outputLines ?? preview.totalLines;
				linesLeft -= shown;
				bytesLeft -= preview.outputBytes ?? preview.totalBytes;
				const next = startLine + shown <= last ? startLine + shown : ranges[index + 1]?.startLine;
				if (next !== undefined && (next <= last || linesLeft <= 0 || bytesLeft <= 0)) {
					sections.push(`[Showing through line ${startLine + shown - 1} of ${lines.length}. Continue with ${target.path}:${next}-.]`);
					break;
				}
			}
			const notes = [page.origin, page.fetchedAt].filter(Boolean).join(" · ");
			const text = `URL: ${page.finalUrl}\nMethod: perplexity-context${notes ? `\nFetched: ${notes}` : ""}\n\n---\n\n${sections.join("\n\n")}`;
			return { content: [{ type: "text", text }], details: { kind: "url", url: url.href, finalUrl: page.finalUrl, method: "perplexity-context", fetchedAt: page.fetchedAt } };
		},
	});
}
