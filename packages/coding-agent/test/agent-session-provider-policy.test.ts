import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveRequestedRpcModel } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { ProviderForbiddenError, SessionProviderPolicy } from "@oh-my-pi/pi-coding-agent/session/provider-policy";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

describe("AgentSession provider policy transitions", () => {
	let dir: TempDir;
	let auth: AuthStorage;
	let registry: ModelRegistry;
	let model: Model;
	const sessions: AgentSession[] = [];
	const managers: SessionManager[] = [];

	beforeEach(() => {
		dir = TempDir.createSync("omp-provider-transitions-");
		auth = createInMemoryAuthStorage();
		auth.keys.setRuntime("anthropic", "test-key");
		auth.keys.setRuntime("openai", "other-key");
		registry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"));
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected bundled model");
		model = bundled;
	});

	afterEach(async () => {
		for (const session of sessions.splice(0).reverse()) await session.dispose();
		for (const manager of managers.splice(0).reverse()) await manager.close();
		vi.restoreAllMocks();
		auth.close();
		dir.removeSync();
	});

	function manager(): SessionManager {
		const result = SessionManager.create(dir.path(), path.join(dir.path(), "sessions"));
		managers.push(result);
		return result;
	}

	async function persist(sessionManager: SessionManager): Promise<string> {
		await sessionManager.ensureOnDisk();
		await sessionManager.flush();
		const file = sessionManager.getSessionFile();
		if (!file) throw new Error("Expected persisted session");
		return file;
	}

	async function reopen(file: string): Promise<SessionManager> {
		const result = await SessionManager.open(file);
		managers.push(result);
		return result;
	}

	function session(
		sessionManager: SessionManager,
		source = registry,
		inherited: readonly string[] = [],
	): AgentSession {
		const result = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [] } }),
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry: source,
			providerPolicy: new SessionProviderPolicy(sessionManager, source, inherited),
			memoryEnabled: false,
		});
		sessions.push(result);
		return result;
	}

	for (const transition of ["switch", "new"] as const) {
		it(`does not leak a cold-restored child's inherited branch policy into ${transition}`, async () => {
			const parent = new SessionProviderPolicy(SessionManager.inMemory(dir.path()), registry);
			parent.setForbiddenProviders([model.provider]);
			const childManager = manager();
			new SessionProviderPolicy(childManager, parent.registry(registry));
			const childFile = await persist(childManager);
			const restored = session(await reopen(childFile));
			expect(restored.getForbiddenProviders()).toEqual([model.provider]);
			await restored.setForbiddenProviders([]);
			expect(restored.getForbiddenProviders()).toEqual([model.provider]);

			if (transition === "switch") {
				const target = manager();
				target.appendModelChange(`${model.provider}/${model.id}`);
				expect(await restored.switchSession(await persist(target))).toBe(true);
			} else {
				expect(await restored.newSession()).toBe(true);
			}
			expect(restored.getForbiddenProviders()).toEqual([]);
			expect(restored.modelRegistry.find(model.provider, model.id)).toBeDefined();
			const cold = new SessionProviderPolicy(await reopen(await persist(restored.sessionManager)), registry);
			expect(cold.getForbiddenProviders()).toEqual([]);
		});
	}

	for (const transition of ["branch", "fork", "tree"] as const) {
		it(`persists runtime inheritance after a ${transition} cuts away its original policy entry`, async () => {
			const childManager = manager();
			const entryId = childManager.appendMessage({ role: "user", content: "cut here", timestamp: 1 });
			const child = session(childManager, registry, [model.provider]);
			await child.setForbiddenProviders(["openai"]);
			await persist(childManager);

			if (transition === "branch") expect((await child.branch(entryId)).cancelled).toBe(false);
			else if (transition === "fork") expect(await child.fork(entryId)).toBe(true);
			else expect((await child.navigateTree(entryId, { summarize: false })).cancelled).toBe(false);

			expect(child.getForbiddenProviders()).toEqual([model.provider]);
			const cold = session(await reopen(await persist(childManager)));
			expect(cold.getForbiddenProviders()).toEqual([model.provider]);
			await cold.setForbiddenProviders([]);
			expect(cold.getForbiddenProviders()).toEqual([model.provider]);
		});
	}

	it("persists live parent restrictions introduced after the runtime inheritance snapshot", async () => {
		const parent = new SessionProviderPolicy(SessionManager.inMemory(dir.path()), registry);
		const childManager = manager();
		const entryId = childManager.appendMessage({ role: "user", content: "cut here", timestamp: 1 });
		const child = session(childManager, parent.registry(registry));
		parent.setForbiddenProviders([model.provider]);
		await persist(childManager);
		expect(await child.fork(entryId)).toBe(true);
		const cold = session(await reopen(await persist(childManager)));
		expect(cold.getForbiddenProviders()).toEqual([model.provider]);
	});

	it("resolves RPC explicit metadata independently of the departing policy and authenticates the destination", async () => {
		const source = session(manager());
		await source.setForbiddenProviders([model.provider]);
		const target = manager();
		const targetFile = await persist(target);
		const keyLookup = vi.spyOn(registry, "getApiKey");
		const discovery = vi.spyOn(registry, "awaitBackgroundRefresh");
		const authChecks: Array<{ file: string | undefined; forbidden: readonly string[] }> = [];
		vi.spyOn(registry, "hasConfiguredAuth").mockImplementation(() => {
			authChecks.push({ file: source.sessionFile, forbidden: source.getForbiddenProviders() });
			return true;
		});

		const requested = await resolveRequestedRpcModel(source, { provider: model.provider, modelId: model.id });
		expect(requested).toBeDefined();
		expect(authChecks).toEqual([]);
		expect(discovery).not.toHaveBeenCalled();
		expect(await source.switchSession(targetFile, { model: requested })).toBe(true);
		expect(source.getForbiddenProviders()).toEqual([]);
		expect(source.model?.id).toBe(model.id);
		expect(authChecks.length).toBeGreaterThan(0);
		expect(authChecks.every(check => check.file === targetFile && check.forbidden.length === 0)).toBe(true);
		expect(keyLookup).not.toHaveBeenCalled();
	});

	it("rejects an explicit destination-forbidden model before authentication and restores the departing policy", async () => {
		const source = session(manager());
		await source.setForbiddenProviders(["openai"]);
		const sourceFile = source.sessionFile;
		const target = manager();
		new SessionProviderPolicy(target, registry).setForbiddenProviders([model.provider]);
		const targetFile = await persist(target);
		const authenticate = vi.spyOn(registry, "hasConfiguredAuth");

		await expect(source.switchSession(targetFile, { model })).rejects.toBeInstanceOf(ProviderForbiddenError);
		expect(authenticate).not.toHaveBeenCalled();
		expect(source.sessionFile).toBe(sourceFile);
		expect(source.getForbiddenProviders()).toEqual(["openai"]);
		expect(source.model).toBe(model);
	});

	it("rejects an explicit destination model without configured auth and rolls back", async () => {
		const source = session(manager());
		await source.setForbiddenProviders([model.provider]);
		const sourceFile = source.sessionFile;
		const targetFile = await persist(manager());
		const checkedFiles: Array<string | undefined> = [];
		vi.spyOn(registry, "hasConfiguredAuth").mockImplementation(() => {
			checkedFiles.push(source.sessionFile);
			return false;
		});
		const keyLookup = vi.spyOn(registry, "getApiKey");

		await expect(source.switchSession(targetFile, { model })).rejects.toThrow(
			`No API key for ${model.provider}/${model.id}`,
		);
		expect(checkedFiles).toEqual([targetFile]);
		expect(source.sessionFile).toBe(sourceFile);
		expect(source.getForbiddenProviders()).toEqual([model.provider]);
		expect(source.model).toBe(model);
		expect(keyLookup).not.toHaveBeenCalled();
	});
});
