import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type StreamFn } from "@oh-my-pi/pi-agent-core";
import { type Model } from "@oh-my-pi/pi-ai";
import { resolveApiKeyOnce } from "@oh-my-pi/pi-ai/auth-retry";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { SessionAccountPoolScope } from "@oh-my-pi/pi-coding-agent/config/account-pools";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { ProviderForbiddenError, SessionProviderPolicy } from "@oh-my-pi/pi-coding-agent/session/provider-policy";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

describe("session provider policy", () => {
	let dir: TempDir;
	let auth: AuthStorage;
	let registry: ModelRegistry;
	let model: Model;
	const sessions: AgentSession[] = [];

	beforeEach(() => {
		dir = TempDir.createSync("omp-provider-policy-");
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
		vi.restoreAllMocks();
		auth.close();
		dir.removeSync();
	});

	function policy(manager = SessionManager.inMemory(dir.path()), source = registry): SessionProviderPolicy {
		return new SessionProviderPolicy(manager, source);
	}

	function directSession(manager = SessionManager.inMemory(dir.path()), source = registry): AgentSession {
		const session = new AgentSession({
			agent: new Agent({
				initialState: { model, systemPrompt: ["test"], tools: [] },
				getApiKey: () => "custom-key",
			}),
			sessionManager: manager,
			settings: Settings.isolated(),
			modelRegistry: source,
		});
		sessions.push(session);
		return session;
	}

	it("filters catalogs, literal lookups, discovery and auth without changing a shared registry", () => {
		vi.spyOn(registry, "getDiscoverableProviders").mockReturnValue(["anthropic", "openai"]);
		const first = policy();
		const second = policy();
		const view = first.registry(registry);
		first.setForbiddenProviders(["anthropic"]);
		expect(view.getAll("all").some(row => row.provider === "anthropic")).toBe(false);
		expect(view.getAll("all")).toBe(view.getAll("all"));
		expect(view.getAvailable().some(row => row.provider === "anthropic")).toBe(false);
		expect(view.getAvailableForProviders(new Set(["anthropic"]))).toEqual([]);
		expect(view.getProviderModels("anthropic")).toEqual([]);
		expect(view.find("anthropic", model.id)).toBeUndefined();
		expect(view.find("Anthropic", model.id)).toBeUndefined();
		expect(view.hasProvider("anthropic")).toBe(false);
		expect(view.hasConfiguredAuth(model)).toBe(false);
		expect(view.hasConcreteAuth("anthropic")).toBe(false);
		expect(view.getDiscoverableProviders()).toEqual(["openai"]);
		expect(first.getForbiddableProviders()).toContain("anthropic");
		expect(second.registry(registry).find("anthropic", model.id)).toBeDefined();
		expect(registry.find("anthropic", model.id)).toBeDefined();
		first.setForbiddenProviders([]);
		expect(view.find("anthropic", model.id)).toBeDefined();
	});

	it("keeps cross-thread parent snapshots stable and the inherited baseline immutable", () => {
		let parent: readonly string[] = ["anthropic"];
		const child = new SessionProviderPolicy(SessionManager.inMemory(dir.path()), registry, [], () => [...parent]);
		const baseline = child.getForbiddenProviders();
		expect(child.getForbiddenProviders()).toBe(baseline);
		parent = ["openai"];
		expect(child.getForbiddenProviders()).toEqual(["anthropic", "openai"]);
		parent = [];
		child.setForbiddenProviders([]);
		expect(child.getForbiddenProviders()).toEqual(["anthropic"]);
		expect(policy().getForbiddenProviders()).toEqual([]);
	});

	it("denies every credential path and resolvers captured before a provider was blocked", async () => {
		const scope = policy();
		const view = scope.registry(registry);
		const resolver = view.resolver(model, "policy-session");
		expect(await resolveApiKeyOnce(resolver)).toBe("test-key");
		scope.setForbiddenProviders(["anthropic"]);
		await expect(resolveApiKeyOnce(resolver)).rejects.toBeInstanceOf(ProviderForbiddenError);
		await expect(view.getApiKey(model)).rejects.toBeInstanceOf(ProviderForbiddenError);
		await expect(view.getApiKeyForProvider("anthropic")).rejects.toBeInstanceOf(ProviderForbiddenError);
		await expect(view.getApiKeyWithCredentialForProvider("anthropic")).rejects.toBeInstanceOf(ProviderForbiddenError);
		await expect(view.getApiKeyAndHeaders(model)).rejects.toBeInstanceOf(ProviderForbiddenError);
		expect(() => view.resolver(model)).toThrow(ProviderForbiddenError);
		scope.setForbiddenProviders([]);
		expect(await resolveApiKeyOnce(resolver)).toBe("test-key");
	});

	it("checks custom resolver closures and static-key stream dispatch live", async () => {
		const scope = policy();
		const raw = vi.fn(() => "custom-key");
		const getter = scope.guardGetApiKey(() => raw);
		const key = await getter(model);
		if (typeof key !== "function") throw new Error("Expected guarded resolver");
		const stream = vi.fn<StreamFn>(() => new AssistantMessageEventStream());
		const guardedStream = scope.guardStream(stream);
		scope.setForbiddenProviders(["anthropic"]);
		await expect(resolveApiKeyOnce(key)).rejects.toBeInstanceOf(ProviderForbiddenError);
		await expect(getter(model)).rejects.toBeInstanceOf(ProviderForbiddenError);
		expect(() => guardedStream(model, { messages: [] }, { apiKey: "cached-key" })).toThrow(ProviderForbiddenError);
		expect(raw).not.toHaveBeenCalled();
		expect(stream).not.toHaveBeenCalled();
	});

	it("keeps cached explicit models and custom agent credentials blocked in direct sessions", async () => {
		const session = directSession();
		await session.setForbiddenProviders([model.provider]);
		expect(session.model).toBe(model);
		await expect(session.agent.getApiKey!(model)).rejects.toBeInstanceOf(ProviderForbiddenError);
		expect(() => session.agent.streamFn(model, { messages: [] }, { apiKey: "cached-key" })).toThrow(
			ProviderForbiddenError,
		);
		await expect(session.setModel(model)).rejects.toBeInstanceOf(ProviderForbiddenError);
		await expect(session.prompt("No request may be sent")).rejects.toBeInstanceOf(ProviderForbiddenError);
		await session.setForbiddenProviders([]);
		expect(await session.agent.getApiKey!(model)).toBe("custom-key");
	});

	it("restores persisted snapshots including an empty unblock and branch rewind", async () => {
		const manager = SessionManager.create(dir.path(), path.join(dir.path(), "sessions"));
		const session = directSession(manager);
		await session.setForbiddenProviders(["anthropic"]);
		const blockedLeaf = manager.getLeafId();
		await manager.flush();
		const file = manager.getSessionFile();
		if (!file || !blockedLeaf) throw new Error("Expected persisted policy session");
		const resumed = await SessionManager.open(file);
		expect(policy(resumed).getForbiddenProviders()).toEqual(["anthropic"]);
		await session.setForbiddenProviders([]);
		await manager.flush();
		const unblocked = await SessionManager.open(file);
		expect(policy(unblocked).getForbiddenProviders()).toEqual([]);
		manager.branch(blockedLeaf);
		expect(policy(manager).getForbiddenProviders()).toEqual(["anthropic"]);
	});

	it("inherits through account-pool wrappers, cannot widen, and persists for a cold child resume", async () => {
		const parent = policy();
		parent.setForbiddenProviders(["anthropic"]);
		const accountPool = new SessionAccountPoolScope(auth, {}, "child");
		const childManager = SessionManager.create(dir.path(), path.join(dir.path(), "children"));
		const child = policy(childManager, accountPool.registry(parent.registry(registry)));
		child.setForbiddenProviders([]);
		expect(child.getForbiddenProviders()).toEqual(["anthropic"]);
		await expect(child.registry(registry).getApiKey(model)).rejects.toBeInstanceOf(ProviderForbiddenError);
		parent.setForbiddenProviders(["anthropic", "openai"]);
		expect(child.isProviderForbidden("openai")).toBe(true);
		await childManager.ensureOnDisk();
		await childManager.flush();
		const file = childManager.getSessionFile();
		if (!file) throw new Error("Expected persisted child session");
		const resumed = policy(await SessionManager.open(file));
		expect(resumed.isProviderForbidden("anthropic")).toBe(true);
		accountPool.release();
	});

	it("retained descendants follow a revived parent's live restrictions", async () => {
		const parentManager = SessionManager.inMemory(dir.path());
		const parent = policy(parentManager);
		const child = policy(SessionManager.inMemory(dir.path()), parent.registry(registry));
		const childRegistry = child.registry(registry);
		const key = childRegistry.resolver(model);
		const reboundManager = SessionManager.inMemory(dir.path());
		parent.createReviveBinding()(reboundManager);
		const revivedParent = policy(reboundManager);
		revivedParent.setForbiddenProviders([model.provider]);
		expect(childRegistry.find(model.provider, model.id)).toBeUndefined();
		await expect(resolveApiKeyOnce(key)).rejects.toBeInstanceOf(ProviderForbiddenError);
		expect(policy().isProviderForbidden(model.provider)).toBe(false);
	});

	it("resets only local restrictions on a fresh session", async () => {
		const session = directSession();
		await session.setForbiddenProviders(["anthropic"]);
		await session.newSession();
		expect(session.getForbiddenProviders()).toEqual([]);
	});

	it("rejects an explicit blocked SDK startup model and resumes a blocked saved model without switching", async () => {
		const manager = SessionManager.inMemory(dir.path());
		manager.appendModelChange(`${model.provider}/${model.id}`);
		policy(manager).setForbiddenProviders([model.provider]);
		const options = {
			cwd: dir.path(),
			agentDir: dir.path(),
			authStorage: auth,
			modelRegistry: registry,
			sessionManager: manager,
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			toolNames: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			cacheWarming: "off" as const,
		};
		await expect(createAgentSession({ ...options, model })).rejects.toBeInstanceOf(ProviderForbiddenError);
		const result = await createAgentSession(options);
		sessions.push(result.session);
		expect(result.session.getForbiddenProviders()).toEqual([model.provider]);
		expect(result.session.model).toBeUndefined();
		await result.session.setForbiddenProviders([]);
		await result.session.setModel(model);
		expect(result.session.model?.provider).toBe(model.provider);
	});
});
