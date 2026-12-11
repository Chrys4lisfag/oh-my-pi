import { discoverRelayEndpoints } from "../../src/tools/browser/relay/discovery";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createBrowserPrelude, resolveBrowserKind, resolveRelayKind } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { acquireBrowser, releaseBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import type { RelayKind } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/kind";
import { DISCARDED_TABS_PROTOCOL_VERSION } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/protocol";
import { toolSession } from "../helpers/Ucodingagen5";

describe("resolveRelayKind", () => {
	it.each([
		["absent options", null, {}, null],
		["disabled by default", {}, {}, null],
		["enabled by settings", { settingEnabled: true }, {}, ""],
		["trimmed URL", { settingEnabled: true, url: "http://127.0.0.1:9333///" }, {}, "http://127.0.0.1:9333"],
		["blank URL", { settingEnabled: true, url: "   " }, {}, ""],
		["disabled by env", { settingEnabled: true }, { PI_BROWSER_RELAY: "0" }, null],
		["required by env", { settingEnabled: false }, { PI_BROWSER_RELAY: "only" }, ""],
		["enabled by env", { settingEnabled: false }, { PI_BROWSER_RELAY: "1" }, ""],
	] as const)("resolves the relay when %s", async (_, options, env, endpoint) => {
		const expected: RelayKind | null =
			endpoint === null ? null : { kind: "relay", cdpUrl: endpoint || (await discoverRelayEndpoints())[0] || "" };
		expect(await resolveRelayKind(options, env)).toEqual(expected);
	});
});

function sessionWith(settings: Record<string, unknown> = {}, taskDepth?: number) {
	return toolSession(process.cwd(), { settings: Settings.isolated(settings), taskDepth });
}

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
	const session = (settings: Record<string, unknown> = {}) => sessionWith({ "browser.relay": false, ...settings });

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

describe("browser prelude relay guidance", () => {
	const ENV_KEYS = [
		"PI_BROWSER_RELAY",
		"PI_BROWSER_TERN",
		"PI_BROWSER_CMUX",
		"TERN_PANE_SOCKET",
		"TERN_PANE",
		"CMUX_SOCKET_PATH",
		// Inherited from an interactive omp when the tests run from its bash tool.
		"PI_TERMINAL_OWNER_PID",
	] as const;
	const savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	beforeEach(() => {
		for (const key of ENV_KEYS) delete process.env[key];
	});
	afterEach(() => {
		for (const key of ENV_KEYS) {
			if (savedEnv[key] === undefined) delete process.env[key];
			else process.env[key] = savedEnv[key];
		}
	});

	it("tells the model an open without app drives the user's Chrome only while that is what it does", async () => {
		for (const [settings, env] of [
			[{ "browser.relay": true }, undefined],
			[{ "browser.relay": false }, undefined],
			[{ "browser.relay": true }, "0"],
			[{ "browser.relay": false }, "1"],
		] as const) {
			if (env === undefined) delete process.env.PI_BROWSER_RELAY;
			else process.env.PI_BROWSER_RELAY = env;
			const session = sessionWith(settings);
			const onRelay = (await resolveBrowserKind({ action: "open" }, session)).kind === "relay";
			const guidance = createBrowserPrelude(session).guidance;
			expect(guidance?.includes('`app: "auto"` for a throwaway managed browser') ?? false).toBe(onRelay);
		}
	});
});

describe("resolveBrowserKind in a subagent", () => {
	const subagent = (settings: Record<string, unknown>, taskDepth = 1) => sessionWith(settings, taskDepth);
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
	const sessionAt = (taskDepth: number) => sessionWith({}, taskDepth);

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
