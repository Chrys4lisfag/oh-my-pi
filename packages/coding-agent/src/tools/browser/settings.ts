/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register } from "../../config/registry";

export const cfgBrowserEnabled = register({
	id: "browser.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "Browser",
		description: "Enable the browser eval prelude and the headless browser fallback for URL reads",
	},
});

export const cfgBrowserCdpUrl = register({
	id: "browser.cdpUrl",
	type: "string",
	default: undefined,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Browser CDP URL",
		description:
			"External HTTP CDP endpoint for inspection. Managed browser opens require this unset; they always use visible global Chromium.",
	},
});

export const cfgBrowserRelay = register({
	id: "browser.relay",
	type: "boolean",
	default: false,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Browser Relay",
		description:
			'Control existing Chrome tabs through the omp browser relay extension. Install the extension once (`omp browser-relay install`); its native host serves the relay while Chrome runs. Takes precedence over Browser CDP URL; set PI_BROWSER_RELAY=0 or PI_BROWSER_RELAY=1 to override, or PI_BROWSER_RELAY=only to make it the only browser (sessions started from the extension\'s side panel). Subagents skip it unless an open passes app: "relay" or the relay is the only browser. app.relay:false selects managed Chromium instead.',
	},
});

export const cfgBrowserRelayUrl = register({
	id: "browser.relayUrl",
	type: "string",
	default: undefined,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Browser Relay URL",
		description:
			"Override local browser relay discovery, for example to reach a relay forwarded from another machine.",
	},
});

/** Chromium browsers `omp browser-relay` can install into and restart, as `browser.relayBrowser` names them. */
export const RELAY_BROWSER_IDS = [
	"chrome",
	"chrome-beta",
	"chrome-dev",
	"chrome-canary",
	"chromium",
	"brave",
	"helium",
] as const;

/** A browser `browser.relayBrowser` names. */
export type RelayBrowserId = (typeof RELAY_BROWSER_IDS)[number];

/** `browser.relayBrowser`: one browser, or `auto`. */
export type RelayBrowserPreference = "auto" | RelayBrowserId;

export const cfgBrowserRelayBrowser = register({
	id: "browser.relayBrowser",
	type: "enum",
	values: ["auto", ...RELAY_BROWSER_IDS] as const,
	default: "auto",
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Browser Relay Browser",
		description:
			"The browser `omp browser-relay install` registers the extension in and `omp browser-relay chill` restarts. Auto picks Google Chrome when installed, else the first supported browser found; a named browser that is not installed is reported, never replaced by another.",
		options: [
			{ value: "auto", label: "Auto", description: "Google Chrome when installed, else the first browser found" },
			{ value: "chrome", label: "Google Chrome" },
			{ value: "chrome-beta", label: "Google Chrome Beta" },
			{ value: "chrome-dev", label: "Google Chrome Dev" },
			{ value: "chrome-canary", label: "Google Chrome Canary" },
			{ value: "chromium", label: "Chromium" },
			{ value: "brave", label: "Brave" },
			{ value: "helium", label: "Helium" },
		],
	},
});

// Keep saved configurations readable; managed opens no longer expose a hidden-mode control.
register({ id: "browser.headless", type: "boolean", default: true });

export const cfgBrowserCmux = register({
	id: "browser.cmux",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "cmux Browser",
		description:
			"Enable cmux backend selection for inspection when a cmux socket is available (not for subagents). Set PI_BROWSER_CMUX=0 or PI_BROWSER_CMUX=1 to override. Managed opens always use visible global Chromium.",
	},
});

export const cfgBrowserTern = register({
	id: "browser.tern",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Tern Browser",
		description:
			"Enable Tern target inspection inside a Tern pane. Set PI_BROWSER_TERN=0 or PI_BROWSER_TERN=1 to override. Managed opens always use visible global Chromium; they cannot adopt external targets.",
	},
});

// Keep saved configurations readable; managed opens never switch to WebKit automatically.
register({ id: "browser.webkit", type: "boolean", default: true });

export const cfgBrowserWebKitPath = register({
	id: "browser.webkitPath",
	type: "string",
	default: undefined,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Browser WebKit Path",
		description:
			"omp's WebKit engine for explicit app \"webkit\" opens: its host executable, or an ABKit engine directory (which holds it as ABHost; ABHost.exe on Windows). If unset, omp runs the installed engine, ~/.o2/lib/abkit/ABHost (ABHost.exe on Windows). Supports ~. PI_BROWSER_WEBKIT_PATH overrides it.",
	},
});

export const cfgBrowserFreezeOnTurnEnd = register({
	id: "browser.freezeOnTurnEnd",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Freeze Browser Tabs On Turn End",
		description:
			"Freeze nonpersistent SDK-owned headless tabs when a turn settles. Agent browser opens are always persistent and excluded.",
	},
});

export const cfgBrowserIdleCloseSec = register({
	id: "browser.idleCloseSec",
	type: "number",
	default: 1800,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Browser Idle Close Timeout",
		description:
			"Close nonpersistent SDK-owned tabs after this many idle seconds (0 = never). Agent browser opens are persistent and excluded.",
		options: [
			{ value: "0", label: "Never" },
			{ value: "900", label: "15 minutes" },
			{ value: "1800", label: "30 minutes" },
			{ value: "3600", label: "1 hour" },
		],
	},
});

export const cfgBrowserScreenshotDir = register({
	id: "browser.screenshotDir",
	type: "string",
	default: undefined,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Screenshot Directory",
		description:
			"Directory to save screenshots. If unset, screenshots go to a temp file. Supports ~. Examples: ~/Downloads, ~/Desktop, /sdcard/Download (Android)",
	},
});
