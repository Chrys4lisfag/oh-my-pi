import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import {
	collectOrphanTargets,
	recordSharedTarget,
	resetOrphanRegistryForTest,
	retainSharedTarget,
	type SharedTargetScope,
} from "@oh-my-pi/pi-coding-agent/tools/browser/orphan-registry";
import {
	type BrowserHandle,
	getBrowsersMapForTest,
	type PuppeteerBrowserHandle,
} from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import type { WorkerInbound, WorkerOutbound } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-protocol";
import {
	acquireTab,
	getTab,
	releaseTab,
	releaseTabsForOwner,
	retainManagedTab,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import type { Browser } from "puppeteer-core";

class LifecycleWorker extends EventTarget {
	readonly sent: WorkerInbound[] = [];
	terminated = 0;
	disconnectGate?: Promise<void>;

	constructor(
		readonly targetId: string,
		readonly targets: Set<string>,
	) {
		super();
	}

	postMessage(message: WorkerInbound): void {
		this.sent.push(message);
		queueMicrotask(() => {
			if (message.type === "init") {
				this.targets.add(this.targetId);
				this.emit({ type: "setup" });
				this.emit({ type: "page-created", targetId: this.targetId });
				this.emit({
					type: "ready",
					info: { targetId: this.targetId, url: "about:blank", viewport: { width: 1280, height: 720 } },
				});
			} else if (message.type === "close") {
				if (!message.keepPage) this.targets.delete(this.targetId);
				const closed = (): void => {
					this.emit({ type: "closed" });
					this.dispatchEvent(new CloseEvent("close", { code: 0 }));
				};
				if (this.disconnectGate) void this.disconnectGate.then(closed);
				else closed();
			}
		});
	}

	terminate(): void {
		this.terminated++;
	}

	emit(message: WorkerOutbound): void {
		this.dispatchEvent(new MessageEvent("message", { data: message }));
	}
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	resetOrphanRegistryForTest();
});

async function fixture(globalState = true) {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-persistent-tabs-"));
	const scope: SharedTargetScope = { projectDir: root, daemonName: "omp.browser.headed", runtimeDir: root };
	const targets = new Set<string>();
	const closedTargets: string[] = [];
	const workers: LifecycleWorker[] = [];
	const names: string[] = [];
	let connected = true;
	let disconnects = 0;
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
					const targetId = params?.targetId;
					if (!targetId) throw new Error("Missing close target");
					closedTargets.push(targetId);
					const removed = targets.delete(targetId);
					if (removed && discover) {
						for (const handler of destroyedHandlers) handler({ targetId });
					}
					return { success: removed };
				}
				if (method === "Target.getTargets") {
					return { targetInfos: [...targets].map(targetId => ({ targetId })) };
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
		disconnect() {
			connected = false;
			disconnects++;
		},
		wsEndpoint: () => "ws://127.0.0.1/persistent-lifecycle-test",
		_connection: channel(true),
		target: () => ({
			createCDPSession: async () => channel(false),
		}),
	} as unknown as Browser;
	const handle: PuppeteerBrowserHandle = {
		key: `persistent-lifecycle-${crypto.randomUUID()}`,
		kind: { kind: "headless", headless: false, globalState },
		browser,
		wsEndpoint: "ws://127.0.0.1/persistent-lifecycle-test",
		refCount: 0,
		sharedDaemon: { name: scope.daemonName, projectDir: root, runtimeDir: root },
		stealth: { browserSession: null, override: null },
	};
	const browserRegistry = getBrowsersMapForTest() as Map<string, BrowserHandle>;
	browserRegistry.set(handle.key, handle);
	const workerSpy = spyOn(globalThis, "Worker").mockImplementation(function () {
		const worker = new LifecycleWorker(`target-${workers.length + 1}`, targets);
		workers.push(worker);
		return worker;
	} as never);
	cleanups.push(async () => {
		for (const name of names) await releaseTab(name).catch(() => undefined);
		workerSpy.mockRestore();
		browserRegistry.delete(handle.key);
		for (const worker of workers) await retainSharedTarget(scope, worker.targetId);
		await removeWithRetries(root);
	});
	return {
		handle,
		scope,
		targets,
		closedTargets,
		workers,
		disconnects: () => disconnects,
		ownerFile: path.join(root, `${scope.daemonName}.targets`, `${process.pid}.json`),
		async open(persist: boolean, ownerSessionId = "owner") {
			const name = `persistent-${crypto.randomUUID()}`;
			names.push(name);
			const { tab } = await acquireTab(name, handle, { timeoutMs: 1_000, ownerSessionId, persist });
			if (tab.backend !== "worker") throw new Error("Expected a worker tab");
			return tab;
		},
	};
}

describe("persistent global browser tabs", () => {
	it("detaches on owner teardown without closing or recovering the retained target", async () => {
		const f = await fixture();
		const tab = await f.open(true);
		expect(await Bun.file(f.ownerFile).exists()).toBe(false);

		expect(await releaseTabsForOwner("owner", { kill: true })).toBe(1);
		expect(f.targets.has(tab.targetId)).toBe(true);
		expect(f.closedTargets).toEqual([]);
		expect(f.workers[0]?.sent.map(message => message.type)).toEqual(["init", "close"]);
		expect(f.workers[0]?.sent.at(-1)).toEqual({ type: "close", keepPage: true });
		expect(f.workers[0]?.terminated).toBe(1);
		expect(f.workers).toHaveLength(1);
		expect(getTab(tab.name)).toBeUndefined();
		expect(tab.state).toBe("dead");
		expect(f.handle.refCount).toBe(0);
		expect(f.disconnects()).toBe(1);
		expect(getBrowsersMapForTest().has(f.handle.key)).toBe(false);
		expect(tab.workerRecovery).toBeUndefined();
	});

	it("closes transient tabs without closing a sibling persistent page", async () => {
		const f = await fixture();
		const retained = await f.open(true);
		const transient = await f.open(false);

		expect(await releaseTabsForOwner("owner")).toBe(2);
		expect([...f.targets]).toEqual([retained.targetId]);
		expect(f.closedTargets).toEqual([transient.targetId]);
		expect(f.workers.every(worker => worker.terminated === 1)).toBe(true);
		expect(f.handle.refCount).toBe(0);
		expect(f.disconnects()).toBe(1);
	});

	it.each([
		{ globalState: true, persist: false },
		{ globalState: false, persist: true },
	])("still closes owner targets with $globalState global state and $persist persistence", async options => {
		const f = await fixture(options.globalState);
		const tab = await f.open(options.persist);
		await recordSharedTarget(f.scope, tab.targetId);

		expect(await releaseTabsForOwner("owner")).toBe(1);
		expect(f.targets.has(tab.targetId)).toBe(false);
		expect(f.closedTargets).toEqual([tab.targetId]);
		expect(f.workers[0]?.sent.map(message => message.type)).toEqual(["init", "close"]);
		expect(f.handle.refCount).toBe(0);
	});

	it("explicit close still closes a retained global page", async () => {
		const f = await fixture();
		const tab = await f.open(true);

		expect(await releaseTab(tab.name)).toBe(true);
		expect(f.targets.has(tab.targetId)).toBe(false);
		expect(f.closedTargets).toEqual([tab.targetId]);
		expect(f.workers[0]?.sent.map(message => message.type)).toEqual(["init", "close"]);
	});

	it("explicit close-all closes retained pages owned by the calling agent", async () => {
		const f = await fixture();
		const ownerId = `persistent-close-all:${crypto.randomUUID()}`;
		const session: ToolSession = {
			cwd: process.cwd(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getEvalKernelOwnerId: () => ownerId,
			settings: Settings.isolated({ "browser.enabled": true }),
		};
		const tab = await f.open(true, session.getEvalKernelOwnerId!()!);
		const result = await createBrowserPrelude(session).invoke(
			{ action: "close", all: true },
			{ session, toolCallId: "persistent-close-all" },
		);
		expect(result.content).toEqual([{ type: "text", text: "Released 1 managed tab" }]);
		expect(f.targets.has(tab.targetId)).toBe(false);
		expect(f.closedTargets).toEqual([tab.targetId]);
		expect(f.workers[0]?.sent.at(-1)).toEqual({ type: "close", keepPage: false });
		expect(getTab(tab.name)).toBeUndefined();
	});

	it("explicit close racing owner detach closes the target and releases both holds", async () => {
		const f = await fixture();
		const tab = await f.open(true);
		const gate = Promise.withResolvers<void>();
		f.workers[0]!.disconnectGate = gate.promise;
		const detached = releaseTabsForOwner("owner");
		const closed = releaseTab(tab.name);
		gate.resolve();

		expect(await detached).toBe(1);
		expect(await closed).toBe(true);
		expect(f.targets.has(tab.targetId)).toBe(false);
		expect(f.closedTargets).toEqual([tab.targetId]);
		expect(f.handle.refCount).toBe(0);
		expect(f.disconnects()).toBe(1);
	});

	it("durably excludes promoted pages before owner disposal or process exit", async () => {
		const f = await fixture();
		const retained = await f.open(false);
		const transient = await f.open(false);
		await recordSharedTarget(f.scope, transient.targetId);
		expect((await Bun.file(f.ownerFile).json()).targets.sort()).toEqual(
			[retained.targetId, transient.targetId].sort(),
		);

		await retainManagedTab(retained);
		expect(retained.persist).toBe(true);
		const record = await Bun.file(f.ownerFile).json();
		expect(record.targets).toEqual([transient.targetId]);
		await Bun.write(f.ownerFile, JSON.stringify({ ...record, pid: process.pid + 1, updatedAt: 0 }));
		const scan = await collectOrphanTargets(f.scope, { isAlive: () => false, graceMs: 0 });
		expect(scan.owners.flatMap(owner => owner.targetIds)).toEqual([transient.targetId]);
	});

	it("does not publish a replacement worker when owner detach wins an exit recovery", async () => {
		const f = await fixture();
		const tab = await f.open(true);
		if (tab.backend !== "worker") throw new Error("Expected a worker tab");
		f.workers[0]!.dispatchEvent(new CloseEvent("close", { code: 1 }));
		const recovery = tab.workerRecovery;
		expect(recovery).toBeDefined();
		expect(await releaseTabsForOwner("owner")).toBe(1);
		expect(await recovery).toBe(false);
		expect(f.workers).toHaveLength(1);
		expect(f.targets.has(tab.targetId)).toBe(true);
		expect(getTab(tab.name)).toBeUndefined();
		expect(f.handle.refCount).toBe(0);
	});

	it("updates durable ownership when the owner changes persistence on reuse", async () => {
		const f = await fixture();
		const tab = await f.open(false);
		await recordSharedTarget(f.scope, tab.targetId);
		const reused = await acquireTab(tab.name, f.handle, { timeoutMs: 1_000, ownerSessionId: "owner", persist: true });
		expect(reused.tab).toBe(tab);
		expect(await Bun.file(f.ownerFile).exists()).toBe(false);

		await acquireTab(tab.name, f.handle, { timeoutMs: 1_000, ownerSessionId: "owner", persist: false });
		expect((await Bun.file(f.ownerFile).json()).targets).toEqual([tab.targetId]);
	});
});
