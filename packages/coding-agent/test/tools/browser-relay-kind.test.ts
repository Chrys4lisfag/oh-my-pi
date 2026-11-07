import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { DEFAULT_RELAY_URL, resolveBrowserKind, resolveRelayKind } from "@oh-my-pi/pi-coding-agent/tools/browser";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";

describe("resolveRelayKind", () => {
	it("is disabled by default", () => {
		expect(resolveRelayKind(null, {})).toBeNull();
		expect(resolveRelayKind({}, {})).toBeNull();
	});

	it("resolves the default endpoint when the setting enables it", () => {
		expect(resolveRelayKind({ settingEnabled: true }, {})).toEqual({ kind: "relay", cdpUrl: DEFAULT_RELAY_URL });
	});

	it("uses the configured URL and trims trailing slashes", () => {
		expect(resolveRelayKind({ settingEnabled: true, url: "http://127.0.0.1:9333///" }, {})).toEqual({
			kind: "relay",
			cdpUrl: "http://127.0.0.1:9333",
		});
	});

	it("falls back to the default endpoint for a blank URL", () => {
		expect(resolveRelayKind({ settingEnabled: true, url: "   " }, {})).toEqual({
			kind: "relay",
			cdpUrl: DEFAULT_RELAY_URL,
		});
	});

	it("PI_BROWSER_RELAY=0 disables the relay even when the setting enables it", () => {
		expect(resolveRelayKind({ settingEnabled: true }, { PI_BROWSER_RELAY: "0" })).toBeNull();
	});

	it("PI_BROWSER_RELAY=1 enables the relay when the setting is off", () => {
		expect(resolveRelayKind({ settingEnabled: false }, { PI_BROWSER_RELAY: "1" })).toEqual({
			kind: "relay",
			cdpUrl: DEFAULT_RELAY_URL,
		});
	});
});

describe("browser open relay selection", () => {
	function session(settings: Record<string, unknown> = {}): ToolSession {
		return {
			cwd: process.cwd(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => null,
			settings: Settings.isolated({ "browser.relay": false, ...settings }),
		};
	}

	it.each([undefined, false, true])("explicit relay ignores managed profile flags=%s", flag => {
		expect(
			resolveBrowserKind(
				{
					action: "open",
					app: { relay: true, target: "Account" },
					globalState: flag,
					headed: flag,
					persist: flag,
				},
				session({ "browser.relayUrl": "http://127.0.0.1:9333///", "browser.cdpUrl": "http://127.0.0.1:9222" }),
				{},
			),
		).toEqual({ kind: "relay", cdpUrl: "http://127.0.0.1:9333" });
	});

	it("selects configured and environment-enabled relay with optional targets", () => {
		for (const app of [undefined, { target: "Account" }]) {
			expect(resolveBrowserKind({ action: "open", app }, session({ "browser.relay": true }), {})).toEqual({
				kind: "relay",
				cdpUrl: DEFAULT_RELAY_URL,
			});
			expect(resolveBrowserKind({ action: "open", app }, session(), { PI_BROWSER_RELAY: "1" })).toEqual({
				kind: "relay",
				cdpUrl: DEFAULT_RELAY_URL,
			});
		}
	});

	it("honors the relay kill switch without silently replacing an explicit relay", () => {
		const env = { PI_BROWSER_RELAY: "0" };
		expect(() =>
			resolveBrowserKind({ action: "open", app: { relay: true } }, session({ "browser.relay": true }), env),
		).toThrow(/app.relay:true is disabled by PI_BROWSER_RELAY/);
		expect(resolveBrowserKind({ action: "open" }, session({ "browser.relay": true }), env)).toMatchObject({
			kind: "headless",
			headless: false,
			globalState: true,
		});
		expect(() =>
			resolveBrowserKind({ action: "open", app: { target: "Account" } }, session({ "browser.relay": true }), env),
		).toThrow(/app.target requires an enabled relay/);
	});

	it("explicit relay opt-out overrides the setting and environment", () => {
		expect(
			resolveBrowserKind(
				{ action: "open", app: { relay: false }, headed: false, globalState: false },
				session({ "browser.relay": true }),
				{ PI_BROWSER_RELAY: "1" },
			),
		).toMatchObject({ kind: "headless", headless: false, globalState: true });
	});

	it.each([{ path: "chrome.exe" }, { cdp_url: "http://127.0.0.1:9222" }, { tern: true }, { args: [] }])(
		"rejects competing modes for explicit and configured relay: %j",
		app => {
			for (const relay of [undefined, true]) {
				expect(() =>
					resolveBrowserKind(
						{ action: "open", app: { ...app, args: app.args ? [...app.args] : undefined, relay } },
						session({ "browser.relay": true }),
						{},
					),
				).toThrow(/app.path, app.cdp_url, app.tern:true, and app.args are incompatible/);
			}
		},
	);

	it("rejects file access on the user's relay profile", () => {
		expect(() =>
			resolveBrowserKind({ action: "open", app: { relay: true }, allow_file_access: true }, session(), {}),
		).toThrow(/user's relay profile; allow_file_access:true is incompatible/);
	});
});
