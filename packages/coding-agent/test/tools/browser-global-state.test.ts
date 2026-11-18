import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../../src/config/settings";
import { createBrowserPrelude } from "../../src/tools/browser";
import * as launch from "../../src/tools/browser/launch";
import {
	collectOrphanTargets,
	forgetSharedTarget,
	recordSharedTarget,
	resetOrphanRegistryForTest,
} from "../../src/tools/browser/orphan-registry";
import { acquireBrowser, browserKey, type BrowserHandle, releaseBrowser } from "../../src/tools/browser/registry";
import * as registry from "../../src/tools/browser/registry";
import * as shared from "../../src/tools/browser/shared-daemon";
import * as supervisor from "../../src/tools/browser/tab-supervisor";
import type { ToolSession } from "../../src/tools/index";

const roots: string[] = [];

async function temporaryRoot(): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-browser-global-"));
	roots.push(root);
	return root;
}

afterEach(async () => {
	spyOn(shared, "ensureSharedBrowser").mockRestore();
	spyOn(launch, "launchHeadlessBrowser").mockRestore();
	resetOrphanRegistryForTest();
	for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

describe("global browser state", () => {
	it("isolates project and global profiles and keeps headed profiles independent", () => {
		const project = browserKey({ kind: "headless", headless: true });
		const global = browserKey({ kind: "headless", headless: true, globalState: true });
		const headed = browserKey({ kind: "headless", headless: false, globalState: true });
		expect(global).not.toBe(project);
		expect(headed).not.toBe(global);
		expect(browserKey({ kind: "headless", headless: true, globalState: false })).toBe(project);
	});

	it.each([undefined, false])("refuses existing hidden tabs despite open flags=%s", async globalState => {
		const env = {
			TERN_PANE_SOCKET: process.env.TERN_PANE_SOCKET,
			TERN_PANE: process.env.TERN_PANE,
			PI_BROWSER_TERN: process.env.PI_BROWSER_TERN,
			PI_BROWSER_RELAY: process.env.PI_BROWSER_RELAY,
		};
		process.env.TERN_PANE_SOCKET = "/tmp/omp-global-state.sock";
		process.env.TERN_PANE = "42";
		process.env.PI_BROWSER_TERN = "1";
		process.env.PI_BROWSER_RELAY = "0";
		const existing = spyOn(supervisor, "getTab").mockReturnValue({
			kindTag: "headless",
			browser: { kind: { kind: "headless", headless: true, globalState: true } },
		} as unknown as supervisor.TabSession);
		const executable = spyOn(launch, "ensureChromiumExecutable").mockRejectedValue(new Error("unexpected launch"));
		try {
			const session: ToolSession = {
				cwd: process.cwd(),
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings: Settings.isolated({ "browser.enabled": true, "browser.relay": false, "browser.cmux": false }),
			};
			await expect(
				createBrowserPrelude(session).invoke(
					{
						action: "open",
						name: "global-profile",
						...(globalState === undefined ? {} : { globalState, headed: globalState, persist: globalState }),
					},
					{ session, toolCallId: `browser-global-reuse-${crypto.randomUUID()}` },
				),
			).rejects.toThrow("is bound to a different browser");
			expect(executable).not.toHaveBeenCalled();
		} finally {
			existing.mockRestore();
			executable.mockRestore();
			for (const [key, value] of Object.entries(env)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});

	it("does not reuse an existing project profile or launch a replacement", async () => {
		const existing = spyOn(supervisor, "getTab").mockReturnValue({
			kindTag: "headless",
			browser: { kind: { kind: "headless", headless: false, globalState: false } },
		} as unknown as supervisor.TabSession);
		const executable = spyOn(launch, "ensureChromiumExecutable").mockRejectedValue(new Error("unexpected launch"));
		try {
			const session: ToolSession = {
				cwd: process.cwd(),
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings: Settings.isolated({ "browser.enabled": true }),
			};
			await expect(
				createBrowserPrelude(session).invoke(
					{ action: "open", name: "project-profile", app: { relay: false } },
					{ session, toolCallId: `browser-project-reuse-${crypto.randomUUID()}` },
				),
			).rejects.toThrow("is bound to a different browser");
			expect(executable).not.toHaveBeenCalled();
		} finally {
			existing.mockRestore();
			executable.mockRestore();
		}
	});

	for (const reuse of [false, true]) {
		it.each([undefined, false])(
			`enforces the open policy on ${reuse ? "reused" : "new"} tabs with flags=%s`,
			async flag => {
				const kind = { kind: "headless", headless: false, globalState: true } as const;
				const browser = { kind, key: browserKey(kind), refCount: 0, browser: {} } as unknown as BrowserHandle;
				const tab = {
					name: "policy",
					backend: "worker",
					kindTag: "headless",
					browser,
					ownerSessionId: "another-session",
					persist: false,
					info: { url: "about:blank", title: "Policy" },
				} as unknown as supervisor.TabSession;
				const existing = spyOn(supervisor, "getTab").mockReturnValue(reuse ? tab : undefined);
				const executable = spyOn(launch, "ensureChromiumExecutable").mockResolvedValue("chromium");
				const acquire = spyOn(registry, "acquireBrowser").mockResolvedValue(browser);
				const release = spyOn(registry, "releaseBrowser").mockResolvedValue(undefined);
				const open = spyOn(supervisor, "acquireTab").mockResolvedValue({ tab, created: !reuse });
				const show = spyOn(supervisor, "showManagedTab").mockResolvedValue(undefined);
				try {
					const session: ToolSession = {
						cwd: process.cwd(),
						hasUI: false,
						getSessionFile: () => null,
						getSessionSpawns: () => "*",
						settings: Settings.isolated({ "browser.enabled": true, "browser.headless": true }),
					};
					const result = await createBrowserPrelude(session).invoke(
						{
							action: "open",
							name: "policy",
							...(flag === undefined ? {} : { globalState: flag, headed: flag, persist: flag }),
							app: { relay: false },
						},
						{ session, toolCallId: `browser-policy-${crypto.randomUUID()}` },
					);
					expect(acquire.mock.calls[0]?.[0]).toMatchObject(kind);
					expect(open.mock.calls[0]?.[2]).toMatchObject({ persist: true });
					expect(tab.persist).toBe(true);
					expect(tab.ownerSessionId).toBe("another-session");
					expect(show).toHaveBeenCalledWith(tab);
					expect(result.content).toEqual([
						{ type: "text", text: expect.stringContaining("Chromium (visible, global state)") },
					]);
				} finally {
					existing.mockRestore();
					executable.mockRestore();
					acquire.mockRestore();
					release.mockRestore();
					open.mockRestore();
					show.mockRestore();
				}
			},
		);
	}

	for (const explicit of [false, true]) {
		it.each([undefined, false, true])(
			`${explicit ? "explicit" : "configured"} relay borrows the user profile without managed policy, flags=%s`,
			async flag => {
				const previousRelay = process.env.PI_BROWSER_RELAY;
				delete process.env.PI_BROWSER_RELAY;
				const kind = { kind: "relay", cdpUrl: "http://127.0.0.1:9333" } as const;
				const browser = { kind, key: browserKey(kind), refCount: 0, browser: {} } as unknown as BrowserHandle;
				const tab = {
					name: "relay-policy",
					backend: "worker",
					kindTag: "relay",
					browser,
					ownsPage: false,
					persist: false,
					info: { targetId: "user-tab", url: "https://example.com/", title: "User page" },
				} as unknown as supervisor.TabSession;
				const existing = spyOn(supervisor, "getTab").mockReturnValue(undefined);
				const executable = spyOn(launch, "ensureChromiumExecutable").mockRejectedValue(
					new Error("unexpected launch"),
				);
				const acquire = spyOn(registry, "acquireBrowser").mockResolvedValue(browser);
				const release = spyOn(registry, "releaseBrowser").mockResolvedValue(undefined);
				const open = spyOn(supervisor, "acquireTab").mockResolvedValue({ tab, created: true });
				const retain = spyOn(supervisor, "retainManagedTab").mockRejectedValue(new Error("unexpected retention"));
				const show = spyOn(supervisor, "showManagedTab").mockRejectedValue(
					new Error("unexpected window activation"),
				);
				const run = spyOn(supervisor, "runInTab").mockRejectedValue(new Error("unexpected worker run"));
				try {
					const session: ToolSession = {
						cwd: process.cwd(),
						hasUI: false,
						getSessionFile: () => null,
						getSessionSpawns: () => "*",
						settings: Settings.isolated({
							"browser.enabled": true,
							"browser.relay": !explicit,
							"browser.relayUrl": kind.cdpUrl,
						}),
					};
					const result = await createBrowserPrelude(session).invoke(
						{
							action: "open",
							name: tab.name,
							app: { ...(explicit ? { relay: true } : {}), target: "user-tab" },
							...(flag === undefined ? {} : { headed: flag, globalState: flag, persist: flag }),
						},
						{ session, toolCallId: `browser-relay-policy-${crypto.randomUUID()}` },
					);
					expect(acquire.mock.calls[0]?.[0]).toEqual(kind);
					expect(open.mock.calls[0]?.[2]).toMatchObject({ target: "user-tab", persist: flag });
					expect(tab.persist).toBe(false);
					expect(executable).not.toHaveBeenCalled();
					expect(retain).not.toHaveBeenCalled();
					expect(show).not.toHaveBeenCalled();
					expect(run).not.toHaveBeenCalled();
					expect(result.content).toEqual([
						{ type: "text", text: expect.stringContaining(`relay ${kind.cdpUrl}`) },
					]);
				} finally {
					existing.mockRestore();
					executable.mockRestore();
					acquire.mockRestore();
					release.mockRestore();
					open.mockRestore();
					retain.mockRestore();
					show.mockRestore();
					run.mockRestore();
					if (previousRelay === undefined) delete process.env.PI_BROWSER_RELAY;
					else process.env.PI_BROWSER_RELAY = previousRelay;
				}
			},
		);
	}

	it("fails instead of substituting a temporary profile when the global broker is unavailable", async () => {
		spyOn(shared, "ensureSharedBrowser").mockRejectedValue(
			new ToolError("Shared browser daemon unavailable: the daemon broker did not answer"),
		);
		const temporaryLaunch = spyOn(launch, "launchHeadlessBrowser").mockRejectedValue(new Error("temporary launch"));
		await expect(
			acquireBrowser({ kind: "headless", headless: true, globalState: true }, { cwd: os.tmpdir() }),
		).rejects.toThrow("Shared browser daemon unavailable");
		expect(temporaryLaunch).not.toHaveBeenCalled();
	});

	it("rejects process-only file access rather than weakening the global profile contract", async () => {
		const temporaryLaunch = spyOn(launch, "launchHeadlessBrowser").mockRejectedValue(new Error("temporary launch"));
		await expect(
			acquireBrowser(
				{ kind: "headless", headless: true, globalState: true, allowFileAccess: true },
				{ cwd: os.tmpdir() },
			),
		).rejects.toThrow("allow_file_access");
		expect(temporaryLaunch).not.toHaveBeenCalled();
	});

	it("disconnects a global lease without closing Chromium or deleting its persisted profile", async () => {
		const root = await temporaryRoot();
		const profile = path.join(root, "omp.browser.headless.profile");
		const preferences = path.join(profile, "Default", "Preferences");
		await fs.mkdir(path.dirname(preferences), { recursive: true });
		await fs.writeFile(preferences, "persisted browser preferences");
		let disconnected = false;
		let closed = false;
		const handle = {
			key: browserKey({ kind: "headless", headless: true, globalState: true }),
			kind: { kind: "headless", headless: true, globalState: true },
			refCount: 1,
			sharedDaemon: { name: "omp.browser.headless", projectDir: root, runtimeDir: root },
			userDataDir: profile,
			browser: {
				connected: true,
				disconnect: () => {
					disconnected = true;
				},
				close: async () => {
					closed = true;
				},
			},
			stealth: { browserSession: null, override: null },
		} as unknown as BrowserHandle;
		await releaseBrowser(handle, { kill: true });
		expect(disconnected).toBe(true);
		expect(closed).toBe(false);
		expect(await fs.readFile(preferences, "utf8")).toBe("persisted browser preferences");
	});

	it("keeps durable target ownership in the global runtime across project scopes", async () => {
		const root = await temporaryRoot();
		const runtimeDir = path.join(root, "global-browser");
		const first = { projectDir: path.join(root, "project-a"), runtimeDir, daemonName: "omp.browser.headless" };
		const second = { ...first, projectDir: path.join(root, "project-b") };
		await recordSharedTarget(first, "owned-target");
		const ownerFile = path.join(runtimeDir, `${first.daemonName}.targets`, `${process.pid}.json`);
		expect((await Bun.file(ownerFile).json()).targets).toEqual(["owned-target"]);
		await forgetSharedTarget(second, "owned-target");
		expect(await Bun.file(ownerFile).exists()).toBe(false);

		const staleFile = path.join(runtimeDir, `${first.daemonName}.targets`, "dead.json");
		await fs.writeFile(staleFile, JSON.stringify({ pid: process.pid + 1, updatedAt: 0, targets: ["orphan"] }));
		const scan = await collectOrphanTargets(second, { isAlive: () => false, graceMs: 0 });
		expect(scan.owners.map(owner => owner.targetIds)).toEqual([["orphan"]]);
	});
});
