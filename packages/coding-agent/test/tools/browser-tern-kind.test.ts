import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveBrowserKind, resolveTernKind, type TernKind } from "@oh-my-pi/pi-coding-agent/tools/browser";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { TERMINAL_OWNER_ENV } from "@oh-my-pi/pi-coding-agent/tools/browser/terminal-owner";

const TERN_ENV = { TERN_PANE_SOCKET: "/tmp/tern.sock", TERN_PANE: "42" };
const TERN: TernKind = { kind: "tern", socketPath: "/tmp/tern.sock", pane: 42 };

function session(settings: Record<string, unknown> = {}): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated({ "browser.webkit": false, "browser.relay": false, ...settings }),
	};
}

describe("resolveTernKind", () => {
	it("needs both the daemon socket and a numeric pane", () => {
		expect(resolveTernKind(null, TERN_ENV)).toEqual(TERN);
		expect(resolveTernKind(null, { TERN_PANE_SOCKET: "/tmp/tern.sock" })).toBeNull();
		expect(resolveTernKind(null, { ...TERN_ENV, TERN_PANE: "pane-1" })).toBeNull();
	});

	it("lets PI_BROWSER_TERN override the setting in both directions", () => {
		expect(resolveTernKind({ settingEnabled: true }, { ...TERN_ENV, PI_BROWSER_TERN: "0" })).toBeNull();
		expect(resolveTernKind({ settingEnabled: false }, TERN_ENV)).toBeNull();
		expect(resolveTernKind({ settingEnabled: false }, { ...TERN_ENV, PI_BROWSER_TERN: "1" })).toEqual(TERN);
	});
});

describe("resolveBrowserKind with Tern", () => {
	const cmuxEnv = { ...TERN_ENV, CMUX_SOCKET_PATH: "/tmp/cmux.sock" };

	it("prefers Tern targets over cmux inside a Tern pane", async () => {
		expect(await resolveBrowserKind({ action: "targets" }, session(), cmuxEnv)).toEqual(TERN);
	});

	it("never hands a managed open to Tern or cmux", async () => {
		const managed = { kind: "headless", headless: false, globalState: true };
		expect(await resolveBrowserKind({ action: "open" }, session(), cmuxEnv)).toMatchObject(managed);
		expect(
			await resolveBrowserKind({ action: "open" }, session(), {
				...cmuxEnv,
				PI_BROWSER_TERN: "1",
				PI_BROWSER_CMUX: "1",
			}),
		).toMatchObject(managed);
		await expect(resolveBrowserKind({ action: "open", app: "tern" }, session(), TERN_ENV)).rejects.toThrow(
			/app.tern:true, and app.args are incompatible/,
		);
		await expect(resolveBrowserKind({ action: "open", target: "github" }, session(), TERN_ENV)).rejects.toThrow(
			/app.target requires an enabled relay/,
		);
	});

	it("keeps explicit app options, the relay and browser.cdpUrl ahead of Tern", async () => {
		expect(
			await resolveBrowserKind(
				{ action: "targets", app: { cdp_url: "http://127.0.0.1:9222" } },
				session(),
				TERN_ENV,
			),
		).toEqual({
			kind: "connected",
			cdpUrl: "http://127.0.0.1:9222",
		});
		expect((await resolveBrowserKind({ action: "targets" }, session({ "browser.relay": true }), TERN_ENV)).kind).toBe(
			"relay",
		);
		expect(
			(
				await resolveBrowserKind(
					{ action: "targets" },
					session({ "browser.cdpUrl": "http://127.0.0.1:9333" }),
					TERN_ENV,
				)
			).kind,
		).toBe("connected");
	});

	it("skips Tern for app.tern:false and the setting, falling through to cmux", async () => {
		expect((await resolveBrowserKind({ action: "targets", app: { tern: false } }, session(), cmuxEnv)).kind).toBe(
			"cmux",
		);
		expect((await resolveBrowserKind({ action: "targets" }, session({ "browser.tern": false }), cmuxEnv)).kind).toBe(
			"cmux",
		);
	});

	it("inspects Tern target matches even with the setting off, unless app.tern:false", async () => {
		const settings = session({ "browser.tern": false });
		expect(await resolveBrowserKind({ action: "targets", app: { target: "github" } }, settings, cmuxEnv)).toEqual(
			TERN,
		);
		expect(
			(await resolveBrowserKind({ action: "targets", app: { target: "github", tern: false } }, settings, cmuxEnv))
				.kind,
		).toBe("cmux");
	});

	it('app: "tern" forces Tern over settings and errors outside Tern', async () => {
		expect(
			await resolveBrowserKind(
				{ action: "targets", app: { tern: true } },
				session({ "browser.tern": false, "browser.cdpUrl": "http://127.0.0.1:9333" }),
				TERN_ENV,
			),
		).toEqual(TERN);
		await expect(resolveBrowserKind({ action: "targets", app: { tern: true } }, session(), {})).rejects.toThrow(
			/requires running inside a Tern pane/,
		);
	});
});

describe("resolveBrowserKind in a terminal another omp owns", () => {
	// An `omp -p` that an interactive omp's bash tool or eval cell started inherits its pane env and its claim.
	const paneEnv = { ...TERN_ENV, CMUX_SOCKET_PATH: "/tmp/cmux.sock" };
	const otherOwner = { [TERMINAL_OWNER_ENV]: String(process.pid + 1) };

	it("inspects managed Chromium instead of a Tern PiP or a cmux surface", async () => {
		expect((await resolveBrowserKind({ action: "targets" }, session(), { ...paneEnv, ...otherOwner })).kind).toBe(
			"headless",
		);
		expect(
			(
				await resolveBrowserKind({ action: "targets" }, session(), {
					CMUX_SOCKET_PATH: "/tmp/cmux.sock",
					...otherOwner,
				})
			).kind,
		).toBe("headless");
	});

	it("still uses a configured relay or CDP URL, which come before Tern", async () => {
		const env = { ...paneEnv, ...otherOwner };
		expect((await resolveBrowserKind({ action: "targets" }, session({ "browser.relay": true }), env)).kind).toBe(
			"relay",
		);
		expect(
			(await resolveBrowserKind({ action: "targets" }, session({ "browser.cdpUrl": "http://127.0.0.1:9333" }), env))
				.kind,
		).toBe("connected");
	});

	it("keeps Tern for the owner itself, its subagents and an unclaimed pane", async () => {
		const own = { [TERMINAL_OWNER_ENV]: String(process.pid) };
		expect(await resolveBrowserKind({ action: "targets" }, session(), { ...paneEnv, ...own })).toEqual(TERN);
		expect(await resolveBrowserKind({ action: "targets" }, session(), paneEnv)).toEqual(TERN);
	});

	it("still uses Tern or cmux when the call or the env asks for it", async () => {
		const env = { ...paneEnv, ...otherOwner };
		expect(await resolveBrowserKind({ action: "targets", app: "tern" }, session(), env)).toEqual(TERN);
		expect(await resolveBrowserKind({ action: "targets", target: "github" }, session(), env)).toEqual(TERN);
		expect(await resolveBrowserKind({ action: "targets" }, session(), { ...env, PI_BROWSER_TERN: "1" })).toEqual(
			TERN,
		);
		expect(
			(
				await resolveBrowserKind({ action: "targets" }, session(), {
					CMUX_SOCKET_PATH: "/tmp/cmux.sock",
					PI_BROWSER_CMUX: "1",
					...otherOwner,
				})
			).kind,
		).toBe("cmux");
	});

	it("opens managed Chromium in any pane, claimed or not", async () => {
		const own = { [TERMINAL_OWNER_ENV]: String(process.pid) };
		for (const env of [paneEnv, { ...paneEnv, ...own }, { ...paneEnv, ...otherOwner }]) {
			expect(await resolveBrowserKind({ action: "open" }, session(), env)).toMatchObject({
				kind: "headless",
				headless: false,
				globalState: true,
			});
		}
	});
});
