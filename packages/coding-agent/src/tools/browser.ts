import { type } from "@oh-my-pi/omptype";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { getWebKitHostPath, isRecord, logger, untilAborted } from "@oh-my-pi/pi-utils";
import type { EvalPreludeContext, HostEvalPreludeDefinition } from "../eval/preludes";
import type { ToolSession } from "../sdk";
import { enforceInlineByteCap } from "./streaming-output";
import { resolveCmuxKind } from "./browser/cmux/rpc";
import { type CdpTarget, describeCdpTargets, listCdpTargets, normalizeAppArgs } from "./browser/attach";
import {
	acquireBrowser,
	browserKey,
	type BrowserKind,
	type BrowserKindTag,
	holdBrowser,
	normalizeConnectedCdpUrl,
	releaseBrowser,
} from "./browser/registry";
import { ensureChromiumExecutable } from "./browser/launch";
import { type EmulationViewport, viewportSchema } from "./browser/emulation";
import { sameAddress } from "./browser/navigation";
import { resolveInitScriptSources } from "./browser/open-options";
import type { BrowserRelayGuidance } from "./browser/prelude-definition";
import { isRelayOnly, type RelayKind, resolveRelayEndpoint, selectRelayKind } from "./browser/relay/kind";
import { relayExtensionNotice, resolveWslRelay } from "./browser/relay/probe";
import { getWslNetworkingMode } from "./browser/relay/wsl-networking";
import { describeTernTargets, listTernBlocks, type TernTarget, ternTargets } from "./browser/tern/blocks";
import { resolveTernKind } from "./browser/tern/kind";
import { ownsTerminal } from "./browser/terminal-owner";
import { installWebKitEngine, webKitEngineToInstall } from "./browser/webkit/install";
import { resolveWebKitKind } from "./browser/webkit/kind";
import type { AriaSnapshotOptions } from "./browser/aria/aria-snapshot";
import type { ScreenshotResult } from "./browser/tab-protocol";
import type { OutputMeta } from "./output-meta-format";
import type { Viewport } from "puppeteer-core";
import {
	type AcquireTabResult,
	acquireTab,
	cancelIdleCloseForOwner,
	getTab,
	listTabs,
	releaseAllTabs,
	releaseTabsForOwner,
	releaseIdleTabsForOwner,
	releaseTab,
	retainManagedTab,
	runInTab,
	showManagedTab,
	type TabSession,
	ternBlocksTaken,
} from "./browser/tab-supervisor";
import { parseTabCall, tabCallBudgetSeconds } from "./browser/tab-call";
import { resolveToCwd } from "./path-utils";
import { renderFunctionRun, renderStatusCallChain } from "./run-code";
import { ToolAbortError, throwIfAborted } from "./tool-errors";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";
import { clampTimeout } from "./tool-timeouts";

import {
	cfgBrowserCdpUrl,
	cfgBrowserCmux,
	cfgBrowserIdleCloseSec,
	cfgBrowserRelay,
	cfgBrowserRelayUrl,
	cfgBrowserTern,
	cfgBrowserWebKitPath,
} from "./browser/settings";
import { cfgToolsMaxTimeout } from "./settings";

export type { AriaSnapshotOptions } from "./browser/aria/aria-snapshot";

/** First-use boundary for the generated Playwright ARIA evaluator bundle. */
export function buildAriaSnapshotScript(selector: string | undefined, options: AriaSnapshotOptions = {}): string {
	return require("./browser/aria/aria-snapshot").buildAriaSnapshotScript(selector, options);
}

/** First-use boundary for ARIA-ref parsing; keeps evaluator construction out of tool registration. */
export function parseAriaRefSelector(selector: string): string | null {
	return require("./browser/aria/aria-snapshot").parseAriaRefSelector(selector);
}

export { cmuxSnapshotToObservation, mapWaitUntil, resolveCmuxKind, serializeEval } from "./browser/cmux/rpc";
export { CmuxSocketClient } from "./browser/cmux/socket-client";
export {
	extractMarkdownOutline,
	extractReadableFromHtml,
	filterMarkdownSections,
	type ReadableExtractOptions,
	type ReadableFormat,
	type ReadableResult,
} from "./browser/readable";
export {
	ariaSnapshotBaselineKey,
	collectAriaSnapshotRefs,
	diffAriaSnapshot,
	postProcessAriaSnapshot,
	type AriaSnapshotBaseline,
	type AriaSnapshotDiffResult,
	type SnapshotPostProcessOptions,
} from "./browser/snapshot-plus";
export { isRelayOnly, type RelayKind, resolveRelayKind } from "./browser/relay/kind";
export { type TernKind, resolveTernKind } from "./browser/tern/kind";
export { resolveWebKitKind, type WebKitKind } from "./browser/webkit/kind";
export type { Observation, ObservationEntry } from "./browser/tab-protocol";

const DEFAULT_TAB_NAME = "main";
const BROWSER_RUN_SCOPE: readonly string[] = ["tab", "page", "browser", "wait", "assert"];

/** Browsers `app` names by keyword; any other `app` is a CDP endpoint URL or an executable path. */
const APP_KEYWORDS: readonly string[] = ["relay", "tern", "webkit", "chromium", "own", "auto"];

/** A `scheme://` string names a CDP endpoint to attach to; Windows drive paths (`C:\`) do not match. */
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

/** Object form of `app`, normalized onto the keyword/URL/path string, `argv`, and `target`. */
const appObjectSchema = type({
	"path?": type("string").describe("external executable; incompatible with managed open"),
	"cdp_url?": type("string").describe("external CDP endpoint; incompatible with managed open"),
	"relay?": type("boolean").describe("use the user's browser relay; false opts out of configured relay"),
	"tern?": type("boolean").describe("targets: select Tern; open: only false is accepted"),
	"args?": type("string[]").describe("external executable arguments; incompatible with managed open"),
	"target?": type("string").describe("relay page selector for open; native or relay page selector for targets"),
});

const tabCallStepSchema = type({
	method: "string",
	args: "unknown[]",
});

const browserSchema = type({
	action: type("'open' | 'close' | 'run' | 'call' | 'tabs' | 'targets'").describe("operation"),
	"name?": type("string").describe("tab id (default 'main')"),
	"url?": type("string").describe("url to open"),
	"app?": type("string")
		.or(appObjectSchema)
		.describe(
			"browser to drive: 'relay' (the user's Chrome), 'webkit' (omp's WebKit, explicit only), 'chromium', 'own', or 'auto' (managed visible global Chromium, skipping a configured relay); for targets also 'tern', a CDP endpoint URL, or an executable path. The object form {relay, tern, target, cdp_url, path, args} is accepted too.",
		),
	"argv?": type("string[]").describe("extra cli args when app is an executable path"),
	"target?": type("string").describe(
		"URL/title substring picking the page to drive; inside Tern, adopts the user's browser block (or its id)",
	),
	"viewport?": viewportSchema,
	"wait_until?": type("'load' | 'domcontentloaded' | 'networkidle' | 'networkidle0' | 'networkidle2'").describe(
		"navigation wait condition",
	),
	"dialogs?": type("'accept' | 'dismiss'").describe("auto-handle dialogs"),
	"allowed_domains?": type("string[]").describe("allowed request hostnames"),
	"init_scripts?": type("string[]").describe("document-start JavaScript sources or cwd-relative file paths"),
	"downloads?": type("string").describe("cwd-relative download directory"),
	"user_agent?": type("string").describe("tab user agent override"),
	"insecure?": type("boolean").describe("ignore invalid HTTPS certificates; refused through the relay"),
	"ignore_https_errors?": type("boolean").describe("alias for insecure"),
	"allow_file_access?": type("boolean").describe(
		"true is incompatible with managed and relay opens; enabled on explicit WebKit",
	),
	"headed?": type("boolean").describe(
		"managed opens are always visible; relay uses the user's browser; app 'webkit' shows a window where its engine ships a viewer",
	),
	"globalState?": type("boolean").describe(
		"managed opens always use the autosaved OMP profile; ignored for the user's relay profile",
	),
	"code?": type("string").describe("js body to run in tab"),
	"fn?": type("string").describe("serialized JavaScript function to run in tab"),
	"args?": type("unknown[]").describe("arguments passed to a serialized function"),
	"chain?": tabCallStepSchema.array(),
	"timeout?": type("number").describe("timeout in seconds"),
	"all?": type("boolean").describe("release every managed tab this agent opened"),
	"kill?": type("boolean").describe("also kill spawned-app browsers"),
	"persist?": type("boolean").describe(
		"managed opens always persist; on a relay tab omp opened, keep it open after the session ends; borrowed pages are never closed",
	),
});

type BrowserInput = typeof browserSchema.infer;
/** `skipTern` records an object `app` with `tern: false`: target inspection skips Tern. */
type BrowserParams = Omit<BrowserInput, "app"> & { app?: string; skipTern?: boolean };

/** Map the object form of `app` onto the keyword/URL/path string, `argv`, and `target`. */
function normalizeBrowserParams(input: BrowserInput | BrowserParams): BrowserParams {
	const { app, ...rest } = input;
	const insecure = rest.insecure ?? rest.ignore_https_errors;
	if (app === undefined || typeof app === "string") return { ...rest, app, insecure };
	const params: BrowserParams = { ...rest, target: rest.target ?? app.target, argv: rest.argv ?? app.args, insecure };
	if (app.tern === false) params.skipTern = true;
	if (app.cdp_url !== undefined) params.app = app.cdp_url;
	else if (app.path !== undefined) params.app = app.path;
	else if (app.relay === true) params.app = "relay";
	else if (app.tern === true) params.app = "tern";
	else if (app.relay === false) params.app = "auto";
	return params;
}

interface BrowserPreludeDetails {
	meta?: OutputMeta;
	action: BrowserParams["action"];
	name: string;
	url?: string;
	browser?: BrowserKindTag;
	viewport?: { width: number; height: number; deviceScaleFactor?: number };
	screenshots?: ScreenshotResult[];
	value?: unknown;
}

function configuredRelayUrl(session: ToolSession, env: Record<string, string | undefined>): string | undefined {
	const url = cfgBrowserRelayUrl.get(session.settings);
	return isRelayOnly(env) ? (env.PI_PANEL_RELAY_URL ?? url) : url;
}

/**
 * The browser an open drives: the user's relay when `app: "relay"` (or
 * `app.relay: true`) asks for it or the relay setting enables it, omp's WebKit
 * host only for an explicit `app: "webkit"`, otherwise visible, global,
 * persistent managed Chromium. `app: "chromium"`, `"own"`, and `"auto"` (or
 * `app.relay: false`) skip a configured relay, as does a subagent's open
 * without `app`. Tern, cmux, `browser.cdpUrl`, executable paths, and CDP URLs
 * never take a managed open. With `PI_BROWSER_RELAY=only` (a session started
 * from the extension's side panel) every operation, a subagent's included,
 * goes to the relay, and any `app` but `"relay"` throws.
 */
function selectBrowserKind(
	input: BrowserInput | BrowserParams,
	session: ToolSession,
	env: Record<string, string | undefined> = process.env,
): BrowserKind {
	const params = normalizeBrowserParams(input);
	const relayOnly = relayOnlyKind(params.app, session, env);
	if (params.action !== "open") return relayOnly ?? resolveConfiguredBrowserKind(params, session, env);
	const app = params.app;
	// `{ relay: true, tern: true }` normalizes to the relay; the Tern request still makes the open incompatible.
	const ternRequested = app === "tern" || (typeof input.app === "object" && input.app.tern === true);
	if (ternRequested || (app !== undefined && !APP_KEYWORDS.includes(app)) || params.argv !== undefined) {
		throw new ToolError(
			"browser.open supports managed Chromium or relay; app.path, app.cdp_url, app.tern:true, and app.args are incompatible.",
		);
	}
	// The relay setting (and PI_BROWSER_RELAY=1) is the default of the session the user talks to; a
	// subagent's open without `app` stays out of the user's Chrome unless it asks for the relay. A
	// `/tan` clone (task depth 0) keeps its parent's defaults.
	const subagent = (session.taskDepth ?? 0) > 0;
	const relay =
		relayOnly ??
		((app === "relay" || (app === undefined && !subagent)) &&
			selectRelayKind(
				{
					settingEnabled: app === "relay" || cfgBrowserRelay.get(session.settings),
					url: cfgBrowserRelayUrl.get(session.settings),
				},
				env,
			));
	if (app === "relay" && !relay) {
		throw new ToolError(
			"browser.open app.relay:true is disabled by PI_BROWSER_RELAY; no managed browser was opened.",
		);
	}
	if (params.allow_file_access && app !== "webkit") {
		throw new ToolError(
			relay
				? "browser.open uses the user's relay profile; allow_file_access:true is incompatible."
				: "browser.open uses the shared global Chromium profile; allow_file_access:true is incompatible.",
		);
	}
	if (relay) return relay;
	if (params.target !== undefined) {
		throw new ToolError("browser.open app.target requires an enabled relay; no managed browser was opened.");
	}
	if (app === "webkit") return requireWebKitKind(session, env);
	if (cfgBrowserCdpUrl.get(session.settings)?.trim()) {
		throw new ToolError(
			"browser.open always uses headed, persistent global Chromium; configured browser.cdpUrl is incompatible. Clear browser.cdpUrl before opening.",
		);
	}
	return chromiumKind(params);
}

/**
 * The relay when it is the session's only browser (`PI_BROWSER_RELAY=only`); throws for any `app` but `"relay"`.
 */
function relayOnlyKind(
	app: string | undefined,
	session: ToolSession,
	env: Record<string, string | undefined>,
): RelayKind | undefined {
	if (!isRelayOnly(env)) return undefined;
	if (app !== undefined && app !== "relay") {
		throw new ToolError(
			`This session drives the user's Chrome through the omp extension and has no other browser; app: ${JSON.stringify(app)} is unavailable. Omit app or pass app: "relay".`,
		);
	}
	return selectRelayKind({ url: configuredRelayUrl(session, env) }, env) ?? undefined;
}

/** omp's WebKit host for an explicit `app: "webkit"`; throws when it is not installed or turned off. */
function requireWebKitKind(session: ToolSession, env: Record<string, string | undefined>): BrowserKind {
	const webkitKind = resolveWebKitKind(
		{ settingEnabled: true, settingPath: cfgBrowserWebKitPath.get(session.settings) },
		env,
	);
	if (!webkitKind) {
		throw new ToolError(
			`app: "webkit" requires omp's WebKit engine, and none is installed: its host executable must be ${getWebKitHostPath()}, or be named by PI_BROWSER_WEBKIT_PATH or the browser.webkitPath setting, with PI_BROWSER_WEBKIT not set to 0.`,
		);
	}
	return webkitKind;
}

function resolveConfiguredBrowserKind(
	params: BrowserParams,
	session: ToolSession,
	env: Record<string, string | undefined>,
): BrowserKind {
	const app = params.app;
	if (app !== undefined && URL_SCHEME.test(app)) {
		return { kind: "connected", cdpUrl: app.replace(/\/+$/, "") };
	}
	if (app && !APP_KEYWORDS.includes(app)) {
		const exe = resolveToCwd(app, session.cwd);
		const args = params.argv ?? [];
		const required =
			params.insecure && !args.includes("--ignore-certificate-errors")
				? [...args, "--ignore-certificate-errors"]
				: args;
		return { kind: "spawned", path: exe, args: normalizeAppArgs(exe, required, session.cwd) };
	}
	const relayUrl = cfgBrowserRelayUrl.get(session.settings);
	// Explicit app: "relay" wins over every setting; PI_BROWSER_RELAY stays the
	// final kill switch (a relay that is down would otherwise brick the tool).
	if (app === "relay") {
		const relayKind = selectRelayKind({ settingEnabled: true, url: relayUrl }, env);
		if (relayKind) return relayKind;
	}
	if (app === "tern") {
		const ternKind = resolveTernKind({ settingEnabled: true }, env);
		if (!ternKind) {
			throw new ToolError(
				'app: "tern" requires running inside a Tern pane (TERN_PANE_SOCKET and TERN_PANE are not set) with PI_BROWSER_TERN not set to 0.',
			);
		}
		return ternKind;
	}
	if (app === "webkit") return requireWebKitKind(session, env);
	if (app === "chromium" || app === "own") return chromiumKind(params);
	// Relay before cdpUrl among settings: enabling the opt-out-by-default relay
	// is a deliberate mode selection, while cdpUrl is a standing fallback
	// endpoint. A configured endpoint is a default, not an override: an
	// explicit app wins. A `/tan` clone (task depth 0) keeps its parent's defaults.
	const subagent = (session.taskDepth ?? 0) > 0;
	if (app !== "auto" && !subagent) {
		const relayKind = selectRelayKind(
			{
				settingEnabled: cfgBrowserRelay.get(session.settings),
				url: relayUrl,
			},
			env,
		);
		if (relayKind) return relayKind;
	}
	const configuredCdpUrl = cfgBrowserCdpUrl.get(session.settings)?.trim();
	if (configuredCdpUrl) {
		return { kind: "connected", cdpUrl: configuredCdpUrl.replace(/\/+$/, "") };
	}
	// Tern and cmux show the tab beside the omp drawn in that terminal. An omp started from that
	// session's commands (`omp -p` from its bash tool, a script an eval cell runs) inherited the
	// pane env, and its tabs would float over the other session's work. A subagent has no pane of
	// its own either: its tabs would pile up over the parent's, so it skips both even when
	// PI_BROWSER_TERN=1 or PI_BROWSER_CMUX=1 forces them for the parent.
	const ownsPane = ownsTerminal(env);
	if (!params.skipTern && (!subagent || params.target !== undefined)) {
		// `target` inside Tern names a browser block to adopt: an explicit request, like `app: "tern"`.
		const ternKind = resolveTernKind(
			{ settingEnabled: params.target !== undefined || (ownsPane && cfgBrowserTern.get(session.settings)) },
			env,
		);
		if (ternKind) return ternKind;
	}
	if (!subagent) {
		const cmuxKind = resolveCmuxKind({ settingEnabled: ownsPane && cfgBrowserCmux.get(session.settings) }, env);
		if (cmuxKind) return cmuxKind;
	}
	return chromiumKind(params);
}

/** Select the browser and, for a relay operation, discover the live endpoint. */
export async function resolveBrowserKind(
	input: BrowserInput | BrowserParams,
	session: ToolSession,
	env: Record<string, string | undefined> = process.env,
): Promise<BrowserKind> {
	const kind = selectBrowserKind(input, session, env);
	return kind.kind === "relay" ? resolveRelayEndpoint(kind) : kind;
}

/** Agent-managed opens always use the visible, global profile. */
function chromiumKind(params: BrowserParams): BrowserKind {
	return {
		kind: "headless",
		headless: false,
		globalState: true,
		insecure: params.insecure,
	};
}

/** Create the enabled-only browser host prelude for one tool session. */
export function createBrowserPrelude(session: ToolSession): HostEvalPreludeDefinition {
	// Eval-first-use boundary: source/declaration assets stay unloaded until a
	// JavaScript or Python kernel actually asks for its enabled preludes.
	const { createBrowserPreludeDefinition } = require("./browser/prelude-definition");
	return createBrowserPreludeDefinition(session, {
		invoke: (parameters: unknown, context: EvalPreludeContext) => invokeBrowser(session, parameters, context),
		status: describeBrowserCall,
		// In relay-only mode the user's Chrome is the session's only browser, and the prompt says so.
		get relay(): BrowserRelayGuidance | undefined {
			return isRelayOnly() ? { mode: "only" } : undefined;
		},
	});
}

/** Status-tree line for a completed browser call: `open main https://…`, `main.id(5).click()`, `close all`. */
function describeBrowserCall(parameters: unknown, result: AgentToolResult<unknown>): string | undefined {
	const parsed = browserSchema(parameters);
	if (parsed instanceof type.errors) return undefined;
	const name = parsed.name ?? DEFAULT_TAB_NAME;
	switch (parsed.action) {
		case "open": {
			const url = isRecord(result.details) ? result.details.url : undefined;
			return typeof url === "string" && url.length > 0 ? `open ${name} ${url}` : `open ${name}`;
		}
		case "close":
			return parsed.all ? "close all" : `close ${name}`;
		case "run":
			return `${name}.run(${parsed.fn !== undefined ? "fn" : (parsed.code?.trim().split("\n", 1)[0] ?? "")})`;
		case "call": {
			const chain = parsed.chain ?? [];
			return `${name}.${renderStatusCallChain(chain, (step, index) => browserTextStart(step.method, chain[index - 1]?.method))}`;
		}
		case "tabs":
			return "tabs";
		case "targets":
			return "targets";
	}
}

/**
 * Where the text a browser helper enters starts in its arguments: after the selector of a tab or
 * frame `fill`/`type`, first on an element handle and for clipboard and dialog text.
 */
function browserTextStart(method: string, previous: string | undefined): number | undefined {
	switch (method) {
		case "fill":
		case "type":
			return previous === undefined || previous === "frame" ? 1 : 0;
		case "clipboardWrite":
		case "handleDialog":
			return 0;
		default:
			return undefined;
	}
}

/**
 * Owner key for tabs this session opens: the agent's stable kernel owner id,
 * which survives `/new`, `/resume`, fork, and branch (unlike the conversation
 * session id) and is shared with its advisors, like eval kernels and computer
 * sessions. Subagents get their own.
 */
function tabOwnerId(session: ToolSession): string | undefined {
	return session.getEvalKernelOwnerId?.() ?? undefined;
}

/**
 * Best-effort idle-close sweep for the calling session's owned headless
 * tabs. Never throws — callers detach it (`void`) so a slow reap cannot
 * delay the open it follows.
 */
function sweepIdleOwnedTabs(session: ToolSession): Promise<number> {
	const ownerId = tabOwnerId(session);
	if (!ownerId) return Promise.resolve(0);
	const idleSec = cfgBrowserIdleCloseSec.get(session.settings);
	if (!(idleSec > 0)) {
		cancelIdleCloseForOwner(ownerId);
		return Promise.resolve(0);
	}
	return releaseIdleTabsForOwner(ownerId, { idleMs: idleSec * 1000 }).catch((error: unknown) => {
		logger.debug("Browser idle-close sweep failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return 0;
	});
}

async function invokeBrowser(
	session: ToolSession,
	parameters: unknown,
	context: EvalPreludeContext,
): Promise<AgentToolResult<unknown>> {
	const input = browserSchema(parameters);
	if (input instanceof type.errors) {
		throw new ToolError(`browser received invalid arguments: ${input.summary}`);
	}
	const parsed = normalizeBrowserParams(input);

	try {
		throwIfAborted(context.signal);
		const requested =
			parsed.timeout ??
			(parsed.action === "call" || parsed.action === "run"
				? tabCallBudgetSeconds(parsed.chain, context.cellTimeoutMs)
				: undefined);
		const timeoutSeconds = clampTimeout("browser", requested, cfgToolsMaxTimeout.get(session.settings));
		const timeoutMs = timeoutSeconds * 1000;
		const name = parsed.name ?? DEFAULT_TAB_NAME;
		const details: BrowserPreludeDetails = { action: parsed.action, name };

		switch (parsed.action) {
			case "open":
				return await openBrowser(session, name, parsed, details, timeoutMs, context.signal);
			case "close":
				return await closeBrowser(session, name, parsed, details, timeoutMs, context.signal);
			case "tabs":
				details.value = listTabs();
				return toolResult(details).done();
			case "targets":
				return await listTargets(session, parsed, details, timeoutMs, context.signal);
			case "run":
			case "call":
				return await runBrowser(session, name, parsed, details, timeoutMs, context.signal);
		}
	} catch (error) {
		if (error instanceof ToolAbortError) throw error;
		if (error instanceof Error && error.name === "AbortError") {
			throw new ToolAbortError();
		}
		throw error;
	}
}

/** An open's `viewport` as Puppeteer sizes a page. */
function puppeteerViewport(viewport: EmulationViewport): Viewport {
	return {
		width: viewport.width,
		height: viewport.height,
		deviceScaleFactor: viewport.scale,
		isMobile: viewport.isMobile,
		hasTouch: viewport.hasTouch,
	};
}
/** Engine directories whose update failed in this process: their installed engine runs without another attempt. */
const failedWebKitUpdates = new Set<string>();

/**
 * Download omp's WebKit engine into its default location
 * ({@link webKitEngineToInstall}) before an explicit `app: "webkit"` open: a
 * missing engine is downloaded, and an installed one is updated to ABKit's
 * newest build, checked once per process. Like the Chromium download, it runs
 * before the open's deadline starts. A failed download throws; a failed update
 * is logged, and the open runs the engine already installed.
 */
async function installWebKitForOpen(session: ToolSession, signal?: AbortSignal): Promise<void> {
	// The relay is the only browser: nothing omp runs itself needs installing (an explicit app throws at resolve).
	if (isRelayOnly()) return;
	const pending = await webKitEngineToInstall({
		settingEnabled: true,
		settingPath: cfgBrowserWebKitPath.get(session.settings),
	});
	if (pending === null) return;
	const { engineDir } = pending;
	if (pending.installed) {
		if (failedWebKitUpdates.has(engineDir)) return;
		try {
			await untilAborted(signal, () => installWebKitEngine(engineDir));
		} catch (error) {
			if (signal?.aborted) throw error;
			failedWebKitUpdates.add(engineDir);
			logger.warn("Could not update omp's WebKit engine; running the installed one", {
				engineDir,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		return;
	}
	try {
		await untilAborted(signal, () => installWebKitEngine(engineDir));
	} catch (error) {
		if (signal?.aborted) throw error;
		const cause = error instanceof Error ? error.message : String(error);
		throw new ToolError(`app: "webkit" requires omp's WebKit engine, which could not be downloaded: ${cause}`);
	}
}

function automaticWslRelay(kind: BrowserKind, session: ToolSession): RelayKind | undefined {
	if (kind.kind !== "relay" || configuredRelayUrl(session, process.env)?.trim()) return;
	return getWslNetworkingMode() === "mirrored" ? kind : undefined;
}

function matchingTab(name: string, kind: BrowserKind): TabSession | undefined {
	const existing = getTab(name);
	if (existing && browserKey(existing.browser.kind) !== browserKey(kind)) {
		throw new ToolError(
			`Tab ${JSON.stringify(name)} is bound to a different browser (${describeKind(existing.browser.kind)}, not ${describeKind(kind)}). Close it first, or reopen it with the app and headed it was opened with.`,
		);
	}
	return existing;
}

/** Open or reuse a tab without permitting a profile or lifetime policy downgrade. */
async function openBrowser(
	session: ToolSession,
	name: string,
	params: BrowserParams,
	details: BrowserPreludeDetails,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<AgentToolResult<unknown>> {
	if (params.app === "webkit") await installWebKitForOpen(session, signal);
	let kind = await resolveBrowserKind(params, session);
	if (kind.kind === "headless") params = { ...params, headed: true, globalState: true, persist: true };
	const downloadsPath = params.downloads === undefined ? undefined : resolveToCwd(params.downloads, session.cwd);
	details.browser = kind.kind;

	const wslRelay = automaticWslRelay(kind, session);
	// A name bound to a non-relay browser cannot match whatever discovery finds: fail before discovering.
	const boundKind = getTab(name)?.browser.kind;
	let existing = wslRelay && (!boundKind || boundKind.kind === "relay") ? undefined : matchingTab(name, kind);
	// Chrome's extension debugger API exposes no Security domain, so the relay cannot honor the override.
	if (params.insecure && kind.kind === "relay") {
		throw new ToolError(
			'insecure is not supported through the Chrome relay: the extension debugger API does not expose the CDP Security domain. Pass app: "chromium" to use omp\'s Chromium instead.',
		);
	}
	// Chrome never lets an extension choose where downloads go. Refused here, before an existing tab is closed to reopen.
	if (params.downloads !== undefined && kind.kind === "relay") {
		throw new ToolError(
			"The omp browser relay cannot choose where Chrome saves downloads: open the tab without `downloads`, and tab.waitForDownload() and tab.downloads() report where Chrome saved each file.",
		);
	}

	// First browser use may have to download Chrome for Testing (~180 MB).
	// That is a one-time install, not part of the open, so it runs before the
	// deadline below starts: charged against the 30s default it timed out on
	// connections where installation alone exceeds that budget.
	// The download promise is module-cached, so a caller abort here leaves it
	// finishing in the background and the next open picks up the result.
	if (kind.kind === "headless") await untilAborted(signal, () => ensureChromiumExecutable());

	// The requested timeout must cover the *entire* open — browser
	// acquisition (CDP discovery/connect), queued tab acquisition, worker
	// creation, and navigation — not only `acquireTab`. Compose one deadline
	// from the caller signal and `params.timeout` and thread it through both
	// stages so a stalled acquisition rejects at the requested boundary.
	// Capture the deadline start as well: `acquireTab` counts its
	// worker-init time against this same budget via `deadlineStartMs`
	// instead of restarting the clock after acquisition.
	const deadlineStart = performance.now();
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const openSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
	// The step in flight when the deadline fires; a timeout names it.
	let stage = wslRelay
		? "discovering the relay from WSL"
		: `launching or connecting to the browser (${describeKind(kind)})`;
	try {
		if (wslRelay) {
			kind = await resolveWslRelay(wslRelay, openSignal, boundKind?.kind === "relay" ? boundKind : undefined);
			existing = matchingTab(name, kind);
			stage = `launching or connecting to the browser (${describeKind(kind)})`;
		}
		const browser = await untilAborted(openSignal, () =>
			acquireBrowser(kind, {
				cwd: session.cwd,
				viewport: params.viewport ? puppeteerViewport(params.viewport) : undefined,
				signal: openSignal,
			}),
		);

		// Hold one open-acquisition lease across the whole tab acquisition.
		// A freshly-created browser sits in the registry at refCount 0 until a
		// tab takes a hold; without this lease an abort/timeout mid-acquisition
		// (or a sibling open of a different tab name on the same browser that
		// fails) could dispose it out from under this operation. The lease is
		// released exactly once — the success and failure paths are mutually
		// exclusive — transferring ownership to the published tab on success or
		// rolling the fresh browser back on failure.
		holdBrowser(browser);
		let result: AcquireTabResult;
		let relayNotice: string | null = null;
		try {
			// Read before the tab is acquired, so a cancel or the deadline landing during the read leaves no tab to close.
			if (kind.kind === "relay" && kind.windowsInstance === undefined) {
				stage = "reading the relay extension version";
				relayNotice = await relayExtensionNotice(normalizeConnectedCdpUrl(kind.cdpUrl), openSignal);
				throwIfAborted(openSignal);
			}
			stage = `opening tab ${JSON.stringify(name)}`;
			const initScripts = await untilAborted(openSignal, () =>
				resolveInitScriptSources(params.init_scripts, session.cwd),
			);
			// Worker-init options cannot be applied to a live tab: recycle it so the
			// reopened tab starts with them.
			if (
				existing &&
				(initScripts.length > 0 ||
					params.downloads !== undefined ||
					params.user_agent !== undefined ||
					params.insecure === true)
			) {
				stage = `closing tab ${JSON.stringify(name)} to reopen it`;
				await untilAborted(openSignal, () => releaseTab(name, { kill: false, timeoutMs }));
				stage = `opening tab ${JSON.stringify(name)}`;
			}
			result = await untilAborted(openSignal, () =>
				acquireTab(name, browser, {
					url: params.url,
					// Playwright's `networkidle` (no connections for 500 ms) is Puppeteer's `networkidle0`.
					waitUntil: params.wait_until === "networkidle" ? "networkidle0" : params.wait_until,
					viewport: params.viewport ? puppeteerViewport(params.viewport) : undefined,
					target: params.target,
					timeoutMs,
					deadlineStartMs: deadlineStart,
					dialogs: params.dialogs,
					allowedDomains: params.allowed_domains,
					initScripts,
					downloadsPath,
					userAgent: params.user_agent,
					insecure: params.insecure,
					allowFileAccess: params.allow_file_access,
					visible: kind.kind === "webkit" ? (params.headed ?? kind.viewer !== undefined) : undefined,
					signal: openSignal,
					ownerSessionId: tabOwnerId(session),
					// Managed opens force persistence; omitted relay persistence preserves the owner's choice.
					persist: params.persist,
				}),
			);
			if (kind.kind === "headless") {
				await untilAborted(openSignal, () => retainManagedTab(result.tab));
				stage = `showing tab ${JSON.stringify(name)}`;
				await untilAborted(openSignal, () => showManagedTab(result.tab));
			}
		} catch (error) {
			await releaseBrowser(browser, {
				kill: "subprocess" in browser && browser.subprocess !== undefined,
			});
			throw error;
		}
		await releaseBrowser(browser, { kill: false });
		// Opportunistic idle-close sweep for long turns that rarely settle:
		// close owned tabs idle past the timeout. Detached by design (same
		// as the orphan-target sweep on attach) — failures only log. Freeze
		// is deliberately NOT done here: freezing a sibling with an
		// in-flight run would stall it mid-execution, while turn_end is
		// race-free by construction (all tool results are paired).
		void sweepIdleOwnedTabs(session);

		const tab = result.tab;
		const url = tab.info.url;
		const title = tab.info.title ?? "";
		details.url = url;
		details.viewport = tab.info.viewport;
		const verb = result.created ? "Opened" : "Reused";
		// One line: the tab and its browser, where it landed unless that is the URL the call asked for, and its title.
		let opened = `${verb} tab ${JSON.stringify(name)} on ${describeBrowser(tab)}`;
		if (!params.url || !sameAddress(params.url, url)) opened += `, at ${url}`;
		if (title) opened += `, titled ${JSON.stringify(title)}`;
		const lines = [opened, result.note, relayNotice].filter((line): line is string => typeof line === "string");
		return toolResult(details).text(lines.join("\n")).done();
	} catch (error) {
		// Caller cancellation stays a ToolAbortError; the requested timeout
		// becomes a timeout ToolError naming the stalled step; anything else
		// passes through unchanged.
		if (signal?.aborted) throw error instanceof ToolAbortError ? error : new ToolAbortError();
		if (timeoutSignal.aborted) throw new ToolError(`Browser open timed out after ${timeoutMs}ms while ${stage}`);
		throw error;
	}
}

/**
 * The pages `target` can adopt, from the browser an open with `target` would drive: a Tern window's browser
 * blocks, the relay's Chrome pages, or the pages of an attached CDP endpoint. The relay and Tern are acquired as
 * an open does (the loopback relay starts on demand) and released again; a CDP endpoint answers its `/json` list.
 */
async function listTargets(
	session: ToolSession,
	params: BrowserParams,
	details: BrowserPreludeDetails,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<AgentToolResult<unknown>> {
	// Resolve as an open naming a target: inside Tern that selects Tern even when the `browser.tern` setting is off.
	const resolved = await resolveBrowserKind({ ...params, target: params.target ?? "" }, session);
	if (resolved.kind !== "tern" && resolved.kind !== "relay" && resolved.kind !== "connected") {
		throw new ToolError(
			`No pages to adopt here (the browser would be ${describeKind(resolved)}): targets exist only inside a Tern pane (its browser blocks), with the omp relay (app: "relay" or the browser.relay setting), or at a CDP endpoint (app: "http://127.0.0.1:9222" or the browser.cdpUrl setting).`,
		);
	}
	details.browser = resolved.kind;
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const listSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
	try {
		const wslRelay = automaticWslRelay(resolved, session);
		const kind = wslRelay ? await resolveWslRelay(wslRelay, listSignal) : resolved;
		if (kind.kind === "connected") {
			const cdpUrl = normalizeConnectedCdpUrl(kind.cdpUrl);
			const targets = await untilAborted(listSignal, () => listCdpTargets(cdpUrl, listSignal));
			details.value = targets;
			return toolResult(details)
				.text(describeCdpTargets(targets, `Pages at ${cdpUrl}`))
				.done();
		}
		const browser = await untilAborted(listSignal, () =>
			acquireBrowser(kind, { cwd: session.cwd, signal: listSignal }),
		);
		holdBrowser(browser);
		try {
			let targets: TernTarget[] | CdpTarget[];
			let text: string;
			if (kind.kind === "relay") {
				targets = await untilAborted(listSignal, () => listCdpTargets(kind.cdpUrl, listSignal));
				text = describeCdpTargets(targets, "Chrome pages via the relay");
			} else if ("tern" in browser) {
				const blocks = await listTernBlocks(browser.tern, { timeoutMs, signal: listSignal });
				const taken = ternBlocksTaken();
				targets = ternTargets(blocks, taken);
				text = describeTernTargets(blocks, taken);
			} else {
				throw new ToolError(`${describeKind(kind)} has no pages to adopt.`);
			}
			details.value = targets;
			return toolResult(details).text(text).done();
		} finally {
			await releaseBrowser(browser, { kill: false });
		}
	} catch (error) {
		if (signal?.aborted) throw error instanceof ToolAbortError ? error : new ToolAbortError();
		if (timeoutSignal.aborted) throw new ToolError(`Listing browser targets timed out after ${timeoutMs}ms`);
		throw error;
	}
}

async function closeBrowser(
	session: ToolSession,
	name: string,
	params: BrowserParams,
	details: BrowserPreludeDetails,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<AgentToolResult<unknown>> {
	const kill = !!params.kill;
	if (params.all) {
		// Only the caller's own tabs: another agent's tabs (a parent's, a sibling's)
		// are reaped when that agent disposes. No owner (SDK callers) keeps the
		// process-wide release.
		const ownerId = tabOwnerId(session);
		const count = await untilAborted(signal, () =>
			ownerId
				? releaseTabsForOwner(ownerId, { kill, timeoutMs, keepPage: false })
				: releaseAllTabs({ kill, timeoutMs }),
		);
		const text = `Released ${count} managed tab${count === 1 ? "" : "s"}`;
		return toolResult(details).text(text).done();
	}
	const closed = await untilAborted(signal, () => releaseTab(name, { kill, timeoutMs }));
	const text = closed ? `Released managed tab ${JSON.stringify(name)}` : `No tab named ${JSON.stringify(name)}`;
	return toolResult(details).text(text).done();
}

function resolveBrowserRunCode(params: BrowserParams): string {
	const code = params.code?.trim();
	const fn = params.fn?.trim();
	if ((code === undefined || code.length === 0) === (fn === undefined || fn.length === 0)) {
		throw new ToolError("Action 'run' requires exactly one of 'code' or 'fn'.");
	}
	if (fn !== undefined && fn.length > 0) {
		return renderFunctionRun(fn, BROWSER_RUN_SCOPE, params.args ?? []);
	}
	return code ?? "";
}

async function runBrowser(
	session: ToolSession,
	name: string,
	params: BrowserParams,
	details: BrowserPreludeDetails,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<AgentToolResult<unknown>> {
	const callChain = params.action === "call" ? (params.chain ?? []) : undefined;
	let code: string | undefined;
	if (callChain !== undefined) {
		parseTabCall(callChain);
	} else {
		code = resolveBrowserRunCode(params);
	}
	const tab = getTab(name);
	if (tab) {
		details.browser = tab.browser.kind.kind;
		details.url = tab.info.url;
	}

	const { displays, returnValue, screenshots } = await runInTab(
		name,
		callChain !== undefined
			? {
					callChain,
					timeoutMs,
					signal,
					session,
					waitsForDownload: callChain[0]?.method === "waitForDownload",
				}
			: {
					code: code!,
					timeoutMs,
					signal,
					session,
				},
	);

	if (screenshots.length) details.screenshots = screenshots;

	if (returnValue !== undefined) details.value = returnValue;
	const content = [...displays];
	const textOnly = content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map(part => part.text)
		.join("\n");
	// Final defense at the host-result boundary: a single run can display
	// tens of KB (large JSON returns, dumped observations). Cap the combined
	// text inline; the full text stays recoverable via the artifact footer
	// when allocation succeeds.
	const cappedText = await enforceInlineByteCap(textOnly, {
		saveArtifact: full => saveBrowserOutputArtifact(session, full),
	});
	const nonText = content.filter(part => part.type !== "text");
	if (cappedText.length === 0) return toolResult(details).content(nonText).done();
	return toolResult(details)
		.content([...nonText, { type: "text", text: cappedText }])
		.done();
}

/** Persist over-cap browser run output as a session artifact; mirrors the bash minimizer's save path. */
async function saveBrowserOutputArtifact(session: ToolSession, fullText: string): Promise<string | undefined> {
	try {
		const alloc = await session.allocateOutputArtifact?.();
		if (!alloc?.path || !alloc.id) return undefined;
		await Bun.write(alloc.path, fullText);
		return alloc.id;
	} catch {
		return undefined;
	}
}

function describeBrowser(tab: TabSession): string {
	if (tab.backend === "tern") {
		const adopted = tab.ternTab.adopted;
		if (!adopted) return `Tern browser picture-in-picture (pane ${tab.browser.kind.pane})`;
		return `the user's Tern browser block ${adopted.block} (${adopted.owner === null ? "docked" : "picture-in-picture"})`;
	}
	if (tab.backend === "webkit") {
		return tab.browser.webkit.isShown(tab.ternTab.block)
			? "omp's WebKit browser (in a window)"
			: "omp's headless WebKit browser";
	}
	const handle = tab.browser;
	if (!("browser" in handle)) {
		return `cmux browser (${handle.kind.surface ?? "split"})`;
	}
	switch (handle.kind.kind) {
		case "headless":
			return `Chromium (${handle.kind.headless ? "hidden" : "visible"}${handle.kind.globalState ? ", global state" : ""}${handle.sharedDaemon ? ", shared" : ""})`;
		case "spawned":
			return `spawned ${handle.kind.path} (pid ${handle.pid ?? "?"})`;
		case "connected":
			return `connected ${handle.cdpUrl ?? handle.kind.cdpUrl}`;
		case "relay":
			return `relay ${handle.cdpUrl ?? handle.kind.cdpUrl}`;
	}
}

function describeKind(kind: BrowserKind): string {
	switch (kind.kind) {
		case "headless":
			return `Chromium ${kind.headless ? "hidden" : "visible"}${kind.globalState ? " global state" : ""}`;
		case "spawned":
			return `spawned:${kind.path}`;
		case "connected":
			return `connected:${kind.cdpUrl}`;
		case "relay":
			return browserKey(kind);
		case "cmux":
			return `cmux:${kind.surface ?? "split"}`;
		case "tern":
			return `tern:pane ${kind.pane}`;
		case "webkit":
			return "omp's headless WebKit";
	}
}
