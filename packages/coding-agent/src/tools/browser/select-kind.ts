import { getWebKitHostPath, isRecord } from "@oh-my-pi/pi-utils";
import type { ToolSession } from "../registry";
import { resolveToCwd } from "../path-utils";
import { ToolError } from "../tool-errors";
import type { BrowserParams } from "./actions";
import { normalizeAppArgs } from "./attach";
import { resolveCmuxKind } from "./cmux/rpc";
import type { BrowserKind, PuppeteerBrowserKind } from "./registry";
import { isRelayOnly, type RelayKind, resolveRelayEndpoint, selectRelayKind } from "./relay/kind";
import { relayEndpointFor } from "./relay/discovery";
import { ownsTerminal } from "./terminal-owner";
import { resolveTernKind } from "./tern/kind";
import { resolveWebKitKind } from "./webkit/kind";
import {
	cfgBrowserCdpUrl,
	cfgBrowserCmux,
	cfgBrowserRelay,
	cfgBrowserRelayUrl,
	cfgBrowserTern,
	cfgBrowserWebKitPath,
} from "./settings";

/** Browsers `app` names by keyword; any other `app` is a CDP endpoint URL or an executable path. */
const APP_KEYWORDS: readonly string[] = ["relay", "tern", "webkit", "chromium", "own", "auto"];

/** A `scheme://` string names a CDP endpoint to attach to; Windows drive paths (`C:\`) do not match. */
export const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

/**
 * `parameters` with an object `app` (`{relay, tern, target, cdp_url, path, args}`) read as the string call that
 * means the same: its `target` and `args` go top-level unless given there too. `{tern: false}` keeps `app` and
 * records `skipTern`; `{tern: true}` records `ternRequested`, which a managed open refuses even beside `relay: true`.
 * `ignore_https_errors` is folded into `insecure`.
 */
export function normalizeBrowserApp(parameters: unknown): unknown {
	if (!isRecord(parameters)) return parameters;
	const { app: legacy, ...rest } = parameters;
	const normalized: Record<string, unknown> = { ...rest };
	if (normalized.insecure === undefined && normalized.ignore_https_errors !== undefined) {
		normalized.insecure = normalized.ignore_https_errors;
	}
	if (!isRecord(legacy)) {
		if (legacy !== undefined) normalized.app = legacy;
		return normalized;
	}
	const cdpUrl = legacy.cdp_url ?? legacy.cdpUrl;
	let app: string | undefined;
	if (typeof cdpUrl === "string") app = cdpUrl;
	else if (typeof legacy.path === "string") app = legacy.path;
	else if (legacy.relay === true) app = "relay";
	else if (legacy.tern === true) app = "tern";
	else if (legacy.relay === false) app = "auto";
	if (app !== undefined) normalized.app = app;
	if (legacy.tern === false) normalized.skipTern = true;
	if (legacy.tern === true) normalized.ternRequested = true;
	const argv = legacy.args ?? legacy.argv;
	if (normalized.argv === undefined && Array.isArray(argv)) normalized.argv = argv;
	if (normalized.target === undefined && typeof legacy.target === "string") normalized.target = legacy.target;
	return normalized;
}

/** Selection input: schema-shaped parameters, or a raw call whose `app` may still be the object form. */
type BrowserKindInput = Partial<Omit<BrowserParams, "app">> & { app?: unknown };

export function configuredRelayUrl(session: ToolSession, env: Record<string, string | undefined>): string | undefined {
	const url = cfgBrowserRelayUrl.get(session.settings);
	return isRelayOnly(env) ? (env.PI_PANEL_RELAY_URL ?? url) : url;
}

/**
 * The browser an open drives: the user's relay when `app: "relay"` (or `app.relay: true`) asks for it or the relay
 * setting enables it, omp's WebKit host only for an explicit `app: "webkit"`, otherwise visible, global, persistent
 * managed Chromium. `app: "chromium"`, `"own"`, and `"auto"` (or `app.relay: false`) skip a configured relay, as
 * does a subagent's open without `app`. Tern, cmux, `browser.cdpUrl`, executable paths, and CDP URLs never take a
 * managed open, and an explicit relay the environment disables is never replaced by a managed profile.
 *
 * Every other action resolves by precedence: an explicit `app` (executable path, CDP URL, or a keyword), the relay,
 * `browser.cdpUrl`, Tern (`target` adopts a block over the `browser.tern` setting), a cmux surface, then managed
 * Chromium. Tern and cmux are automatic only while no other omp owns the terminal, and no user surface is automatic
 * for a subagent. `PI_BROWSER_RELAY=only` (side-panel sessions) sends every operation to the relay and rejects any
 * other `app`.
 */
export function selectBrowserKind(
	input: BrowserKindInput,
	session: ToolSession,
	env: Record<string, string | undefined> = process.env,
): BrowserKind {
	const params = normalizeBrowserApp(input) as BrowserParams;
	const relayOnly = relayOnlyKind(params.app, session, env);
	if (params.action !== "open") return relayOnly ?? resolveConfiguredBrowserKind(params, session, env);
	const app = params.app;
	// `{ relay: true, tern: true }` normalizes to the relay; the Tern request still makes the open incompatible.
	if (
		app === "tern" ||
		params.ternRequested === true ||
		(app !== undefined && !APP_KEYWORDS.includes(app)) ||
		params.argv !== undefined
	) {
		throw new ToolError(
			"browser.open supports managed Chromium or relay; app.path, app.cdp_url, app.tern:true, and app.args are incompatible.",
		);
	}
	// The relay setting (and PI_BROWSER_RELAY=1) is the default of the session the user talks to; a subagent's open
	// without `app` stays out of the user's Chrome unless it asks for the relay. A `/tan` clone (task depth 0) keeps
	// its parent's defaults.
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

/** The relay when it is the session's only browser (`PI_BROWSER_RELAY=only`); throws for any `app` but `"relay"`. */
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
	const settingPath = cfgBrowserWebKitPath.get(session.settings);
	const webkitKind = resolveWebKitKind({ settingEnabled: true, settingPath }, env);
	if (webkitKind) return webkitKind;
	throw new ToolError(
		`app: "webkit" requires omp's WebKit engine, and none is installed: its host executable must be ${getWebKitHostPath()}, or be named by PI_BROWSER_WEBKIT_PATH or the browser.webkitPath setting, with PI_BROWSER_WEBKIT not set to 0.`,
	);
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
	switch (app) {
		case "relay": {
			// Wins over every setting; PI_BROWSER_RELAY stays the final kill switch
			// (a relay that is down would otherwise brick the tool).
			const relayKind = selectRelayKind({ settingEnabled: true, url: relayUrl }, env);
			if (relayKind) return relayKind;
			break;
		}
		case "tern": {
			const ternKind = resolveTernKind({ settingEnabled: true }, env);
			if (ternKind) return ternKind;
			throw new ToolError(
				'app: "tern" requires running inside a Tern pane (TERN_PANE_SOCKET and TERN_PANE are not set) with PI_BROWSER_TERN not set to 0.',
			);
		}
		case "webkit":
			return requireWebKitKind(session, env);
		case "chromium":
		case "own":
			return chromiumKind(params);
	}
	// Relay before cdpUrl among settings: enabling the opt-out-by-default relay is a deliberate mode selection, while
	// cdpUrl is a standing fallback endpoint; an explicit app wins over both. A `/tan` clone (task depth 0) keeps its
	// parent's defaults.
	const subagent = (session.taskDepth ?? 0) > 0;
	if (app !== "auto" && !subagent) {
		const relayKind = selectRelayKind({ settingEnabled: cfgBrowserRelay.get(session.settings), url: relayUrl }, env);
		if (relayKind) return relayKind;
	}
	const configuredCdpUrl = cfgBrowserCdpUrl.get(session.settings)?.trim();
	if (configuredCdpUrl) return { kind: "connected", cdpUrl: configuredCdpUrl.replace(/\/+$/, "") };
	// Tern and cmux show the tab beside the omp drawn in that terminal. An omp started from that session's commands
	// inherited the pane env, and its tabs would float over the other session's work. A subagent has no pane either
	// (its tabs would pile over the parent's), so it skips both even when PI_BROWSER_TERN=1 or PI_BROWSER_CMUX=1
	// forces them for the parent. An object `app` with `tern: false` skips Tern.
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
	input: BrowserKindInput,
	session: ToolSession,
	env: Record<string, string | undefined> = process.env,
): Promise<BrowserKind> {
	const params = normalizeBrowserApp(input) as BrowserParams;
	const kind = selectBrowserKind(params, session, env);
	if (kind.kind === "relay") return resolveRelayEndpoint(kind);
	// A running relay's URL as `app` drives that relay (one runs per Chrome profile with the
	// extension), not a bare CDP attach; PI_BROWSER_RELAY=0 leaves it a browser to attach to.
	if (kind.kind === "connected" && params.app !== undefined && URL_SCHEME.test(params.app)) {
		// The endpoint as discovery spells it, so `localhost:<port>` names the same browser as `targets()` and `relay`.
		const endpoint = await relayEndpointFor(kind.cdpUrl, cfgBrowserRelayUrl.get(session.settings));
		const relay = endpoint && selectRelayKind({ settingEnabled: true, url: endpoint }, env);
		if (relay) return relay;
	}
	return kind;
}

/** Agent-managed Chromium: always the visible, global, persistent profile. */
export function chromiumKind(
	params: Pick<BrowserParams, "insecure">,
): Extract<PuppeteerBrowserKind, { kind: "headless" }> {
	return { kind: "headless", headless: false, globalState: true, insecure: params.insecure };
}
