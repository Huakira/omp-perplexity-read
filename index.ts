import { readFileSync } from "node:fs";
import { type ExtensionAPI, settings, truncateHead, truncateHeadBytes } from "@oh-my-pi/pi-coding-agent";
import { isApprovalPublicUrl } from "@oh-my-pi/pi-coding-agent/tools/approval-targets";
import { parseReadUrlTarget } from "@oh-my-pi/pi-coding-agent/tools/fetch";
import { isRawSelector, resolveTailSelector } from "@oh-my-pi/pi-coding-agent/tools/read-selector";
import { cfgFetchEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";

const MCPHUB_BASE_URL = (process.env.OMP_MCPHUB_URL?.trim() || "http://127.0.0.1:3300").replace(/\/+$/, "");
const MCPHUB_TOKEN_FILE = process.env.OMP_MCPHUB_TOKEN_FILE?.trim() || "/opt/mcphub/client-token";
const MCPHUB_PROTOCOL_VERSION = "2025-11-25";
const MAX_OUTPUT_BYTES = 200 * 1024;
const MAX_OUTPUT_LINES = 1000;
const PAGE_CACHE_SIZE = 4;
const PAGE_CACHE_TTL_MS = 120_000;
const MAX_URLS = 10;
const DEFAULT_FETCH_TIMEOUT_MS = 12_000;
const FETCH_TIMEOUT_MS = (() => {
	const raw = process.env.OMP_WEBFETCH_TIMEOUT_MS?.trim();
	if (!raw) return DEFAULT_FETCH_TIMEOUT_MS;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_FETCH_TIMEOUT_MS;
})();
const NATIVE_FILE = /\.(?:pdf|docx?|pptx?|xlsx?|rtf|epub|ipynb|sqlite[23]?|db|jsonl?|xml|csv|svg|png|jpe?g|gif|webp|avif|mp[34]|webm|zip|jar|whl|gz|bz2|xz|zst|tar|7z|rar)(?::|$)/i;
const CREDENTIAL_PARAM = /^(?:access[_-]?token|token|api[_-]?key|sig|signature|x-(?:amz|goog)-signature)$/i;

type Page = {
	markdown: string;
	finalUrl: string;
	provider: string;
	fetchedAt?: string;
	origin?: string;
	cachedAt: number;
};

type McpResponse = {
	result?: { content?: Array<{ type?: string; text?: string }>; isError?: boolean };
	error?: { message?: string };
};

type RpcResponse = {
	result?: McpResponse["result"];
	error?: { code?: number; message?: string };
};

type RpcHttpResponse = { status: number; headers: Headers; text: string };

let cachedToken: string | undefined;
const sessions = new Map<string, Promise<string>>();

function mcphubToken(): string {
	const fromEnv = process.env.OMP_MCPHUB_TOKEN?.trim();
	if (fromEnv) return fromEnv;
	if (!cachedToken) {
		try {
			cachedToken = readFileSync(MCPHUB_TOKEN_FILE, "utf8").trim();
		} catch {
			throw new Error(`MCPHub token is unavailable: set OMP_MCPHUB_TOKEN or write ${MCPHUB_TOKEN_FILE}.`);
		}
	}
	if (!cachedToken) throw new Error(`MCPHub token is empty: set OMP_MCPHUB_TOKEN or write ${MCPHUB_TOKEN_FILE}.`);
	return cachedToken;
}

async function postRpc(path: string, body: unknown, headers: Record<string, string>, timeoutMs: number, signal?: AbortSignal): Promise<RpcHttpResponse> {
	const timeout = AbortSignal.timeout(timeoutMs);
	const response = await fetch(`${MCPHUB_BASE_URL}${path}`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			Authorization: `Bearer ${mcphubToken()}`,
			...headers,
		},
		body: JSON.stringify(body),
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
	});
	return { status: response.status, headers: response.headers, text: await response.text() };
}

function parseRpcMessages(raw: string): RpcResponse[] {
	const trimmed = raw.trim();
	const messages: RpcResponse[] = [];
	if (!trimmed) return messages;
	if (trimmed.startsWith("event:") || /\ndata:/.test(trimmed)) {
		for (const block of trimmed.split(/\r?\n\r?\n/)) {
			const data = block.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trim()).join("\n");
			if (!data) continue;
			try { messages.push(JSON.parse(data) as RpcResponse); } catch { /* ignore non-JSON event */ }
		}
		if (!messages.length) {
			try { messages.push(JSON.parse(trimmed) as RpcResponse); } catch { /* handled by caller */ }
		}
		return messages;
	}
	try { messages.push(JSON.parse(trimmed) as RpcResponse); } catch { /* handled by caller */ }
	return messages;
}

async function openSession(path: string, clientName: string, timeoutMs: number, signal?: AbortSignal): Promise<string> {
	const init = await postRpc(path, {
		jsonrpc: "2.0",
		id: 1,
		method: "initialize",
		params: { protocolVersion: MCPHUB_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: clientName, version: "0.2.0" } },
	}, {}, timeoutMs, signal);
	const sessionId = init.headers.get("Mcp-Session-Id");
	if (init.status < 200 || init.status >= 300 || !sessionId) throw new Error(`MCPHub initialize failed (HTTP ${init.status}).`);
	const ready = await postRpc(path, { jsonrpc: "2.0", method: "notifications/initialized" }, {
		"Mcp-Session-Id": sessionId,
		"MCP-Protocol-Version": MCPHUB_PROTOCOL_VERSION,
	}, timeoutMs, signal);
	if (ready.status < 200 || ready.status >= 300) throw new Error(`MCPHub initialized notification failed (HTTP ${ready.status}).`);
	return sessionId;
}

async function getSession(path: string, clientName: string, timeoutMs: number, signal?: AbortSignal): Promise<string> {
	let pending = sessions.get(path);
	if (!pending) {
		pending = openSession(path, clientName, timeoutMs, signal);
		sessions.set(path, pending);
		pending.catch(() => { if (sessions.get(path) === pending) sessions.delete(path); });
	}
	return pending;
}

async function callMcphubTool(
	path: string,
	toolName: string,
	args: Record<string, unknown>,
	opts: { clientName: string; timeoutMs: number; signal?: AbortSignal },
): Promise<string> {
	for (let attempt = 0; attempt < 2; attempt++) {
		const sessionId = await getSession(path, opts.clientName, opts.timeoutMs, opts.signal);
		const response = await postRpc(path, {
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: toolName, arguments: args },
		}, { "Mcp-Session-Id": sessionId, "MCP-Protocol-Version": MCPHUB_PROTOCOL_VERSION }, opts.timeoutMs, opts.signal);
		const messages = parseRpcMessages(response.text);
		const sessionProblem = response.status === 404 || messages.some(message => message.error?.message && /session/i.test(message.error.message));
		if (attempt === 0 && sessionProblem) {
			sessions.delete(path);
			continue;
		}
		if (response.status < 200 || response.status >= 300) throw new Error(`MCPHub webfetch returned HTTP ${response.status}.`);
		if (!messages.length) throw new Error("MCPHub webfetch returned an invalid MCP response.");
		const rpc = messages.find(message => message.error) ?? messages.find(message => message.result);
		if (rpc?.error?.message) throw new Error(`MCPHub webfetch error: ${rpc.error.message}`);
		const result = rpc?.result;
		const text = result?.content?.map(item => item.text ?? "").join("\n") ?? "";
		if (result?.isError) throw new Error(text || "MCPHub webfetch failed.");
		return text;
	}
	throw new Error("MCPHub webfetch call failed.");
}

async function fetchPage(url: string, live: boolean, signal: AbortSignal): Promise<Page> {
	const text = await callMcphubTool("/mcp/webfetch", "fetch", { url, ...(live ? { live: true } : {}) }, {
		clientName: "omp-read",
		timeoutMs: FETCH_TIMEOUT_MS,
		signal,
	});
	const separator = "\n\n---\n\n";
	const at = text.indexOf(separator);
	const header = at === -1 ? text : text.slice(0, at);
	const markdown = at === -1 ? "" : text.slice(at + separator.length);
	const fields = new Map<string, string>();
	for (const line of header.split(/\r?\n/)) {
		const match = /^([A-Za-z][A-Za-z ]*):\s?(.*)$/.exec(line);
		if (match) fields.set(match[1]!, match[2]!);
	}
	const provider = fields.get("Provider") ?? "";
	if (provider === "none" || !markdown.trim()) {
		const reason = fields.get("Error") || (provider ? `provider ${provider} returned no Markdown` : "no content");
		throw new Error(`MCPHub webfetch could not read the URL: ${reason}`);
	}
	const fetched = fields.get("Fetched");
	let origin: string | undefined;
	let fetchedAt: string | undefined;
	if (fetched) {
		const parts = fetched.split(" · ");
		if (parts.length >= 2) {
			origin = parts[0];
			fetchedAt = parts.slice(1).join(" · ");
		} else if (/^\d{4}-\d{2}-\d{2}/.test(parts[0]!)) {
			fetchedAt = parts[0];
		} else {
			origin = parts[0];
		}
	}
	return {
		markdown,
		finalUrl: fields.get("URL") || url,
		provider,
		fetchedAt,
		origin,
		cachedAt: Date.now(),
	};
}

export default function (pi: ExtensionAPI) {
	const pages = new Map<string, Page>();

	const load = async (url: string, live: boolean, signal?: AbortSignal): Promise<Page | Error> => {
		signal?.throwIfAborted();
		try {
			return await fetchPage(url, live, signal ?? new AbortController().signal);
		} catch (error) {
			return error instanceof Error ? error : new Error(String(error));
		}
	};

	const z = pi.zod;
	pi.registerTool({
		name: "read",
		label: "Read",
		loadMode: "essential",
		approval: "read",
		readsSkillUris: true,
		description: "Read local files, directories, documents, archives, images, internal URIs and web URLs. Local text uses OMP read and hashline anchors when available. Public web pages use MCPHub webfetch (Perplexity Context, then Firecrawl, then Bright Data fallback); join up to 10 web URLs with `;` to read them in one call. Append :N, :N-M, :N+K, comma-separated ranges or :-N to page through text. Use :raw for the native raw read. See help://read/sources for other selectors.",
		parameters: z.object({
			path: z.string().describe("Local path, internal URI, or URL. Put selectors at the end of the path."),
			live: z.boolean().optional().describe("For a public web page, ask MCPHub webfetch to fetch a fresh copy."),
		}),
		async execute(_id, { path, live }, signal, onUpdate, ctx) {
			const nativeRead = () => {
				if (!ctx.invokeTool) throw new Error("The native read tool is unavailable in this session.");
				return ctx.invokeTool({ path }, { signal, onUpdate });
			};
			if (!cfgFetchEnabled.get(settings)) return nativeRead();
			const paths = path.split(";");
			if (paths.length > MAX_URLS) return nativeRead();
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
					output.push(`URL: ${url.href}\nMethod: mcphub-webfetch\nError: ${page.message}`);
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
				const text = `URL: ${page.finalUrl}\nProvider: ${page.provider}${notes ? `\nFetched: ${notes}` : ""}\n\n---\n\n${sections.join("\n\n")}`;
				output.push(text);
			}
			const firstPage = results[0];
			return {
				content: [{ type: "text", text: output.join("\n\n---\n\n") }],
				details: {
					kind: "url", url: valid[0]!.url.href, method: "mcphub-webfetch",
					...(valid.length === 1 && firstPage && !(firstPage instanceof Error)
						? { finalUrl: firstPage.finalUrl, fetchedAt: firstPage.fetchedAt, provider: firstPage.provider }
						: {}),
				},
			};
		},
	});
}
