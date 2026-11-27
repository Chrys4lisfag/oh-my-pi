import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveBrowserKind, resolveWebKitKind, type WebKitKind } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { hostExecutableName } from "@oh-my-pi/pi-coding-agent/tools/browser/webkit/kind";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";

let root: string;
/** An engine directory holding an executable host under this platform's name. */
let engineDir: string;
let executable: string;
/** An engine directory without one. */
let emptyDir: string;

beforeAll(async () => {
	// Real path: the kind names the host by its real path (macOS's tmpdir is a link).
	root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "webkit-kind-")));
	engineDir = path.join(root, "engine");
	emptyDir = path.join(root, "empty");
	executable = path.join(engineDir, hostExecutableName(process.platform));
	await fs.mkdir(emptyDir);
	await Bun.write(executable, "#!/bin/sh\n");
	await fs.chmod(executable, 0o755);
});

afterAll(async () => {
	await fs.rm(root, { recursive: true, force: true });
});

function session(settings: Record<string, unknown> = {}): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated({ "browser.relay": false, ...settings }),
	};
}

const REQUIRED = { action: "open", app: "webkit" } as const;
const MANAGED = { kind: "headless", headless: false, globalState: true } as const;
const MISSING_ENGINE = /app: "webkit" requires omp's WebKit engine/;

describe("resolveBrowserKind with omp's WebKit host", () => {
	it('finds the host for app: "webkit" through the env override or the path setting', async () => {
		const webkit: WebKitKind = { kind: "webkit", path: executable };
		expect(await resolveBrowserKind(REQUIRED, session(), { PI_BROWSER_WEBKIT_PATH: engineDir })).toEqual(webkit);
		// The setting may name the executable itself.
		expect(await resolveBrowserKind(REQUIRED, session({ "browser.webkitPath": executable }), {})).toEqual(webkit);
		// The env override is not a fallback chain: one that holds no host hides the setting.
		await expect(
			resolveBrowserKind(REQUIRED, session({ "browser.webkitPath": engineDir }), {
				PI_BROWSER_WEBKIT_PATH: emptyDir,
			}),
		).rejects.toThrow(MISSING_ENGINE);
	});

	it("never picks WebKit for an open that does not name it, even with the host installed", async () => {
		const env = { PI_BROWSER_WEBKIT_PATH: engineDir };
		expect(await resolveBrowserKind({ action: "open" }, session(), env)).toMatchObject(MANAGED);
		expect(await resolveBrowserKind({ action: "open" }, session({ "browser.webkit": true }), env)).toMatchObject(
			MANAGED,
		);
		expect(await resolveBrowserKind({ action: "open" }, session(), { ...env, PI_BROWSER_WEBKIT: "1" })).toMatchObject(
			MANAGED,
		);
	});

	it("keeps a subagent's open on managed Chromium unless it names WebKit, whatever the parent enables", async () => {
		const child = { ...session({ "browser.relay": true }), taskDepth: 1 };
		const env = {
			PI_BROWSER_WEBKIT_PATH: engineDir,
			PI_BROWSER_RELAY: "1",
			PI_BROWSER_TERN: "1",
			PI_BROWSER_CMUX: "1",
			TERN_PANE_SOCKET: "/tmp/tern.sock",
			TERN_PANE: "1",
			CMUX_SOCKET_PATH: "/tmp/cmux.sock",
		};
		expect(await resolveBrowserKind({ action: "open" }, child, env)).toMatchObject(MANAGED);
		expect(await resolveBrowserKind(REQUIRED, child, env)).toEqual({ kind: "webkit", path: executable });
	});

	it('fails app: "webkit" when no host executable resolves', async () => {
		await expect(resolveBrowserKind(REQUIRED, session(), { PI_BROWSER_WEBKIT_PATH: emptyDir })).rejects.toThrow(
			MISSING_ENGINE,
		);
		// Windows has no executable bit: any file there is runnable.
		if (process.platform !== "win32") {
			const plainFile = path.join(root, "not-executable");
			await Bun.write(plainFile, "");
			await fs.chmod(plainFile, 0o644);
			await expect(resolveBrowserKind(REQUIRED, session(), { PI_BROWSER_WEBKIT_PATH: plainFile })).rejects.toThrow(
				MISSING_ENGINE,
			);
		}
	});

	it('lets app: "webkit" override the browser.webkit setting, with PI_BROWSER_WEBKIT=0 still turning it off', async () => {
		const env = { PI_BROWSER_WEBKIT_PATH: engineDir };
		expect((await resolveBrowserKind(REQUIRED, session({ "browser.webkit": false }), env)).kind).toBe("webkit");
		await expect(resolveBrowserKind(REQUIRED, session(), { ...env, PI_BROWSER_WEBKIT: "0" })).rejects.toThrow(
			MISSING_ENGINE,
		);
	});

	it("runs the host a link leads to by its real path, with the viewer that ships beside it", async () => {
		const shown = path.join(root, "engine-with-viewer");
		const host = path.join(shown, "ABHost");
		const viewer = path.join(shown, "ABView");
		for (const file of [host, viewer]) {
			await Bun.write(file, "#!/bin/sh\n");
			await fs.chmod(file, 0o755);
		}
		// The executable may be named through a link (Tern links ~/.o2/lib/abkit to a version): the host
		// runs from the link's target, so it keeps its own version's helpers when the link moves on.
		const link = path.join(root, "abhost");
		await fs.symlink(host, link);
		const env = { PI_BROWSER_WEBKIT_PATH: link };
		const webkit: WebKitKind = { kind: "webkit", path: host, viewer };
		expect(await resolveBrowserKind({ ...REQUIRED, headed: true }, session(), env)).toEqual(webkit);
		expect(await resolveBrowserKind(REQUIRED, session({ "browser.headless": false }), env)).toEqual(webkit);
	});

	it("keeps managed opens on headed Chromium whatever headed or browser.headless ask", async () => {
		const env = { PI_BROWSER_WEBKIT_PATH: engineDir };
		expect(await resolveBrowserKind({ action: "open", headed: true }, session(), env)).toMatchObject(MANAGED);
		expect(await resolveBrowserKind({ action: "open" }, session({ "browser.headless": false }), env)).toMatchObject(
			MANAGED,
		);
		expect(
			await resolveBrowserKind({ action: "open", headed: false }, session({ "browser.headless": true }), env),
		).toMatchObject(MANAGED);
	});

	it('lets one open name Chromium with app: "chromium" and require the host with app: "webkit"', async () => {
		const env = { PI_BROWSER_WEBKIT_PATH: engineDir };
		const pane = { TERN_PANE_SOCKET: "/tmp/tern.sock", TERN_PANE: "42" };
		expect(await resolveBrowserKind({ action: "open", app: "chromium" }, session(), env)).toMatchObject(MANAGED);
		expect(
			await resolveBrowserKind({ action: "open", app: "chromium" }, session(), { ...env, ...pane }),
		).toMatchObject(MANAGED);

		// Required: it wins over the setting that turns the backend off, over Tern, cmux and a configured CDP URL.
		expect((await resolveBrowserKind(REQUIRED, session({ "browser.webkit": false }), env)).kind).toBe("webkit");
		expect((await resolveBrowserKind(REQUIRED, session({ "browser.headless": false }), env)).kind).toBe("webkit");
		expect(
			(
				await resolveBrowserKind(REQUIRED, session({ "browser.cdpUrl": "http://127.0.0.1:9333" }), {
					...env,
					...pane,
					CMUX_SOCKET_PATH: "/tmp/cmux.sock",
				})
			).kind,
		).toBe("webkit");

		// Required and unavailable is an error, never a quiet Chromium.
		await expect(resolveBrowserKind(REQUIRED, session(), { PI_BROWSER_WEBKIT_PATH: emptyDir })).rejects.toThrow(
			MISSING_ENGINE,
		);
		// Nothing an open asks for sends a required open elsewhere: a window it cannot show fails when it is shown.
		expect((await resolveBrowserKind({ ...REQUIRED, headed: true }, session(), env)).kind).toBe("webkit");
	});

	it("looks for the platform's executable name in an engine directory and takes a file path as given", async () => {
		const windowsEngine = path.join(root, "windows-engine");
		const windowsHost = path.join(windowsEngine, "ABHost.exe");
		const posixEngine = path.join(root, "posix-engine");
		const posixHost = path.join(posixEngine, "ABHost");
		for (const file of [windowsHost, posixHost]) {
			await Bun.write(file, "");
			await fs.chmod(file, 0o755);
		}
		const inDirectory = { PI_BROWSER_WEBKIT_PATH: windowsEngine };
		expect(resolveWebKitKind(null, inDirectory, "win32")).toEqual({ kind: "webkit", path: windowsHost });
		// The same directory holds no host for another platform, and a POSIX engine directory none for Windows.
		expect(resolveWebKitKind(null, inDirectory, "linux")).toBeNull();
		expect(resolveWebKitKind(null, { PI_BROWSER_WEBKIT_PATH: posixEngine }, "win32")).toBeNull();
		// A file is the executable whatever it is called and whatever the platform.
		expect(resolveWebKitKind(null, { PI_BROWSER_WEBKIT_PATH: windowsHost }, "linux")).toEqual({
			kind: "webkit",
			path: windowsHost,
		});
		expect(resolveWebKitKind(null, { PI_BROWSER_WEBKIT_PATH: posixHost }, "win32")).toEqual({
			kind: "webkit",
			path: posixHost,
		});
	});

	it("leaves an open without app to the relay or managed Chromium, never WebKit, Tern or cmux", async () => {
		const env = { PI_BROWSER_WEBKIT_PATH: engineDir };
		const pane = { TERN_PANE_SOCKET: "/tmp/tern.sock", TERN_PANE: "42" };
		expect((await resolveBrowserKind({ action: "open" }, session({ "browser.relay": true }), env)).kind).toBe(
			"relay",
		);
		expect(await resolveBrowserKind({ action: "open" }, session(), { ...env, ...pane })).toMatchObject(MANAGED);
		expect(
			await resolveBrowserKind({ action: "open" }, session(), { ...env, CMUX_SOCKET_PATH: "/tmp/cmux.sock" }),
		).toMatchObject(MANAGED);
		expect(await resolveBrowserKind({ action: "open", app: "own" }, session(), { ...env, ...pane })).toMatchObject(
			MANAGED,
		);
	});
});
