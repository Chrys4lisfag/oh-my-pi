/**
 * Regression tests for issue #6365: the browser prelude host must apply the
 * requested `timeout` to the *entire* open lifecycle (browser acquisition +
 * tab acquisition), and must hold one explicit browser lease across tab
 * acquisition so a refCount:0 browser is never orphaned by an abort/timeout
 * nor disposed out from under a concurrent open of a different tab name.
 *
 * The managed shared-Chromium/CDP and worker transports are simulated; the host,
 * registry, tab acquisition, lease accounting, and rollback paths remain real.
 */

import * as os from "node:os";
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import * as attach from "@oh-my-pi/pi-coding-agent/tools/browser/attach";
import { CmuxSocketClient } from "@oh-my-pi/pi-coding-agent/tools/browser/cmux/socket-client";
import * as launch from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import * as registry from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import * as orphanRegistry from "@oh-my-pi/pi-coding-agent/tools/browser/orphan-registry";
import * as shared from "@oh-my-pi/pi-coding-agent/tools/browser/shared-daemon";
import type { WorkerInbound, WorkerOutbound } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-protocol";
import * as supervisor from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { UnitLease } from "@oh-my-pi/pi-coding-agent/tools/browser/unit-lease";
import * as probe from "@oh-my-pi/pi-coding-agent/tools/browser/relay/probe";
import { getTabsMapForTest, releaseTab } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import type { Browser } from "puppeteer-core";
import { rejectionOf } from "../helpers/rejection";
import { acquireExternalTab } from "./acquire-external-tab";

function makeSession(): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({
			"browser.enabled": true,
			"browser.cmux": false,
			// Relay tests stub the relay probe; never discover a real user's browser.
			"browser.relayUrl": "http://127.0.0.1:1",
			"browser.tern": false,
			"browser.relay": false,
			"tools.maxTimeout": 0,
		}),
		getEvalKernelOwnerId: () => "session-open-lease",
	};
}

function createBrowserHost() {
	const session = makeSession();
	const prelude = createBrowserPrelude(session);
	return (parameters: unknown, signal?: AbortSignal) =>
		prelude.invoke(parameters, {
			session,
			toolCallId: "browser-open-lease-test",
			signal,
		});
}

async function drainAllTabs(): Promise<void> {
	// oxlint-disable-next-line unicorn/no-useless-spread -- releasing tabs mutates the map
	for (const name of [...getTabsMapForTest().keys()]) {
		await releaseTab(name, { kill: false }).catch(() => undefined);
	}
}

const fixtureCleanup: Array<() => Promise<void>> = [];

class ManagedWorker extends EventTarget {
	readonly entered = Promise.withResolvers<void>();
	readonly ready = Promise.withResolvers<void>();
	readonly sent: WorkerInbound[] = [];
	readonly terminate = vi.fn(() => undefined);

	constructor(
		readonly targetId: string,
		readonly pages: Set<string>,
	) {
		super();
	}

	postMessage(message: WorkerInbound): void {
		this.sent.push(message);
		if (message.type === "init") {
			this.pages.add(this.targetId);
			this.#emit({ type: "setup" });
			this.#emit({ type: "page-created", targetId: this.targetId });
			this.entered.resolve();
			void this.ready.promise.then(() => {
				if (this.terminate.mock.calls.length) return;
				this.#emit({
					type: "ready",
					info: { targetId: this.targetId, url: "about:blank", title: "", viewport: launch.DEFAULT_VIEWPORT },
				});
			});
		} else if (message.type === "close") {
			if (!message.keepPage) this.pages.delete(this.targetId);
			queueMicrotask(() => this.#emit({ type: "closed" }));
		}
	}

	#emit(message: WorkerOutbound): void {
		this.dispatchEvent(new MessageEvent("message", { data: message }));
	}
}

function managedChromium(deferTargetClose = false) {
	// Bun's native AbortSignal timeout can stall when worker-init timers coexist in bun test.
	spyOn(AbortSignal, "timeout").mockImplementation(milliseconds => {
		const controller = new AbortController();
		setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), milliseconds).unref();
		return controller.signal;
	});
	const pages = new Set<string>();
	const closed: string[] = [];
	const activated: string[] = [];
	const connections: Array<{ browser: Browser; disconnect: () => void; close: () => Promise<never> }> = [];
	const workers: ManagedWorker[] = [];
	const starts: Array<PromiseWithResolvers<ManagedWorker>> = [];
	const acquisitions: Promise<supervisor.AcquireTabResult>[] = [];
	const targetClose = Promise.withResolvers<void>();
	const targetCloseStarted = Promise.withResolvers<void>();
	if (!deferTargetClose) targetClose.resolve();
	fixtureCleanup.push(async () => {
		targetClose.resolve();
		for (const worker of workers) worker.ready.resolve();
		await Promise.allSettled(acquisitions);
		await flushAcquisitionCleanup();
	});
	const acquireTab = supervisor.acquireTab;
	spyOn(supervisor, "acquireTab").mockImplementation((...args) => {
		const acquisition = acquireTab(...args);
		void acquisition.catch(() => undefined);
		acquisitions.push(acquisition);
		return acquisition;
	});
	function connection() {
		let connected = true;
		const disconnect = vi.fn(() => {
			connected = false;
		});
		const close = vi.fn(async () => {
			throw new Error("Shared Chromium must not be closed");
		});
		// Puppeteer enables target discovery on the root connection when it connects.
		function channel(discoverByDefault: boolean) {
			const destroyedHandlers = new Set<(event: { targetId: string }) => void>();
			let discover = discoverByDefault;
			return {
				send: async (method: string, params?: { targetId?: string; discover?: boolean }) => {
					if (!connected) throw new Error("CDP connection already released");
					if (method === "Target.setDiscoverTargets") {
						discover = params?.discover ?? false;
						return {};
					}
					if (method === "Target.closeTarget") {
						const id = params?.targetId;
						if (!id) throw new Error("Missing close target");
						targetCloseStarted.resolve();
						await targetClose.promise;
						if (!connected) throw new Error("CDP connection released before target cleanup");
						closed.push(id);
						const removed = pages.delete(id);
						if (removed && discover) {
							for (const handler of destroyedHandlers) handler({ targetId: id });
						}
						return { success: removed };
					}
					if (method === "Target.getTargets") {
						return { targetInfos: [...pages].map(targetId => ({ targetId })) };
					}
					if (method === "Browser.getWindowForTarget") return { windowId: 1, bounds: { windowState: "normal" } };
					if (method === "Target.activateTarget" && params?.targetId) {
						activated.push(params.targetId);
						return {};
					}
					throw new Error(`Unexpected CDP command: ${method}`);
				},
				on: (_event: "Target.targetDestroyed", handler: (event: { targetId: string }) => void) =>
					destroyedHandlers.add(handler),
				off: (_event: "Target.targetDestroyed", handler: (event: { targetId: string }) => void) =>
					destroyedHandlers.delete(handler),
				detach: async () => {
					discover = false;
					destroyedHandlers.clear();
				},
				createSession: () => {
					throw new Error("Unexpected CDP session");
				},
			};
		}
		const browser = {
			get connected() {
				return connected;
			},
			disconnect,
			close,
			wsEndpoint: () => "ws://127.0.0.1/managed-lease-fixture",
			_connection: channel(true),
			target: () => ({
				createCDPSession: async () => channel(false),
			}),
		} as unknown as Browser;
		return { browser, disconnect, close };
	}
	spyOn(launch, "ensureChromiumExecutable").mockResolvedValue("test-only-chromium");
	spyOn(shared, "ensureSharedBrowser").mockResolvedValue({
		wsEndpoint: "ws://127.0.0.1/managed-lease-fixture",
		daemonName: "omp.browser.headed",
		projectDir: "/test-only-browser-lease",
		runtimeDir: "/test-only-browser-lease",
		lease: { release: async () => {} } as unknown as UnitLease,
	});
	spyOn(orphanRegistry, "reapOrphanSharedTargets").mockResolvedValue(0);
	spyOn(orphanRegistry, "recordSharedTarget").mockResolvedValue(undefined);
	spyOn(orphanRegistry, "retainSharedTarget").mockResolvedValue(undefined);
	spyOn(orphanRegistry, "forgetSharedTarget").mockResolvedValue(undefined);
	const connect = spyOn(launch, "connectPuppeteer").mockImplementation(async () => {
		const handle = connection();
		connections.push(handle);
		return handle.browser;
	});
	spyOn(globalThis, "Worker").mockImplementation(function () {
		const index = workers.length;
		const worker = new ManagedWorker(`managed-page-${index + 1}`, pages);
		workers.push(worker);
		void worker.entered.promise.then(() => starts[index]?.resolve(worker));
		return worker;
	} as never);
	return {
		pages,
		closed,
		activated,
		connections,
		workers,
		acquisitions,
		connect,
		connection,
		targetClose,
		targetCloseStarted,
		nextWorker() {
			const started = Promise.withResolvers<ManagedWorker>();
			starts.push(started);
			return started.promise;
		},
	};
}

async function flushAcquisitionCleanup(): Promise<void> {
	for (let i = 0; i < 40; i++) await Promise.resolve();
}

afterEach(async () => {
	vi.useRealTimers();
	try {
		for (const cleanup of fixtureCleanup.splice(0)) await cleanup();
		await drainAllTabs();
	} finally {
		vi.restoreAllMocks();
	}
});

describe("browser open — requested timeout bounds the whole acquisition (#6365)", () => {
	it("rejects with a timeout ToolError when browser acquisition stays pending past the deadline", async () => {
		const managed = managedChromium();
		const connectGate = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const connection = managed.connection();
		managed.connect.mockImplementation(async () => {
			entered.resolve();
			await connectGate.promise;
			return connection.browser;
		});
		vi.useFakeTimers();
		const open = rejectionOf(createBrowserHost()({ action: "open", name: "late", timeout: 1 }));
		await entered.promise;
		await flushAcquisitionCleanup();
		vi.advanceTimersByTime(1000);
		const error = await open;
		expect(error).toBeInstanceOf(ToolError);
		expect(error).not.toBeInstanceOf(ToolAbortError);
		if (!(error instanceof Error)) throw new Error("Expected an error");
		expect(error.message).toContain("timed out after 1000ms while launching or connecting to the browser");
		connectGate.resolve();
		await flushAcquisitionCleanup();
		expect(connection.disconnect).toHaveBeenCalledTimes(1);
		expect(connection.close).not.toHaveBeenCalled();
		expect(registry.getBrowsersMapForTest().size).toBe(0);
		expect(managed.workers).toHaveLength(0);
	});

	it("names the tab step and retains its cleanup lease until timed-out initialization unwinds", async () => {
		const managed = managedChromium(true);
		const started = managed.nextWorker();
		vi.useFakeTimers();
		const open = rejectionOf(createBrowserHost()({ action: "open", name: "slow-tab", timeout: 1 }));
		const worker = await started;
		const browser = [...registry.getBrowsersMapForTest().values()][0]!;
		expect(browser.refCount).toBe(2);
		await flushAcquisitionCleanup();
		vi.advanceTimersByTime(1000);
		const error = await open;
		expect(error).toBeInstanceOf(ToolError);
		if (!(error instanceof Error)) throw new Error("Expected an error");
		expect(error.message).toContain('timed out after 1000ms while opening tab "slow-tab"');
		worker.ready.resolve();
		await managed.targetCloseStarted.promise;
		// The cleanup keeps the browser leased while the created page closes.
		expect(browser.refCount).toBeGreaterThanOrEqual(1);
		expect(managed.connections[0]!.disconnect).not.toHaveBeenCalled();
		managed.targetClose.resolve();
		await Promise.allSettled(managed.acquisitions);
		await flushAcquisitionCleanup();
		expect(worker.terminate).toHaveBeenCalledTimes(1);
		expect(managed.closed).toEqual([worker.targetId]);
		expect(managed.pages.size).toBe(0);
		expect(browser.refCount).toBe(0);
		expect(registry.getBrowsersMapForTest().size).toBe(0);
		expect(getTabsMapForTest().has("slow-tab")).toBe(false);
		expect(managed.connections[0]!.disconnect).toHaveBeenCalledTimes(1);
	});
});

describe("browser open — caller cancellation rolls back the fresh browser (#6365)", () => {
	it("aborting before tab publication rejects with ToolAbortError and cleans only its created page", async () => {
		const managed = managedChromium(true);
		const started = managed.nextWorker();
		const controller = new AbortController();
		const open = rejectionOf(createBrowserHost()({ action: "open", name: "fresh", timeout: 30 }, controller.signal));
		const worker = await started;
		const browser = [...registry.getBrowsersMapForTest().values()][0]!;
		expect(browser.refCount).toBe(2);
		controller.abort();
		expect(await open).toBeInstanceOf(ToolAbortError);
		expect(getTabsMapForTest().has("fresh")).toBe(false);
		worker.ready.resolve();
		await managed.targetCloseStarted.promise;
		// The cleanup keeps the browser leased while the created page closes.
		expect(browser.refCount).toBeGreaterThanOrEqual(1);
		expect(managed.connections[0]!.disconnect).not.toHaveBeenCalled();
		managed.targetClose.resolve();
		await Promise.allSettled(managed.acquisitions);
		await flushAcquisitionCleanup();
		expect(worker.terminate).toHaveBeenCalledTimes(1);
		expect(managed.closed).toEqual([worker.targetId]);
		expect(managed.pages.size).toBe(0);
		expect(browser.refCount).toBe(0);
		expect(registry.getBrowsersMapForTest().size).toBe(0);
		expect(managed.connections[0]!.disconnect).toHaveBeenCalledTimes(1);
		expect(managed.connections[0]!.close).not.toHaveBeenCalled();
	});
});

describe("browser open — an abandoned browser acquisition does not hold up the next one", () => {
	it("starts a fresh connection without letting a late timed-out connection dispose its replacement", async () => {
		const managed = managedChromium();
		const abandoned = managed.connection();
		const replacement = managed.connection();
		const stalledConnect = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		managed.connect
			.mockImplementationOnce(async () => {
				entered.resolve();
				await stalledConnect.promise;
				return abandoned.browser;
			})
			.mockResolvedValue(replacement.browser);
		const invokeBrowser = createBrowserHost();
		vi.useFakeTimers();
		const first = rejectionOf(invokeBrowser({ action: "open", name: "retry", timeout: 1 }));
		await entered.promise;
		await flushAcquisitionCleanup();
		vi.advanceTimersByTime(1000);
		expect(await first).toBeInstanceOf(ToolError);
		vi.useRealTimers();
		const started = managed.nextWorker();
		const second = invokeBrowser({
			action: "open",
			name: "retry",
			timeout: 2,
			headed: false,
			globalState: false,
			persist: false,
		});
		const worker = await started;
		worker.ready.resolve();
		await second;
		expect(managed.connect).toHaveBeenCalledTimes(2);
		stalledConnect.resolve();
		await flushAcquisitionCleanup();
		expect(abandoned.disconnect).toHaveBeenCalledTimes(1);
		expect(replacement.disconnect).not.toHaveBeenCalled();
		expect(registry.getBrowsersMapForTest().size).toBe(1);
		const tab = getTabsMapForTest().get("retry")!;
		expect(tab.browser.refCount).toBe(1);
		expect(tab.persist).toBe(true);
		expect(tab.browser.kind).toMatchObject({ kind: "headless", headless: false, globalState: true });
		expect(managed.pages).toEqual(new Set([worker.targetId]));
		expect(managed.activated).toEqual([worker.targetId]);
		await invokeBrowser({ action: "close", name: "retry" });
		expect(managed.pages.size).toBe(0);
		expect(registry.getBrowsersMapForTest().size).toBe(0);
		expect(getTabsMapForTest().has("retry")).toBe(false);
		expect(replacement.disconnect).toHaveBeenCalledTimes(1);
		expect(replacement.close).not.toHaveBeenCalled();
	});

	it("keeps the replacement acquisition shared when the abandoned one settles while it is still connecting", async () => {
		const kind = { kind: "cmux" as const, socketPath: `/tmp/omp-open-lease-${process.pid}-late.sock` };
		const abandonedConnect = { entered: Promise.withResolvers<void>(), gate: Promise.withResolvers<void>() };
		const replacementConnect = { entered: Promise.withResolvers<void>(), gate: Promise.withResolvers<void>() };
		const gatedConnects = [abandonedConnect, replacementConnect];
		let connects = 0;
		spyOn(CmuxSocketClient.prototype, "connect").mockImplementation(async () => {
			const gated = gatedConnects[connects++];
			gated?.entered.resolve();
			await gated?.gate.promise;
		});
		const closeSpy = spyOn(CmuxSocketClient.prototype, "close").mockImplementation(() => undefined);

		const owner = new AbortController();
		const abandoned = rejectionOf(registry.acquireBrowser(kind, { cwd: "/tmp", signal: owner.signal }));
		await abandonedConnect.entered.promise;
		owner.abort();
		const replacement = registry.acquireBrowser(kind, { cwd: "/tmp" });
		await replacementConnect.entered.promise;
		abandonedConnect.gate.resolve();
		expect(await abandoned).toBeInstanceOf(ToolAbortError);

		// A third acquisition arriving now must join the replacement, not launch its own.
		const joined = registry.acquireBrowser(kind, { cwd: "/tmp" });
		for (let i = 0; i < 20; i++) await Promise.resolve();
		replacementConnect.gate.resolve();
		const [first, second] = await Promise.all([replacement, joined]);
		const disposedBeforeRelease = closeSpy.mock.calls.length;
		for (const handle of new Set([first, second])) await registry.releaseBrowser(handle, { kill: false });
		expect(second).toBe(first);
		expect(connects).toBe(2);
		expect(disposedBeforeRelease).toBe(1);
	});

	it("waits until a spawned app's abandoned acquisition has killed the app before looking for one to reuse", async () => {
		// A long-lived stand-in app that exists on every platform: this Bun binary sleeping.
		const kind = { kind: "spawned" as const, path: process.execPath, args: ["-e", "await Bun.sleep(30_000)"] };
		const cwd = os.tmpdir();
		const events: string[] = [];
		let lookups = 0;
		spyOn(attach, "findReusableCdp").mockImplementation(async () => {
			events.push("lookup");
			return lookups++ === 0 ? null : { cdpUrl: "http://127.0.0.1:1", pid: 4242 };
		});
		spyOn(attach, "findFreeCdpPort").mockResolvedValue(1);
		spyOn(attach, "waitForCdp").mockResolvedValue(undefined);
		const stalledConnect = Promise.withResolvers<Browser>();
		const firstConnect = Promise.withResolvers<void>();
		spyOn(launch, "connectPuppeteer").mockImplementation(() => {
			events.push("connect");
			firstConnect.resolve();
			return stalledConnect.promise;
		});
		const killGate = Promise.withResolvers<void>();
		spyOn(attach, "gracefulKillTreeOnce").mockImplementation(async pid => {
			events.push("kill-start");
			await killGate.promise;
			process.kill(pid, "SIGKILL");
			events.push("kill-end");
		});
		const browser = {
			connected: true,
			disconnect: () => undefined,
			wsEndpoint: () => "ws://127.0.0.1/devtools/browser/test",
		} as unknown as Browser;

		const owner = new AbortController();
		const first = rejectionOf(registry.acquireBrowser(kind, { cwd, signal: owner.signal }));
		await firstConnect.promise;
		owner.abort();
		const second = registry.acquireBrowser(kind, { cwd });
		stalledConnect.resolve(browser);
		for (let i = 0; i < 20; i++) await Promise.resolve();
		killGate.resolve();

		expect(await first).toBeInstanceOf(ToolAbortError);
		const handle = await second;
		await registry.releaseBrowser(handle, { kill: false });
		expect(events).toEqual(["lookup", "connect", "kill-start", "kill-end", "lookup", "connect"]);
	});
});

describe("spawned-app acquisition reaps its owned process (#9537)", () => {
	it("kills the OMP-spawned process when no page target can be published", async () => {
		const disconnect = vi.fn();
		const kind = { kind: "spawned" as const, path: "/tmp/chrome-headless-shell" };
		const browser = {
			key: registry.browserKey(kind),
			kind,
			refCount: 0,
			wsEndpoint: "ws://127.0.0.1/devtools/browser/test",
			browser: {
				connected: true,
				disconnect,
				wsEndpoint: () => "ws://127.0.0.1/devtools/browser/test",
				targets: () => [],
				pages: async () => [],
				waitForTarget: async () => {
					throw new ToolError("No page targets available on the attached browser");
				},
			},
			pid: 4242,
			subprocess: { pid: 4242, exitCode: null },
			stealth: { browserSession: null, override: null },
		} as unknown as registry.BrowserHandle;
		spyOn(registry, "acquireBrowser").mockResolvedValue(browser);
		const kill = spyOn(attach, "gracefulKillTreeOnce").mockResolvedValue(undefined);
		await expect(acquireExternalTab("failed-spawned-open", kind, { timeoutMs: 1_000 })).rejects.toBeInstanceOf(
			ToolError,
		);
		expect(disconnect).toHaveBeenCalledTimes(1);
		expect(kill).toHaveBeenCalledTimes(1);
		expect(kill.mock.calls[0]?.[0]).toBe(4242);
		expect(browser.refCount).toBe(0);
		expect(registry.getBrowsersMapForTest().size).toBe(0);
		expect(getTabsMapForTest().has("failed-spawned-open")).toBe(false);
	});
});

describe("browser open — failed managed initialization releases its browser lease", () => {
	it("disconnects after a reported init failure without closing shared Chromium", async () => {
		const managed = managedChromium();
		const started = managed.nextWorker();
		const opening = rejectionOf(createBrowserHost()({ action: "open", name: "failed-open", timeout: 5 }));
		const worker = await started;
		worker.dispatchEvent(
			new MessageEvent("message", {
				data: {
					type: "init-failed",
					error: { name: "ToolError", message: "Page initialization failed", isToolError: true, isAbort: false },
				},
			}),
		);
		expect(await opening).toBeInstanceOf(ToolError);
		await flushAcquisitionCleanup();
		expect(worker.terminate).toHaveBeenCalledTimes(1);
		expect(managed.workers).toHaveLength(1);
		expect(managed.closed).toEqual([worker.targetId]);
		expect(managed.pages.size).toBe(0);
		expect(managed.connections[0]!.disconnect).toHaveBeenCalledTimes(1);
		expect(managed.connections[0]!.close).not.toHaveBeenCalled();
		expect(registry.getBrowsersMapForTest().size).toBe(0);
		expect(getTabsMapForTest().has("failed-open")).toBe(false);
	});
});

describe("browser open — concurrent different-name acquisitions each own a lease (#6365)", () => {
	it("aborting one open releases only its lease; the survivor keeps the browser and one tab", async () => {
		const managed = managedChromium();
		const invokeBrowser = createBrowserHost();
		const startedA = managed.nextWorker();
		const controllerA = new AbortController();
		const openA = rejectionOf(invokeBrowser({ action: "open", name: "tab-a", timeout: 30 }, controllerA.signal));
		const workerA = await startedA;
		const browser = [...registry.getBrowsersMapForTest().values()][0]!;
		expect(browser.refCount).toBe(2);
		const startedB = managed.nextWorker();
		const openB = invokeBrowser({ action: "open", name: "tab-b", timeout: 30 });
		const workerB = await startedB;
		expect(browser.refCount).toBe(4);
		controllerA.abort();
		expect(await openA).toBeInstanceOf(ToolAbortError);
		workerA.ready.resolve();
		await Promise.allSettled([managed.acquisitions[0]!]);
		await flushAcquisitionCleanup();
		expect(browser.refCount).toBe(2);
		expect(managed.connections[0]!.disconnect).not.toHaveBeenCalled();
		workerB.ready.resolve();
		await openB;
		await Promise.allSettled(managed.acquisitions);
		await flushAcquisitionCleanup();
		expect(registry.getBrowsersMapForTest().size).toBe(1);
		expect(browser.refCount).toBe(1);
		expect(managed.connect).toHaveBeenCalledTimes(1);
		expect(managed.connections[0]!.disconnect).not.toHaveBeenCalled();
		expect(managed.connections[0]!.close).not.toHaveBeenCalled();
		expect(getTabsMapForTest().get("tab-b")?.browser).toBe(browser);
		expect(getTabsMapForTest().get("tab-b")?.persist).toBe(true);
		expect(getTabsMapForTest().has("tab-a")).toBe(false);
		expect(getTabsMapForTest().size).toBe(1);
		expect(managed.closed).toEqual([workerA.targetId]);
		expect(managed.pages).toEqual(new Set([workerB.targetId]));
		expect(managed.activated).toEqual([workerB.targetId]);
	});
});

describe("browser open — relay failures never launch a substitute profile", () => {
	it.each([undefined, false, true])(
		"rejects competing modes before acquisition with globalState=%s",
		async globalState => {
			const notice = spyOn(probe, "waitForRelayExtension").mockRejectedValue(new Error("unexpected relay probe"));
			const acquire = spyOn(registry, "acquireBrowser").mockRejectedValue(new Error("unexpected acquisition"));
			const executable = spyOn(launch, "ensureChromiumExecutable").mockRejectedValue(new Error("unexpected launch"));
			const failure = await rejectionOf(
				createBrowserHost()({
					action: "open",
					name: "rejected-relay",
					app: { relay: true, path: "chrome.exe" },
					headed: false,
					...(globalState === undefined ? {} : { globalState }),
					persist: false,
				}),
			);
			expect(failure).toBeInstanceOf(ToolError);
			expect(failure).toMatchObject({
				message: expect.stringContaining("app.path, app.cdp_url, app.tern:true, and app.args are incompatible"),
			});
			expect(notice).not.toHaveBeenCalled();
			expect(acquire).not.toHaveBeenCalled();
			expect(executable).not.toHaveBeenCalled();
			expect(getTabsMapForTest().has("rejected-relay")).toBe(false);
		},
	);

	it("does not acquire any browser when explicit relay is disabled by the environment", async () => {
		const previousRelay = process.env.PI_BROWSER_RELAY;
		process.env.PI_BROWSER_RELAY = "0";
		const acquire = spyOn(registry, "acquireBrowser").mockRejectedValue(new Error("unexpected acquisition"));
		const executable = spyOn(launch, "ensureChromiumExecutable").mockRejectedValue(new Error("unexpected launch"));
		try {
			await expect(
				createBrowserHost()({ action: "open", name: "disabled-relay", app: { relay: true } }),
			).rejects.toThrow(/app.relay:true is disabled by PI_BROWSER_RELAY/);
			expect(acquire).not.toHaveBeenCalled();
			expect(executable).not.toHaveBeenCalled();
			expect(getTabsMapForTest().has("disabled-relay")).toBe(false);
		} finally {
			if (previousRelay === undefined) delete process.env.PI_BROWSER_RELAY;
			else process.env.PI_BROWSER_RELAY = previousRelay;
		}
	});

	it("surfaces an unavailable relay without a Chromium or private-window fallback", async () => {
		const previousRelay = process.env.PI_BROWSER_RELAY;
		delete process.env.PI_BROWSER_RELAY;
		const notice = spyOn(probe, "waitForRelayExtension").mockResolvedValue("unreachable");
		const executable = spyOn(launch, "ensureChromiumExecutable").mockRejectedValue(new Error("unexpected launch"));
		const sharedLaunch = spyOn(shared, "ensureSharedBrowser").mockRejectedValue(new Error("unexpected broker"));
		const privateLaunch = spyOn(launch, "launchHeadlessBrowser").mockRejectedValue(
			new Error("unexpected private browser"),
		);
		const connect = spyOn(launch, "connectPuppeteer").mockRejectedValue(new Error("unexpected connection"));
		try {
			await expect(
				createBrowserHost()({ action: "open", name: "broken-relay", app: { relay: true } }),
			).rejects.toThrow(/Nothing serves the omp browser relay/);
			expect(notice).toHaveBeenCalledTimes(1);
			expect(executable).not.toHaveBeenCalled();
			expect(sharedLaunch).not.toHaveBeenCalled();
			expect(privateLaunch).not.toHaveBeenCalled();
			expect(connect).not.toHaveBeenCalled();
			expect(registry.getBrowsersMapForTest().size).toBe(0);
			expect(getTabsMapForTest().has("broken-relay")).toBe(false);
		} finally {
			if (previousRelay === undefined) delete process.env.PI_BROWSER_RELAY;
			else process.env.PI_BROWSER_RELAY = previousRelay;
		}
	});
});
