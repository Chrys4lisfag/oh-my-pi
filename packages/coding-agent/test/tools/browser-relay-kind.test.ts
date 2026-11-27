import { discoverRelayEndpoints } from "../../src/tools/browser/relay/discovery";
import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createBrowserPrelude, resolveBrowserKind, resolveRelayKind } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { acquireBrowser, releaseBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import type { RelayKind } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/kind";
import { DISCARDED_TABS_PROTOCOL_VERSION } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/protocol";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";

describe("resolveRelayKind", () => {
	it("is disabled by default", async () => {
		expect(await resolveRelayKind(null, {})).toBeNull();
		expect(await resolveRelayKind({}, {})).toBeNull();
	});

	it("resolves the default endpoint when the setting enables it", async () => {
		expect(await resolveRelayKind({ settingEnabled: true }, {})).toEqual({
			kind: "relay",
			cdpUrl: (await discoverRelayEndpoints())[0] ?? "",
		});
	});

	it("uses the configured URL and trims trailing slashes", async () => {
		expect(await resolveRelayKind({ settingEnabled: true, url: "http://127.0.0.1:9333///" }, {})).toEqual({
			kind: "relay",
			cdpUrl: "http://127.0.0.1:9333",
		});
	});

	it("falls back to the default endpoint for a blank URL", async () => {
		expect(await resolveRelayKind({ settingEnabled: true, url: "   " }, {})).toEqual({
			kind: "relay",
			cdpUrl: (await discoverRelayEndpoints())[0] ?? "",
		});
	});

	it("PI_BROWSER_RELAY=0 disables the relay even when the setting enables it", async () => {
		expect(await resolveRelayKind({ settingEnabled: true }, { PI_BROWSER_RELAY: "0" })).toBeNull();
	});

	it("PI_BROWSER_RELAY=only enables the relay when the setting is off", async () => {
		expect(await resolveRelayKind({ settingEnabled: false }, { PI_BROWSER_RELAY: "only" })).toEqual({
			kind: "relay",
			cdpUrl: (await discoverRelayEndpoints())[0] ?? "",
		});
	});

	it("PI_BROWSER_RELAY=1 enables the relay when the setting is off", async () => {
		expect(await resolveRelayKind({ settingEnabled: false }, { PI_BROWSER_RELAY: "1" })).toEqual({
			kind: "relay",
			cdpUrl: (await discoverRelayEndpoints())[0] ?? "",
		});
	});
});

describe("Windows relay acquisition", () => {
	it("verifies identity before CDP and uses the fixed socket without attempting a restart", async () => {
		const windowsInstance = crypto.randomUUID();
		const protocol = String(DISCARDED_TABS_PROTOCOL_VERSION);
		const ready = {
			ompRelayVersion: "1.0.0",
			ompRelayInstance: windowsInstance,
			ompRelayDiscardedTabsProtocol: protocol,
			ompExtensionDiscardedTabsProtocol: protocol,
			ompRelayCdpClients: 0,
		};
		let version: Record<string, unknown> = {};
		const requests: string[] = [];
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, server) {
				const path = new URL(request.url).pathname;
				requests.push(`${request.method} ${path}`);
				if (path === "/json/version") {
					return Response.json({ ...version, webSocketDebuggerUrl: `ws://${server.url.host}/advertised` });
				}
				if (path === "/cdp" && server.upgrade(request)) return;
				return new Response(null, { status: 404 });
			},
			websocket: {
				message(ws, message) {
					const { id, method } = JSON.parse(String(message)) as { id: number; method: string };
					ws.send(
						JSON.stringify({
							id,
							result: method === "Target.getBrowserContexts" ? { browserContextIds: [] } : {},
						}),
					);
				},
			},
		});
		const kind: RelayKind = { kind: "relay", cdpUrl: server.url.origin, windowsInstance };
		const opts = { cwd: process.cwd(), signal: AbortSignal.timeout(3_000) };
		for (const unverified of [
			{ Browser: "Chrome/151" },
			{ ...ready, ompRelayVersion: "" },
			{ ...ready, ompRelayInstance: crypto.randomUUID() },
		]) {
			version = unverified;
			await expect(acquireBrowser(kind, opts)).rejects.toThrow(/verified Windows relay did not answer/);
		}
		version = { ...ready, ompRelayDiscardedTabsProtocol: "" };
		await expect(acquireBrowser(kind, opts)).rejects.toThrow(/Windows relay or Chrome extension is incompatible/);
		expect(requests.splice(0)).toEqual(Array(4).fill("GET /json/version"));

		version = ready;
		const handle = await acquireBrowser(kind, opts);
		try {
			expect("wsEndpoint" in handle && handle.wsEndpoint).toBe(`ws://${server.url.host}/cdp`);
			await expect(acquireBrowser({ ...kind, windowsInstance: crypto.randomUUID() }, opts)).rejects.toThrow(
				/verified Windows relay did not answer/,
			);
			expect(requests).toEqual(["GET /json/version", "GET /cdp", "GET /json/version"]);
		} finally {
			await releaseBrowser(handle, { kill: false });
		}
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

	it.each([undefined, false, true])("explicit relay ignores managed profile flags=%s", async flag => {
		expect(
			await resolveBrowserKind(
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

	it("selects configured and environment-enabled relay with optional targets", async () => {
		const discovered = (await discoverRelayEndpoints())[0] ?? "";
		for (const app of [undefined, { target: "Account" }]) {
			expect(await resolveBrowserKind({ action: "open", app }, session({ "browser.relay": true }), {})).toEqual({
				kind: "relay",
				cdpUrl: discovered,
			});
			expect(await resolveBrowserKind({ action: "open", app }, session(), { PI_BROWSER_RELAY: "1" })).toEqual({
				kind: "relay",
				cdpUrl: discovered,
			});
		}
	});

	it("honors the relay kill switch without silently replacing an explicit relay", async () => {
		const env = { PI_BROWSER_RELAY: "0" };
		await expect(
			resolveBrowserKind({ action: "open", app: { relay: true } }, session({ "browser.relay": true }), env),
		).rejects.toThrow(/app.relay:true is disabled by PI_BROWSER_RELAY/);
		expect(await resolveBrowserKind({ action: "open" }, session({ "browser.relay": true }), env)).toMatchObject({
			kind: "headless",
			headless: false,
			globalState: true,
		});
		await expect(
			resolveBrowserKind({ action: "open", app: { target: "Account" } }, session({ "browser.relay": true }), env),
		).rejects.toThrow(/app.target requires an enabled relay/);
	});

	it("explicit relay opt-out overrides the setting and environment", async () => {
		expect(
			await resolveBrowserKind(
				{ action: "open", app: { relay: false }, headed: false, globalState: false },
				session({ "browser.relay": true }),
				{ PI_BROWSER_RELAY: "1" },
			),
		).toMatchObject({ kind: "headless", headless: false, globalState: true });
	});

	it.each([{ path: "chrome.exe" }, { cdp_url: "http://127.0.0.1:9222" }, { tern: true }, { args: [] }])(
		"rejects competing modes for explicit and configured relay: %j",
		async app => {
			for (const relay of [undefined, true]) {
				await expect(
					resolveBrowserKind(
						{ action: "open", app: { ...app, args: app.args ? [...app.args] : undefined, relay } },
						session({ "browser.relay": true }),
						{},
					),
				).rejects.toThrow(/app.path, app.cdp_url, app.tern:true, and app.args are incompatible/);
			}
		},
	);

	it("rejects file access on the user's relay profile", async () => {
		await expect(
			resolveBrowserKind({ action: "open", app: { relay: true }, allow_file_access: true }, session(), {}),
		).rejects.toThrow(/user's relay profile; allow_file_access:true is incompatible/);
	});
});

describe("resolveBrowserKind in a subagent", () => {
	const subagent = (settings: Record<string, unknown>, taskDepth = 1): ToolSession =>
		({
			cwd: process.cwd(),
			hasUI: false,
			taskDepth,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(settings),
		}) as ToolSession;
	const pane = {
		TERN_PANE_SOCKET: "/tmp/tern.sock",
		TERN_PANE: "1",
		CMUX_SOCKET_PATH: "/tmp/cmux.sock",
		PI_BROWSER_WEBKIT: "0",
	};

	it("skips the relay, Tern and cmux the parent would use for an open without app", async () => {
		expect((await resolveBrowserKind({ action: "open" }, subagent({ "browser.relay": true }), pane)).kind).toBe(
			"headless",
		);
		expect(
			(await resolveBrowserKind({ action: "open" }, subagent({}), { ...pane, PI_BROWSER_RELAY: "1" })).kind,
		).toBe("headless");
		// Managed opens never attach to a configured CDP endpoint, in a subagent either.
		await expect(
			resolveBrowserKind(
				{ action: "open" },
				subagent({ "browser.relay": true, "browser.cdpUrl": "http://127.0.0.1:9222" }),
				pane,
			),
		).rejects.toThrow(/configured browser.cdpUrl is incompatible/);
	});

	it("skips Tern and cmux even when PI_BROWSER_TERN=1 or PI_BROWSER_CMUX=1 forces them for the parent", async () => {
		const forced = { ...pane, PI_BROWSER_TERN: "1", PI_BROWSER_CMUX: "1" };
		expect((await resolveBrowserKind({ action: "open" }, subagent({}), forced)).kind).toBe("headless");
		expect(
			(
				await resolveBrowserKind({ action: "open" }, subagent({}), {
					CMUX_SOCKET_PATH: "/tmp/cmux.sock",
					PI_BROWSER_CMUX: "1",
					PI_BROWSER_WEBKIT: "0",
				})
			).kind,
		).toBe("headless");
	});

	it("leaves a /tan clone (task depth 0) on its parent's defaults, which its copied prompt describes", async () => {
		expect((await resolveBrowserKind({ action: "open" }, subagent({ "browser.relay": true }, 0), pane)).kind).toBe(
			"relay",
		);
	});

	it("still opens the user's Chrome when the open asks, without managed fallbacks", async () => {
		const session = subagent({ "browser.relay": true });
		expect((await resolveBrowserKind({ action: "open", app: "relay" }, session, pane)).kind).toBe("relay");
		// Tern opens and target-only adoption are outside the managed/relay policy.
		await expect(resolveBrowserKind({ action: "open", app: "tern" }, session, pane)).rejects.toThrow(/app.tern:true/);
		await expect(resolveBrowserKind({ action: "open", target: "docs" }, session, pane)).rejects.toThrow(
			/app.target requires an enabled relay/,
		);
		await expect(
			resolveBrowserKind({ action: "open", app: "relay" }, session, { ...pane, PI_BROWSER_RELAY: "0" }),
		).rejects.toThrow(/disabled by PI_BROWSER_RELAY/);
	});

	it("gets no relay guidance, since its open without app stays out of the user's Chrome", () => {
		const saved = process.env.PI_BROWSER_RELAY;
		delete process.env.PI_BROWSER_RELAY;
		try {
			const guidance = createBrowserPrelude(subagent({ "browser.relay": true })).guidance;
			expect(guidance).toBe(createBrowserPrelude(subagent({ "browser.relay": false })).guidance);
		} finally {
			if (saved !== undefined) process.env.PI_BROWSER_RELAY = saved;
		}
	});
});

describe("relay-only sessions (PI_BROWSER_RELAY=only)", () => {
	const only = { PI_BROWSER_RELAY: "only" };
	const sessionAt = (taskDepth: number): ToolSession =>
		({
			cwd: process.cwd(),
			hasUI: false,
			taskDepth,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({}),
		}) as ToolSession;

	it("sends every open to the relay, a subagent's included", async () => {
		expect((await resolveBrowserKind({ action: "open" }, sessionAt(0), only)).kind).toBe("relay");
		expect((await resolveBrowserKind({ action: "open" }, sessionAt(1), only)).kind).toBe("relay");
		expect((await resolveBrowserKind({ action: "open", app: "relay" }, sessionAt(1), only)).kind).toBe("relay");
	});

	it("refuses any other app", async () => {
		for (const app of ["auto", "own", "http://127.0.0.1:9222"]) {
			await expect(resolveBrowserKind({ action: "open", app }, sessionAt(0), only)).rejects.toThrow(
				"This session drives the user's Chrome through the omp extension and has no other browser",
			);
		}
	});

	it("tells the model the user's Chrome is the only browser", () => {
		const saved = process.env.PI_BROWSER_RELAY;
		process.env.PI_BROWSER_RELAY = "only";
		try {
			for (const depth of [0, 1]) {
				const guidance = createBrowserPrelude(sessionAt(depth)).guidance;
				expect(guidance).toContain("There is no other browser");
				expect(guidance).toContain("the user's Chrome");
				expect(guidance).not.toContain('app: "auto"');
			}
		} finally {
			if (saved === undefined) delete process.env.PI_BROWSER_RELAY;
			else process.env.PI_BROWSER_RELAY = saved;
		}
	});
});
