import { setTimeout as sleep } from "node:timers/promises";
import { type ExtensionAPI, settings, truncateHead, truncateHeadBytes } from "@oh-my-pi/pi-coding-agent";
import { isApprovalPublicUrl } from "@oh-my-pi/pi-coding-agent/tools/approval-targets";
import { parseReadUrlTarget } from "@oh-my-pi/pi-coding-agent/tools/fetch";
import { isRawSelector, resolveTailSelector } from "@oh-my-pi/pi-coding-agent/tools/read-selector";
import { cfgFetchEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { readBoundedJson } from "@oh-my-pi/pi-utils/bounded-json";

const ENDPOINT = "https://api.perplexity.ai/v1/context";
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 200 * 1024;
const MAX_OUTPUT_LINES = 1000;
const PAGE_CACHE_SIZE = 4;
const PAGE_CACHE_TTL_MS = 120_000;
const BATCH_WINDOW_MS = 50;
const MAX_BATCH_URLS = 10; // Per-request URL limit of the lowest usage tier.
const MAX_RETRIES = 5;
const MAX_RETRY_AFTER_S = 30;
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

type Batch = {
	live: boolean;
	urls: Map<string, PromiseWithResolvers<Page | Error>>;
	readers: number;
	controller: AbortController;
	timer: ReturnType<typeof setTimeout>;
};

/** POSTs one batch, waiting out 429s: the requests-per-second limit is shared by every session on the account. */
async function requestContext(body: string, apiKey: string, signal: AbortSignal): Promise<Response> {
	for (let attempt = 1; ; attempt++) {
		const response = await fetch(ENDPOINT, {
			method: "POST",
			redirect: "error",
			headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
			body,
			signal: AbortSignal.any([signal, AbortSignal.timeout(130_000)]),
		});
		if (response.status !== 429 || attempt > MAX_RETRIES) return response;
		const retryAfter = Number(response.headers.get("retry-after")) || 1;
		if (retryAfter > MAX_RETRY_AFTER_S) return response;
		await response.body?.cancel();
		// Jitter widens per attempt so competing sessions drift apart.
		await sleep(1000 * (retryAfter + Math.random() * attempt), undefined, { signal });
	}
}

async function fetchPages(urls: string[], apiKey: string, live: boolean, signal: AbortSignal): Promise<Array<Page | Error>> {
	const response = await requestContext(JSON.stringify({
		urls,
		formats: ["markdown"],
		markdown: { inline_links: true },
		timeout_ms: 120_000,
		...(live && { max_age_seconds: 0 }),
	}), apiKey, signal);
	if (!response.ok) {
		await response.body?.cancel();
		const hint = response.status === 401 || response.status === 403 ? " Check PERPLEXITY_API_KEY and its Context API access." : "";
		throw new Error(`Perplexity Context API returned HTTP ${response.status}.${hint}`);
	}
	const data = await readBoundedJson(response, MAX_RESPONSE_BYTES * urls.length) as ContextResponse;
	return urls.map((url, index) => {
		const result = data.results?.[index];
		if (result?.status?.type !== "ok") {
			const status = result?.status?.status_code;
			return new Error(`Perplexity Context could not read the URL: ${result?.status?.type ?? "missing result"}${status ? ` (HTTP ${status})` : ""}.`);
		}
		if (!result.markdown?.trim()) return new Error("Perplexity Context returned no Markdown for the URL.");
		return {
			markdown: result.markdown,
			finalUrl: result.metadata?.source_url ?? url,
			fetchedAt: result.metadata?.fetched_at,
			origin: result.metadata?.origin,
			cachedAt: Date.now(),
		};
	});
}

export default function (pi: ExtensionAPI) {
	const apiKey = process.env.PERPLEXITY_API_KEY?.trim();
	if (!apiKey) return;

	const pages = new Map<string, Page>();
	const open = new Map<boolean, Batch>();

	const close = (batch: Batch) => {
		clearTimeout(batch.timer);
		if (open.get(batch.live) === batch) open.delete(batch.live);
	};
	const flush = async (batch: Batch) => {
		close(batch);
		const slots = [...batch.urls.values()];
		try {
			const results = await fetchPages([...batch.urls.keys()], apiKey, batch.live, batch.controller.signal);
			slots.forEach((slot, index) => slot.resolve(results[index]!));
		} catch (error) {
			for (const slot of slots) slot.reject(error);
		}
	};
	/** Reads arriving within BATCH_WINDOW_MS share one request; it is aborted only once all of its readers are. */
	const load = async (url: string, live: boolean, signal?: AbortSignal): Promise<Page | Error> => {
		signal?.throwIfAborted();
		let batch = open.get(live);
		if (!batch) {
			const created: Batch = {
				live, urls: new Map(), readers: 0, controller: new AbortController(),
				timer: setTimeout(() => void flush(created), BATCH_WINDOW_MS),
			};
			open.set(live, batch = created);
		}
		const joined = batch;
		let slot = joined.urls.get(url);
		if (!slot) joined.urls.set(url, slot = Promise.withResolvers());
		joined.readers++;
		const aborted = Promise.withResolvers<never>();
		const onAbort = () => {
			aborted.reject(signal!.reason);
			if (--joined.readers) return;
			close(joined);
			joined.controller.abort();
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		const result = Promise.race([slot.promise, aborted.promise]);
		if (joined.urls.size === MAX_BATCH_URLS && open.get(live) === joined) void flush(joined);
		try {
			return await result;
		} finally {
			signal?.removeEventListener("abort", onAbort);
		}
	};

	const z = pi.zod;
	pi.registerTool({
		name: "read",
		label: "Read",
		loadMode: "essential",
		approval: "read",
		readsSkillUris: true,
		description: "Read local files, directories, documents, archives, images, internal URIs and web URLs. Local text uses OMP read and hashline anchors when available. Public web pages use Perplexity Context; join up to 10 web URLs with `;` to read them in one call. Append :N, :N-M, :N+K, comma-separated ranges or :-N to page through text. Use :raw for the native raw read. See help://read/sources for other selectors.",
		parameters: z.object({
			path: z.string().describe("Local path, internal URI, or URL. Put selectors at the end of the path."),
			live: z.boolean().optional().describe("For a public web page, ask Perplexity to fetch a fresh copy."),
		}),
		async execute(_id, { path, live }, signal, onUpdate, ctx) {
			const nativeRead = () => {
				if (!ctx.invokeTool) throw new Error("The native read tool is unavailable in this session.");
				return ctx.invokeTool({ path }, { signal, onUpdate });
			};
			if (!cfgFetchEnabled.get(settings)) return nativeRead();
			const paths = path.split(";");
			if (paths.length > 10) return nativeRead();
			const targets = paths.map(item => parseReadUrlTarget(item.trim()));
			if (targets.some(target => !target || isRawSelector(target.sel))) return nativeRead();
			const entries = targets.map(target => {
				const url = new URL(/^https?:\/\//i.test(target!.path) ? target!.path : `https://${target!.path}`);
				if (/^https?:\/\/[^/?#]*@/i.test(url.href) || !isApprovalPublicUrl(url.href) || NATIVE_FILE.test(url.pathname)
					|| /^\s*[.\[{]/.test(url.searchParams.get("q") ?? "") || [...url.searchParams.keys()].some(name => CREDENTIAL_PARAM.test(name))) return undefined;
				url.hash = "";
				return { target: target!, url };
			});
			if (entries.some(entry => !entry)) return nativeRead();
			const valid = entries as Array<NonNullable<(typeof entries)[number]>>;
			const results: Array<Page | Error | undefined> = valid.map(({ target, url }) => {
				const cached = !live && target.sel.kind !== "none" ? pages.get(url.href) : undefined;
				return cached && Date.now() - cached.cachedAt < PAGE_CACHE_TTL_MS ? cached : undefined;
			});
			const missing = valid.map((_, index) => index).filter(index => !results[index]);
			if (missing.length) {
				const fetched = await Promise.all(missing.map(index => load(valid[index]!.url.href, live === true, signal)));
				missing.forEach((index, position) => { results[index] = fetched[position]; });
			}
			const output: string[] = [];
			for (let index = 0; index < valid.length; index++) {
				const { target, url } = valid[index]!;
				const page = results[index]!;
				if (page instanceof Error) {
					if (valid.length === 1) throw page;
					output.push(`URL: ${url.href}\nMethod: perplexity-context\nError: ${page.message}`);
					continue;
				}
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
				output.push(text);
			}
			const firstPage = results[0];
			return { content: [{ type: "text", text: output.join("\n\n---\n\n") }], details: {
				kind: "url", url: valid[0]!.url.href, method: "perplexity-context",
				...(valid.length === 1 && firstPage && !(firstPage instanceof Error) ? { finalUrl: firstPage.finalUrl, fetchedAt: firstPage.fetchedAt } : {}),
			} };
		},
	});
}
