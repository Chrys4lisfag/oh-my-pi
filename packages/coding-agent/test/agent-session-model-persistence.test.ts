import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { type Api, type Context, Effort, type ImageContent, type Model } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { formatModelStringWithRouting, parseModelPattern } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgModelRoles } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { cfgProfilesActive, cfgProfilesItems } from "@oh-my-pi/pi-coding-agent/config/profiles";
import { cfgDefaultThinkingLevel } from "@oh-my-pi/pi-coding-agent/session/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { getRestorableSessionModels } from "@oh-my-pi/pi-coding-agent/session/session-context";
import {
	EPHEMERAL_MODEL_CHANGE_ROLE,
	PREWALK_MODEL_CHANGE_ROLE,
	TEMPORARY_MODEL_CHANGE_ROLE,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { AUTO_THINKING, resolveProvisionalAutoLevel } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { createAssistantMessage } from "./helpers/agent-session-setup";

function anthropic(id: string): Model<Api> {
	const model = getBundledModel("anthropic", id);
	if (!model) throw new Error(`Expected anthropic model ${id} to exist`);
	return model;
}

const glm = getBundledModel("openrouter", "z-ai/glm-4.7")!;
const sonnet45 = anthropic("claude-sonnet-4-5");
const sonnet46 = anthropic("claude-sonnet-4-6");
const modelValue = (model: Model<Api>) => `${model.provider}/${model.id}`;
const routing = formatModelStringWithRouting;
const S45 = modelValue(sonnet45);
const S46 = modelValue(sonnet46);
const GLM = "openrouter/z-ai/glm-4.7";

function settingsWith(roles: Record<string, string> = {}, overrides: Record<string, unknown> = {}): Settings {
	const settings = Settings.isolated(overrides);
	for (const role in roles) settings.setModelRole(role, roles[role]!);
	return settings;
}

describe("AgentSession model persistence", () => {
	let tempDir: TempDir;
	let session: AgentSession | undefined;
	// Auth storage and the model registry are immutable across these tests.
	let sharedDir: TempDir;
	let sharedAuthStorage: AuthStorage;
	let sharedModelRegistry: ModelRegistry;

	beforeAll(async () => {
		sharedDir = TempDir.createSync("pi-model-persistence-shared-");
		sharedAuthStorage = await AuthStorage.create(path.join(sharedDir.path(), "auth.db"));
		for (const provider of ["anthropic", "zai", "openrouter", "amazon-bedrock"])
			sharedAuthStorage.keys.setRuntime(provider, "test-key");
		sharedModelRegistry = new ModelRegistry(sharedAuthStorage, path.join(sharedDir.path(), "models.yml"));
	});
	afterAll(() => {
		sharedAuthStorage.close();
		sharedDir.removeSync();
	});
	beforeEach(() => {
		tempDir = TempDir.createSync("pi-model-persistence-");
	});
	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		tempDir.removeSync();
	});

	function routedModel(upstream: string): Model<Api> {
		const selector = `${GLM}@${upstream}`;
		const model = parseModelPattern(selector, sharedModelRegistry.getAvailable()).model;
		if (!model) throw new Error(`Expected routed model ${selector} to exist`);
		expect(routing(model)).toBe(selector);
		return model;
	}

	const modelChanges = (target: AgentSession) =>
		target.sessionManager.getEntries().filter(entry => entry.type === "model_change");

	function countModelChanged(target: AgentSession): { count: number } {
		const counter = { count: 0 };
		target.subscribe(event => {
			if (event.type === "model_changed") counter.count++;
		});
		return counter;
	}

	/** Writes a v3 session file whose entries chain parent → child. */
	function writeSessionFile(...entries: object[]): Promise<string> {
		return writeSessionFileWithHeader({}, ...entries);
	}

	/** {@link writeSessionFile} with extra session-header fields (e.g. a bound profile). */
	async function writeSessionFileWithHeader(header: object, ...entries: object[]): Promise<string> {
		const timestamp = "2026-07-11T02:20:08.800Z";
		const lines = [
			{ type: "session", version: 3, id: "target-session", timestamp, cwd: tempDir.path(), ...header },
			...entries.map((entry, i) => ({ id: `e${i}`, parentId: i ? `e${i - 1}` : null, timestamp, ...entry })),
		];
		const file = path.join(tempDir.path(), `target-${Bun.nanoseconds()}.jsonl`);
		await Bun.write(file, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`);
		return file;
	}

	type SessionProfileFixture = {
		name: string;
		snapshot: { modelRoles: Record<string, string>; defaultThinkingLevel: string };
	};

	const writeRoleModelSession = (
		defaultValue: string,
		lastValue: string,
		lastRole = "smol",
		profile?: SessionProfileFixture,
	) =>
		writeSessionFileWithHeader(
			profile ? { profile: profile.name, profileSnapshot: profile.snapshot } : {},
			{ type: "model_change", model: defaultValue, role: "default" },
			{ type: "model_change", model: lastValue, role: lastRole },
		);

	function createSession(
		options: {
			initialModel?: Model<Api>;
			modelRoles?: Record<string, string>;
			persist?: boolean;
			modelRegistry?: ModelRegistry;
		} = {},
	) {
		const modelRegistry = options.modelRegistry ?? sharedModelRegistry;
		const settings = settingsWith(options.modelRoles);
		const created = new AgentSession({
			agent: new Agent({
				initialState: {
					model: options.initialModel ?? sonnet45,
					systemPrompt: ["Test"],
					tools: [],
					messages: [],
					thinkingLevel: Effort.Medium,
				},
			}),
			sessionManager: options.persist
				? SessionManager.create(tempDir.path(), path.join(tempDir.path(), "active"))
				: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});
		session = created;
		return { session: created, settings, modelRegistry };
	}

	async function sdkSession(sessionManager: SessionManager, settings = Settings.isolated()): Promise<AgentSession> {
		const result = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage: sharedAuthStorage,
			modelRegistry: sharedModelRegistry,
			sessionManager,
			settings,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		session = result.session;
		return result.session;
	}

	const resumeFile = async (file: string, settings?: Settings) =>
		sdkSession(await SessionManager.open(file, path.join(tempDir.path(), "startup")), settings);

	const createStartupResumeSession = async (file: string, settings?: Settings) => ({
		session: await resumeFile(file, settings),
	});

	it("switches the active model without persisting unless requested, announcing only real changes", async () => {
		const created = createSession({ modelRoles: { default: S45 } });
		const changed = countModelChanged(created.session);

		await created.session.setModel(sonnet46);
		await created.session.setModel(sonnet46);

		expect(created.session.model?.id).toBe(sonnet46.id);
		expect(created.settings.getModelRole("default")).toBe(S45);
		expect(changed.count).toBe(1);
		expect(await created.session.setModel(sonnet46, "default", { persist: true })).toEqual({ switched: true });
		expect(created.settings.getModelRole("default")).toBe(S46);
	});

	it.each([
		["an ordinary", "default", (target: AgentSession, model: Model<Api>) => target.setModel(model)],
		[
			"a temporary",
			TEMPORARY_MODEL_CHANGE_ROLE,
			(target: AgentSession, model: Model<Api>) => target.setModelTemporary(model),
		],
		[
			"an ephemeral",
			EPHEMERAL_MODEL_CHANGE_ROLE,
			(target: AgentSession, model: Model<Api>) => target.setModelTemporary(model, undefined, { ephemeral: true }),
		],
	])("publishes %s route-only selection once and journals its exact selector", async (_kind, role, select) => {
		const routeA = routedModel("cerebras");
		const routeB = routedModel("sambanova");
		const created = createSession({ initialModel: routeA, modelRoles: { default: routing(routeA) } });
		const changed = countModelChanged(created.session);

		await select(created.session, routeB);
		expect(modelChanges(created.session)).toEqual([expect.objectContaining({ model: routing(routeB), role })]);
		await select(created.session, routeB);

		expect(routing(created.session.model!)).toBe(routing(routeB));
		expect(changed.count).toBe(1);
		expect(created.settings.getModelRole("default")).toBe(routing(routeA));
	});

	it("publishes a model change when a literal ID displays like a pinned route", async () => {
		const routed = routedModel("cerebras");
		const literal = { ...routed, id: `${routed.id}@cerebras`, compat: undefined };
		expect(routing(literal)).toBe(routing(routed));
		const created = createSession({ initialModel: literal });
		const changedModels: (Model<Api> | undefined)[] = [];
		created.session.subscribe(event => {
			if (event.type === "model_changed") changedModels.push(created.session.model);
		});

		await created.session.setModel(routed);

		expect(changedModels).toEqual([routed]);
	});

	it("cycles available models without persisting the default role", async () => {
		const available = sharedModelRegistry.getAvailable();
		expect(available.length).toBeGreaterThan(1);
		const created = createSession({ initialModel: available[0] });
		const defaultValue = modelValue(available[0]!);
		created.settings.setModelRole("default", defaultValue);

		const result = await created.session.cycleModel();

		expect(modelValue(result!.model)).not.toBe(defaultValue);
		expect(modelValue(created.session.model!)).toBe(modelValue(result!.model));
		expect(created.settings.getModelRole("default")).toBe(defaultValue);
	});

	it("cycles from a pinned free model using its unpinned scope slot", async () => {
		const free = { ...glm, id: `${glm.id}:free` };
		const selector = `${modelValue(free)}@cerebras`;
		const pinned = parseModelPattern(selector, [free]).model!;
		expect(routing(pinned)).toBe(selector);
		const created = createSession({ initialModel: pinned });
		created.session.setScopedModels([{ model: glm }, { model: free }]);

		await created.session.cycleModel();

		expect(created.session.model?.id).toBe(glm.id);
	});

	it("cycles scoped routes of the same model in both directions", async () => {
		const routeA = routedModel("cerebras");
		const routeB = routedModel("sambanova");
		const created = createSession({ initialModel: routeA });
		created.session.setScopedModels([{ model: routeA }, { model: routeB }]);

		for (const [direction, expected] of [
			["forward", routeB],
			["forward", routeA],
			["backward", routeB],
		] as const) {
			const result = await created.session.cycleModel(direction);
			expect(result?.isScoped).toBe(true);
			expect(routing(result!.model)).toBe(routing(expected));
			expect(routing(created.session.model!)).toBe(routing(expected));
			expect(modelChanges(created.session).at(-1)).toMatchObject({ model: routing(expected) });
		}
	});

	it.each([
		["models", { default: S45, smol: `${S46}:high` }, sonnet45, [S46, S45]],
		["routes of the same model", { default: `${GLM}@cerebras`, smol: `${GLM}@sambanova` }, undefined, undefined],
	] as const)(
		"cycles role %s both ways without rewriting the configured roles",
		async (_kind, roles, initial, active) => {
			const created = createSession({ initialModel: initial ?? routedModel("cerebras"), modelRoles: { ...roles } });
			const [smolActive, defaultActive] = active ?? [roles.smol, roles.default];

			expect((await created.session.cycleRoleModels(["default", "smol"]))?.role).toBe("smol");
			expect(routing(created.session.model!)).toBe(smolActive);
			expect((await created.session.cycleRoleModels(["default", "smol"], "backward"))?.role).toBe("default");
			expect(routing(created.session.model!)).toBe(defaultActive);
			expect(created.settings.getModelRole("default")).toBe(roles.default);
			expect(created.settings.getModelRole("smol")).toBe(roles.smol);
			expect(modelChanges(created.session)).toEqual([
				expect.objectContaining({ model: smolActive, role: "smol" }),
				expect.objectContaining({ model: defaultActive, role: "default" }),
			]);
		},
	);

	it.each([
		["test/model-5-1@cerebras", "slow"],
		["test/model-5-1@cerebras", undefined],
		["test/model-5.1@cerebras", "slow"],
	] as const)("cycles from a pin beside literal %s with role %s", async (literalId, recordedRole) => {
		const base = { ...glm, id: "test/model-5-1" };
		const selector = `${modelValue(base)}@cerebras`;
		const routed = parseModelPattern(selector, [base]).model!;
		const literal = { ...base, id: literalId };
		const created = createSession({ initialModel: routed, modelRoles: { slow: selector } });
		using _ = spyOn(created.modelRegistry, "getAvailable").mockReturnValue([base, literal]);
		if (recordedRole) created.session.sessionManager.appendModelChange(selector, recordedRole);
		expect(created.session.sessionManager.getLastModelChangeRole()).toBe(recordedRole);
		const order = ["slow", "default"];
		const cycle = created.session.getRoleModelCycle(order);
		expect(cycle?.models.map(entry => entry.model.id)).toEqual([literal.id, routed.id]);
		expect(routing(cycle!.models[1]!.model)).toBe(selector);

		expect((await created.session.cycleRoleModels(order))?.role).toBe("slow");
		expect(created.session.model?.id).toBe(literal.id);
	});

	it("cycles from an implicit default pinned to a variant using refreshed model metadata", async () => {
		const selector = `${GLM}:nitro@cerebras`;
		const created = createSession({
			initialModel: parseModelPattern(selector, [glm]).model!,
			modelRoles: { slow: GLM },
		});
		const refreshed = { ...glm, contextWindow: Math.floor(glm.contextWindow! / 2) };
		using _ = spyOn(created.modelRegistry, "getAvailable").mockReturnValue([refreshed]);
		const order = ["slow", "default"];
		const cycle = created.session.getRoleModelCycle(order);
		expect(cycle?.models.map(entry => [entry.role, routing(entry.model)])).toEqual([
			["slow", GLM],
			["default", selector],
		]);
		expect(cycle?.models[1]?.model.contextWindow).toBe(refreshed.contextWindow);

		expect((await created.session.cycleRoleModels(order))?.role).toBe("slow");
		expect(routing(created.session.model!)).toBe(GLM);
	});

	it("keeps the implicit default role when the active model ID becomes an alias", () => {
		const logical = buildModel({
			id: "kimi-k2",
			name: "Kimi K2",
			provider: "venice",
			api: "openai-completions",
			baseUrl: "https://api.venice.ai/api/v1",
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 100_000,
			maxTokens: 1024,
			reasoning: true,
		});
		const created = createSession({ initialModel: { ...logical, id: "kimi-k2-thinking" } });
		using _ = spyOn(created.modelRegistry, "getAvailable").mockReturnValue([logical]);

		const cycle = created.session.getRoleModelCycle(["default"]);

		expect(cycle?.models.map(entry => [entry.role, entry.model.id])).toEqual([["default", "kimi-k2"]]);
	});

	it("omits the implicit default role when the active provider is no longer available", () => {
		const created = createSession({ modelRoles: { slow: GLM } });
		const available = created.modelRegistry.getAvailable().filter(model => model.provider !== "anthropic");
		using _ = spyOn(created.modelRegistry, "getAvailable").mockReturnValue(available);

		expect(created.session.getRoleModelCycle(["default", "slow"])?.models.map(entry => entry.role)).toEqual(["slow"]);
	});

	describe.each(["startup resume", "switch session"] as const)("%s model restore", restorePath => {
		const [cerebras, sambanova] = [`${GLM}@cerebras`, `${GLM}@sambanova`];
		it.each([
			[TEMPORARY_MODEL_CHANGE_ROLE, cerebras, sambanova, sambanova],
			[PREWALK_MODEL_CHANGE_ROLE, cerebras, sambanova, sambanova],
			// An ephemeral (fallback) model is never restored; the session's default is.
			[EPHEMERAL_MODEL_CHANGE_ROLE, cerebras, sambanova, cerebras],
			[TEMPORARY_MODEL_CHANGE_ROLE, GLM, GLM, GLM],
			["smol", S45, S46, S46],
			// The last role's model is gone: the session's default wins over the configured default.
			["smol", S45, "anthropic/not-loaded-anymore", S45],
		] as const)("restores %s from %s then %s as %s", async (role, defaultSelector, lastSelector, expected) => {
			const targetSessionFile = await writeRoleModelSession(defaultSelector, lastSelector, role);
			if (restorePath === "startup resume") {
				await resumeFile(targetSessionFile, settingsWith({ default: modelValue(anthropic("claude-opus-4-5")) }));
			} else {
				const created = createSession({ initialModel: routedModel("cerebras"), persist: true });
				await expect(created.session.switchSession(targetSessionFile)).resolves.toBe(true);
			}

			expect(routing(session!.model!)).toBe(expected);
		});
	});

	it("journals an explicit route-only switch override and restores it on the next switch", async () => {
		const routeA = routedModel("cerebras");
		const routeB = routedModel("sambanova");
		const targetSessionFile = await writeRoleModelSession(routing(routeA), routing(routeA), "default");
		const created = createSession({ initialModel: routeA, persist: true });

		await expect(created.session.switchSession(targetSessionFile, { model: routeB })).resolves.toBe(true);
		expect(routing(created.session.model!)).toBe(routing(routeB));
		expect(modelChanges(created.session).at(-1)).toMatchObject({ model: routing(routeB) });

		await created.session.newSession();
		await created.session.setModel(routeA);
		await expect(created.session.switchSession(targetSessionFile)).resolves.toBe(true);
		expect(routing(created.session.model!)).toBe(routing(routeB));
	});

	it("announces the restored route after a late switch failure", async () => {
		const [selectorA, selectorB] = [`${GLM}@cerebras`, `${GLM}@sambanova`];
		const targetSessionFile = await writeRoleModelSession(selectorB, selectorB, "default");
		const created = createSession({ initialModel: routedModel("cerebras"), persist: true });
		const changes: string[] = [];
		created.session.subscribe(event => {
			if (event.type === "model_changed") changes.push(routing(created.session.model!));
		});
		{
			using _ = spyOn(created.session.agent, "subscribe").mockImplementationOnce(() => {
				throw new Error("late switch failure");
			});
			await expect(created.session.switchSession(targetSessionFile)).rejects.toThrow("late switch failure");
		}

		expect(changes).toEqual([selectorB, selectorA]);
		expect(routing(created.session.model!)).toBe(selectorA);
	});

	it("activates auto thinking on startup resume when modelRoles.default carries an explicit :auto suffix", async () => {
		const resumed = await resumeFile(
			await writeRoleModelSession(S45, S45, "default"),
			settingsWith({ default: `${S45}:auto` }),
		);

		expect(resumed.model?.id).toBe(sonnet45.id);
		expect(resumed.configuredThinkingLevel()).toBe(AUTO_THINKING);
	});

	it("keeps DEFAULT-role auto thinking on a fresh session when the model declares defaultLevel (#16370)", async () => {
		const model = getBundledModel("zai", "glm-5.3")!;
		expect(model.thinking?.defaultLevel).toBe(Effort.Max);
		// The /model hub stores DEFAULT-role `auto` as a bare role plus `defaultThinkingLevel: auto`.
		const created = await sdkSession(
			SessionManager.create(tempDir.path(), path.join(tempDir.path(), "fresh-auto")),
			settingsWith({ default: modelValue(model) }, { defaultThinkingLevel: AUTO_THINKING }),
		);

		expect(created.model?.id).toBe(model.id);
		expect(created.configuredThinkingLevel()).toBe(AUTO_THINKING);
		expect(created.thinkingLevel).toBe(resolveProvisionalAutoLevel(model));
		expect(created.thinkingLevel).not.toBe(Effort.Max);
	});

	const userTail = [{ type: "message", message: { role: "user", content: "inspect state", timestamp: Date.now() } }];
	const toolResultTail = [
		...userTail,
		{
			type: "message",
			message: {
				...createAssistantMessage(""),
				model: sonnet45.id,
				content: [{ type: "toolCall", id: "call_read", name: "read", arguments: { path: "state.txt" } }],
				stopReason: "toolUse",
			},
		},
		{
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "call_read",
				toolName: "read",
				content: [{ type: "text", text: "preserved partial result" }],
				isError: false,
				timestamp: Date.now(),
			},
		},
	];
	describe.each(["startup resume", "switch session"] as const)("%s after a process exit", restorePath => {
		it.each([
			["a first user message", userTail],
			["a tool result", toolResultTail],
		])("marks the turn ending in %s aborted with the selected model, keeping history", async (_tail, tail) => {
			const file = await writeSessionFile({ type: "model_change", model: S45 }, ...tail, {
				type: "custom",
				customType: "session_exit",
				data: { reason: "exit", kind: "process_exit", recordedAt: "2026-07-11T02:20:08.800Z" },
			});
			if (restorePath === "startup resume") {
				await resumeFile(file, settingsWith({ default: S45 }));
			} else {
				await expect(createSession({ persist: true }).session.switchSession(file)).resolves.toBe(true);
			}

			expect(session!.model?.id).toBe(sonnet45.id);
			const messages = session!.sessionManager.buildSessionContext({ transcript: true }).messages;
			expect(messages.at(-1)).toMatchObject({
				role: "assistant",
				api: sonnet45.api,
				provider: sonnet45.provider,
				model: sonnet45.id,
				content: [],
				stopReason: "aborted",
				errorMessage: "Previous OMP process exited before completing the turn.",
			});
			expect(
				messages.filter(message => message.role === "assistant" && message.stopReason === "aborted"),
			).toHaveLength(1);
			expect(messages.filter(message => message.role !== "assistant")).toHaveLength(tail.length === 1 ? 1 : 2);
		});
	});

	/** A valid 800x500 RGB PNG of noise deflate cannot shrink: ~1.6 MB of base64, decodable by the send path's image checks. */
	function framePng(seed: number): string {
		const pixels = new Uint32Array((800 * 500 * 3) / 4);
		let state = seed;
		for (let i = 0; i < pixels.length; i++) {
			// xorshift32, so every run encodes the same bytes.
			state ^= state << 13;
			state ^= state >>> 17;
			state ^= state << 5;
			pixels[i] = state;
		}
		return encodeRawPng(new Uint8Array(pixels.buffer), 800, 500, 3).toString("base64");
	}

	/** Appends a 4.8 MB three-frame archive: over the 3 MB default, inside half of Anthropic's 120 MB inline-image budget. */
	function appendFrameArchive(sessionManager: SessionManager, firstKeptEntryId: string): void {
		const frames = [0x40, 0x80, 0xc0].map(seed => ({
			data: framePng(seed),
			mimeType: "image/png",
			cols: 8,
			rows: 8,
			chars: 8,
		}));
		sessionManager.appendCompaction("Archived history.", "archive", firstKeptEntryId, 150_000, {
			preserveData: { [snapcompact.PRESERVE_KEY]: { frames, totalChars: 24, truncatedChars: 0 } },
		});
	}

	function archiveImages(messages: readonly AgentMessage[]): number {
		const summary = messages.find(message => message.role === "compactionSummary");
		if (summary?.role !== "compactionSummary") throw new Error("Expected a restored compaction summary");
		return summary.blocks?.filter(block => block.type === "image").length ?? 0;
	}

	/** Resumes a session whose archive was compacted on the official Anthropic API. */
	function resumeArchivedSession() {
		const sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "archived"));
		sessionManager.appendModelChange(S45);
		appendFrameArchive(
			sessionManager,
			sessionManager.appendMessage({ role: "user", content: "continue", timestamp: Date.now() }),
		);
		return sdkSession(sessionManager, settingsWith({ default: S45 }));
	}

	it("restores a snapcompact archive at the resumed model's frame payload budget", async () => {
		expect(archiveImages((await resumeArchivedSession()).messages)).toBe(3);
	});

	/** Switches a session archived on the official Anthropic API to `target`, then returns the archive frames of its next request. */
	async function archiveFramesAfterSwitch(
		target: Model<Api>,
		switchModel: (active: AgentSession, target: Model<Api>) => Promise<unknown>,
	): Promise<ImageContent[]> {
		const active = await resumeArchivedSession();
		const summary = active.messages.find(message => message.role === "compactionSummary");

		await switchModel(active, target);
		let request: Context | undefined;
		active.agent.streamFn = (_model, context) => {
			request = context;
			const stream = new AssistantMessageEventStream();
			const message = createAssistantMessage("done");
			stream.push({ type: "done", reason: "stop", message });
			stream.end(message);
			return stream;
		};
		await active.agent.continue();

		// The agent keeps the archive it was built with; only the request is capped.
		expect(active.messages.find(message => message.role === "compactionSummary")).toBe(summary);
		const requestSummary = request?.messages.find(
			message => message.role === "user" && message.historyRewriteAt !== undefined,
		);
		if (requestSummary?.role !== "user" || !Array.isArray(requestSummary.content)) {
			throw new Error("Expected the archive summary in the request");
		}
		return requestSummary.content.filter((block): block is ImageContent => block.type === "image");
	}

	it.each([
		["setModel", 1, getBundledModel("openrouter", "anthropic/claude-sonnet-4.5")],
		["setModelTemporary", 1, getBundledModel("amazon-bedrock", "us.anthropic.claude-sonnet-4-5-20250929-v1:0")],
		// Between official Anthropic models the byte budget stays, so every frame is kept.
		["setModel", 3, anthropic("claude-sonnet-4-5-20250929")],
	] as const)(
		"after %s from the official Anthropic API the next request carries %d archive frame(s)",
		async (switchPath, count, target) => {
			const frames = await archiveFramesAfterSwitch(target!, (active, model) =>
				switchPath === "setModel"
					? active.setModel(model)
					: active.setModelTemporary(model, undefined, { ephemeral: true }),
			);

			expect(frames).toHaveLength(count);
			// A host without a byte budget gets only the newest frame, within the default budget.
			if (count === 1)
				expect(frames[0]!.data.length).toBeLessThanOrEqual(snapcompact.DEFAULT_FRAME_DATA_BYTES_BUDGET);
		},
	);

	it.each([
		["a proxy to the official Anthropic API", "anthropic-proxy", "anthropic", 3],
		["the official Anthropic API to a proxy", "anthropic", "anthropic-proxy", 1],
	] as const)(
		"switching sessions from %s installs the archive at the resumed model's frame payload budget",
		async (_, fromProvider, toProvider, frames) => {
			const modelsPath = path.join(tempDir.path(), "models.yml");
			await Bun.write(
				modelsPath,
				`providers:
  anthropic-proxy:
    api: anthropic-messages
    baseUrl: https://anthropic-proxy.example.com
    apiKey: test-key
    models:
      - id: claude-sonnet-4-5
        input: [text, image]
        contextWindow: 200000
        maxTokens: 64000
`,
			);
			const modelRegistry = new ModelRegistry(sharedAuthStorage, modelsPath);
			const targetModel = modelRegistry.find(toProvider, "claude-sonnet-4-5")!;
			const target = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "target"));
			target.appendModelChange(modelValue(targetModel));
			const firstKeptEntryId = target.appendMessage({ role: "user", content: "continue", timestamp: Date.now() });
			target.appendMessage({
				...createAssistantMessage("done"),
				api: targetModel.api,
				provider: targetModel.provider,
				model: targetModel.id,
			});
			appendFrameArchive(target, firstKeptEntryId);
			await target.flush();
			const created = createSession({
				initialModel: modelRegistry.find(fromProvider, "claude-sonnet-4-5")!,
				persist: true,
				modelRegistry,
			}).session;

			await expect(created.switchSession(target.getSessionFile()!)).resolves.toBe(true);

			expect(created.model?.provider).toBe(toProvider);
			expect(archiveImages(created.messages)).toBe(frames);
		},
	);

	it.each([
		[TEMPORARY_MODEL_CHANGE_ROLE, [S46, S45]],
		// Ephemeral fallback restores list only the default model.
		[EPHEMERAL_MODEL_CHANGE_ROLE, [S45]],
	] as const)("lists restorable models for a %s last role", (role, expected) => {
		expect(getRestorableSessionModels({ default: S45, [role]: S46 }, role)).toEqual([...expected]);
	});

	describe("session profiles (fork)", () => {
		it("persists an explicitly requested default role into the bound profile snapshot", async () => {
			const created = createSession({ initialModel: sonnet45, modelRoles: { default: S45 } });
			cfgProfilesItems.set(created.settings, {
				"gpt-edu": { modelRoles: { default: S45 }, defaultThinkingLevel: "medium" },
			});
			cfgProfilesActive.set(created.settings, "gpt-edu");
			await created.session.bindSessionProfile("gpt-edu");

			await created.session.setModel(sonnet46, "default", { persist: true });

			expect(created.session.model?.id).toBe(sonnet46.id);
			expect(created.settings.getModelRole("default")).toBe(S46);
			expect(created.session.sessionManager.getSessionProfileSnapshot()?.modelRoles.default).toBe(S46);
		});

		it("persists cycleThinkingLevel changes into the bound profile snapshot and session header", async () => {
			const defaultModel = anthropic("claude-sonnet-4-5");
			const profileSnapshot = {
				modelRoles: { default: modelValue(defaultModel) },
				defaultThinkingLevel: Effort.Medium,
			};
			const created = await createSession({
				initialModel: defaultModel,
				modelRoles: profileSnapshot.modelRoles,
				persist: true,
			});
			cfgProfilesItems.set(created.settings, { "gpt-edu": profileSnapshot });
			cfgProfilesActive.set(created.settings, "gpt-edu");
			expect(await created.session.bindSessionProfile("gpt-edu")).toBe(true);
			await created.session.waitForIdle();
			await created.session.sessionManager.ensureOnDisk();

			const nextThinkingLevel = created.session.cycleThinkingLevel(true);
			await created.session.waitForIdle();
			await created.session.sessionManager.flush();

			expect(nextThinkingLevel).toBe(Effort.High);
			expect(cfgDefaultThinkingLevel.get(created.settings)).toBe(Effort.High);
			expect(created.settings.profileSnapshot("gpt-edu")?.defaultThinkingLevel).toBe(Effort.High);
			expect(created.session.sessionManager.getSessionProfileSnapshot()?.defaultThinkingLevel).toBe(Effort.High);

			const sessionFile = created.session.sessionManager.getSessionFile();
			if (!sessionFile) throw new Error("Expected persisted session file");
			const header = (await Bun.file(sessionFile).text())
				.split("\n")
				.filter(Boolean)
				.map(line => JSON.parse(line) as Record<string, unknown>)
				.find(entry => entry.type === "session");
			if (!header) throw new Error("Expected persisted session header");
			expect(header).toMatchObject({
				profile: "gpt-edu",
				profileSnapshot: {
					modelRoles: profileSnapshot.modelRoles,
					defaultThinkingLevel: Effort.High,
				},
			});
		});

		it("binds an empty persisted session from its header profile", async () => {
			const eduModel = anthropic("claude-sonnet-4-5");
			const cyberModel = anthropic("claude-sonnet-4-6");
			const eduSnapshot = {
				modelRoles: { default: modelValue(eduModel) },
				defaultThinkingLevel: "medium",
			};
			const cyberSnapshot = {
				modelRoles: { default: modelValue(cyberModel) },
				defaultThinkingLevel: "high",
			};
			const targetSessionFile = path.join(tempDir.path(), `empty-profile-${Bun.nanoseconds()}.jsonl`);
			await Bun.write(
				targetSessionFile,
				`${JSON.stringify({
					type: "session",
					version: 3,
					id: "empty-profile-session",
					timestamp: "2026-06-01T00:00:00.000Z",
					cwd: tempDir.path(),
					profile: "gpt-edu",
					profileSnapshot: eduSnapshot,
				})}\n`,
			);
			const settings = Settings.isolated();
			cfgProfilesItems.set(settings, { "gpt-edu": eduSnapshot, "gpt-cyber": cyberSnapshot });
			cfgProfilesActive.set(settings, "gpt-cyber");
			cfgModelRoles.set(settings, cyberSnapshot.modelRoles);

			const result = await createStartupResumeSession(targetSessionFile, settings);

			expect(settings.activeProfileName()).toBe("gpt-edu");
			expect(result.session.getSessionProfileName()).toBe("gpt-edu");
			expect(result.session.model?.id).toBe(eduModel.id);
		});

		it("keeps an empty persisted legacy session unbound instead of stamping disk active", async () => {
			const cyberModel = anthropic("claude-sonnet-4-6");
			const cyberSnapshot = {
				modelRoles: { default: modelValue(cyberModel) },
				defaultThinkingLevel: "high",
			};
			const targetSessionFile = path.join(tempDir.path(), `empty-legacy-${Bun.nanoseconds()}.jsonl`);
			await Bun.write(
				targetSessionFile,
				`${JSON.stringify({
					type: "session",
					version: 3,
					id: "empty-legacy-session",
					timestamp: "2026-06-01T00:00:00.000Z",
					cwd: tempDir.path(),
				})}\n`,
			);
			const settings = Settings.isolated();
			cfgProfilesItems.set(settings, { "gpt-cyber": cyberSnapshot });
			cfgProfilesActive.set(settings, "gpt-cyber");
			cfgModelRoles.set(settings, cyberSnapshot.modelRoles);

			const result = await createStartupResumeSession(targetSessionFile, settings);

			expect(settings.activeProfileName()).toBeUndefined();
			expect(result.session.getSessionProfileName()).toBeUndefined();
			expect(result.session.sessionManager.getSessionProfile()).toBeUndefined();
		});

		it("restores each session's profile, model, thinking, settings, and header snapshot when switching both ways", async () => {
			const eduModel = anthropic("claude-sonnet-4-5");
			const cyberModel = anthropic("claude-sonnet-4-6");
			const eduSnapshot = {
				modelRoles: { default: modelValue(eduModel) },
				defaultThinkingLevel: Effort.Medium,
			};
			const cyberSnapshot = {
				modelRoles: { default: modelValue(cyberModel) },
				defaultThinkingLevel: Effort.High,
			};
			const targetSessionFile = await writeRoleModelSession(modelValue(eduModel), modelValue(eduModel), "default", {
				name: "gpt-edu",
				snapshot: eduSnapshot,
			});
			const created = await createSession({ initialModel: cyberModel, persist: true });
			cfgProfilesItems.set(created.settings, { "gpt-edu": eduSnapshot, "gpt-cyber": cyberSnapshot });
			cfgProfilesActive.set(created.settings, "gpt-cyber");
			cfgModelRoles.set(created.settings, cyberSnapshot.modelRoles);
			expect(await created.session.bindSessionProfile("gpt-cyber")).toBe(true);
			await created.session.waitForIdle();
			created.session.sessionManager.appendModelChange(modelValue(cyberModel), "default");
			await created.session.sessionManager.ensureOnDisk();
			const sourceSessionFile = created.session.sessionManager.getSessionFile();
			if (!sourceSessionFile) throw new Error("Expected source session file");

			await expect(created.session.switchSession(targetSessionFile)).resolves.toBe(true);
			await created.session.waitForIdle();

			expect(created.settings.activeProfileName()).toBe("gpt-edu");
			expect(created.settings.currentProfileSnapshot()).toEqual(eduSnapshot);
			expect(created.settings.getModelRole("default")).toBe(modelValue(eduModel));
			expect(cfgDefaultThinkingLevel.get(created.settings)).toBe(Effort.Medium);
			expect(created.session.getSessionProfileName()).toBe("gpt-edu");
			expect(created.session.model?.id).toBe(eduModel.id);
			expect(created.session.configuredThinkingLevel()).toBe(Effort.Medium);
			expect(created.session.sessionManager.getHeader()).toMatchObject({
				profile: "gpt-edu",
				profileSnapshot: eduSnapshot,
			});

			await expect(created.session.switchSession(sourceSessionFile)).resolves.toBe(true);
			await created.session.waitForIdle();

			expect(created.settings.activeProfileName()).toBe("gpt-cyber");
			expect(created.settings.currentProfileSnapshot()).toEqual(cyberSnapshot);
			expect(created.settings.getModelRole("default")).toBe(modelValue(cyberModel));
			expect(cfgDefaultThinkingLevel.get(created.settings)).toBe(Effort.High);
			expect(created.session.getSessionProfileName()).toBe("gpt-cyber");
			expect(created.session.model?.id).toBe(cyberModel.id);
			expect(created.session.configuredThinkingLevel()).toBe(Effort.High);
			expect(created.session.sessionManager.getHeader()).toMatchObject({
				profile: "gpt-cyber",
				profileSnapshot: cyberSnapshot,
			});
		});

		it("rolls back profile binding ownership, runtime, settings, and header when target model apply fails", async () => {
			const sourceModel = anthropic("claude-sonnet-4-5");
			const targetModel = anthropic("claude-sonnet-4-6");
			const sourceSnapshot = {
				modelRoles: { default: modelValue(sourceModel) },
				defaultThinkingLevel: Effort.Medium,
			};
			const targetSnapshot = {
				modelRoles: { default: modelValue(targetModel) },
				defaultThinkingLevel: Effort.High,
			};
			const created = await createSession({ initialModel: sourceModel, persist: true });
			cfgProfilesItems.set(created.settings, {
				"source-profile": sourceSnapshot,
				"target-profile": targetSnapshot,
			});
			cfgProfilesActive.set(created.settings, "source-profile");
			expect(await created.session.bindSessionProfile("source-profile")).toBe(true);
			await created.session.waitForIdle();
			await created.session.sessionManager.ensureOnDisk();

			const failure = new Error("injected target model apply failure");
			const setModel = created.session.setModel.bind(created.session);
			const setModelSpy = vi.spyOn(created.session, "setModel").mockImplementation(async (model, role, options) => {
				if (model.id === targetModel.id) {
					created.session.agent.setModel(model);
					throw failure;
				}
				return setModel(model, role, options);
			});

			try {
				await expect(created.session.bindSessionProfile("target-profile")).rejects.toThrow(failure);
				await created.session.waitForIdle();
			} finally {
				setModelSpy.mockRestore();
			}

			expect(created.settings.activeProfileName()).toBe("source-profile");
			expect(created.settings.currentProfileSnapshot()).toEqual(sourceSnapshot);
			expect(created.settings.getModelRole("default")).toBe(modelValue(sourceModel));
			expect(cfgDefaultThinkingLevel.get(created.settings)).toBe(Effort.Medium);
			expect(created.session.getSessionProfileName()).toBe("source-profile");
			expect(created.session.model?.id).toBe(sourceModel.id);
			expect(created.session.configuredThinkingLevel()).toBe(Effort.Medium);
			expect(created.session.sessionManager.getHeader()).toMatchObject({
				profile: "source-profile",
				profileSnapshot: sourceSnapshot,
			});
		});

		it("rolls back profile, model, thinking, settings, and header when a session switch fails after target apply", async () => {
			const sourceModel = anthropic("claude-sonnet-4-6");
			const targetModel = anthropic("claude-sonnet-4-5");
			const sourceSnapshot = {
				modelRoles: { default: modelValue(sourceModel) },
				defaultThinkingLevel: Effort.High,
			};
			const targetSnapshot = {
				modelRoles: { default: modelValue(targetModel) },
				defaultThinkingLevel: Effort.Medium,
			};
			const targetSessionFile = await writeRoleModelSession(
				modelValue(targetModel),
				modelValue(targetModel),
				"default",
				{ name: "target-profile", snapshot: targetSnapshot },
			);
			const created = await createSession({ initialModel: sourceModel, persist: true });
			cfgProfilesItems.set(created.settings, {
				"source-profile": sourceSnapshot,
				"target-profile": targetSnapshot,
			});
			cfgProfilesActive.set(created.settings, "source-profile");
			cfgModelRoles.set(created.settings, sourceSnapshot.modelRoles);
			expect(await created.session.bindSessionProfile("source-profile")).toBe(true);
			await created.session.waitForIdle();
			created.session.sessionManager.appendModelChange(modelValue(sourceModel), "default");
			await created.session.sessionManager.ensureOnDisk();
			const sourceSessionFile = created.session.sessionManager.getSessionFile();
			if (!sourceSessionFile) throw new Error("Expected source session file");

			const failure = new Error("injected switch failure after target runtime apply");
			const getSessionId = created.session.sessionManager.getSessionId.bind(created.session.sessionManager);
			let injected = false;
			const getSessionIdSpy = vi.spyOn(created.session.sessionManager, "getSessionId").mockImplementation(() => {
				const activeFile = created.session.sessionManager.getSessionFile();
				if (
					!injected &&
					activeFile &&
					path.resolve(activeFile) === path.resolve(targetSessionFile) &&
					created.session.model?.id === targetModel.id &&
					created.session.configuredThinkingLevel() === Effort.Medium
				) {
					injected = true;
					throw failure;
				}
				return getSessionId();
			});

			try {
				await expect(created.session.switchSession(targetSessionFile)).rejects.toThrow(failure);
			} finally {
				getSessionIdSpy.mockRestore();
			}

			expect(injected).toBe(true);
			expect(created.session.sessionManager.getSessionFile()).toBe(sourceSessionFile);
			expect(created.settings.activeProfileName()).toBe("source-profile");
			expect(created.settings.currentProfileSnapshot()).toEqual(sourceSnapshot);
			expect(created.settings.getModelRole("default")).toBe(modelValue(sourceModel));
			expect(cfgDefaultThinkingLevel.get(created.settings)).toBe(Effort.High);
			expect(created.session.getSessionProfileName()).toBe("source-profile");
			expect(created.session.model?.id).toBe(sourceModel.id);
			expect(created.session.configuredThinkingLevel()).toBe(Effort.High);
			expect(created.session.sessionManager.getHeader()).toMatchObject({
				profile: "source-profile",
				profileSnapshot: sourceSnapshot,
			});
		});

		it("restores the session profile instead of the disk startup profile", async () => {
			const eduModel = anthropic("claude-sonnet-4-5");
			const cyberModel = anthropic("claude-sonnet-4-6");
			const eduSnapshot = {
				modelRoles: { default: modelValue(eduModel), smol: modelValue(eduModel) },
				defaultThinkingLevel: "medium",
			};
			const cyberSnapshot = {
				modelRoles: { default: modelValue(cyberModel) },
				defaultThinkingLevel: "high",
			};
			const targetSessionFile = await writeRoleModelSession(modelValue(eduModel), modelValue(eduModel), "smol", {
				name: "gpt-edu",
				snapshot: eduSnapshot,
			});
			const settings = Settings.isolated();
			cfgProfilesItems.set(settings, { "gpt-edu": eduSnapshot, "gpt-cyber": cyberSnapshot });
			cfgProfilesActive.set(settings, "gpt-cyber");
			cfgModelRoles.set(settings, cyberSnapshot.modelRoles);

			const result = await createStartupResumeSession(targetSessionFile, settings);

			expect(settings.activeProfileName()).toBe("gpt-edu");
			expect(settings.getModelRole("default")).toBe(modelValue(eduModel));
			expect(result.session.getSessionProfileName()).toBe("gpt-edu");
		});

		it("restores a missing session profile from the header snapshot", async () => {
			const eduModel = anthropic("claude-sonnet-4-5");
			const eduSnapshot = {
				modelRoles: { default: modelValue(eduModel) },
				defaultThinkingLevel: "medium",
			};
			const targetSessionFile = await writeRoleModelSession(modelValue(eduModel), modelValue(eduModel), "default", {
				name: "deleted-profile",
				snapshot: eduSnapshot,
			});
			const settings = Settings.isolated();
			cfgProfilesItems.set(settings, {});
			cfgProfilesActive.set(settings, "other");

			await createStartupResumeSession(targetSessionFile, settings);

			expect(settings.activeProfileName()).toBe("deleted-profile");
			expect(settings.profileSnapshot("deleted-profile")).toEqual(eduSnapshot);
		});

		it("restores a malformed session profile from the header snapshot", async () => {
			const eduModel = anthropic("claude-sonnet-4-5");
			const eduSnapshot = {
				modelRoles: { default: modelValue(eduModel) },
				defaultThinkingLevel: "high",
			};
			const targetSessionFile = await writeRoleModelSession(modelValue(eduModel), modelValue(eduModel), "default", {
				name: "broken-profile",
				snapshot: eduSnapshot,
			});
			const settings = Settings.isolated();
			cfgProfilesItems.set(settings, {
				"broken-profile": { modelRoles: { default: 7 }, defaultThinkingLevel: "low" },
			});
			cfgProfilesActive.set(settings, "other");

			await createStartupResumeSession(targetSessionFile, settings);

			expect(settings.activeProfileName()).toBe("broken-profile");
			expect(settings.profileSnapshot("broken-profile")).toEqual(eduSnapshot);
		});

		it.each(["startup", "switch"])(
			"returns to the bound primary after historic fallback on %s resume",
			async resume => {
				const primary = anthropic("claude-sonnet-4-5");
				const historic = anthropic("claude-sonnet-4-6");
				const snapshot = { modelRoles: { default: modelValue(primary) }, defaultThinkingLevel: "medium" };
				const target = await writeRoleModelSession(
					modelValue(historic),
					modelValue(historic),
					EPHEMERAL_MODEL_CHANGE_ROLE,
					{
						name: "bound-primary",
						snapshot,
					},
				);
				if (resume === "startup") {
					const result = await createStartupResumeSession(target);
					expect(result.session.model?.id).toBe(primary.id);
				} else {
					const created = await createSession({ initialModel: historic, persist: true });
					expect(await created.session.switchSession(target)).toBe(true);
					expect(created.session.model?.id).toBe(primary.id);
				}
			},
		);

		it("preserves a bound session's explicit temporary selection across restart", async () => {
			const primary = anthropic("claude-sonnet-4-5");
			const selected = anthropic("claude-sonnet-4-6");
			const target = await writeRoleModelSession(modelValue(primary), modelValue(selected), "temporary", {
				name: "bound-primary",
				snapshot: { modelRoles: { default: modelValue(primary) }, defaultThinkingLevel: "medium" },
			});
			const result = await createStartupResumeSession(target);
			expect(result.session.model?.id).toBe(selected.id);
		});

		it("does not adopt a flagged role fallback as a durable session selection", () => {
			const manager = SessionManager.inMemory();
			manager.appendModelChange("anthropic/claude-sonnet-4-5", "default");
			manager.appendModelChange("anthropic/claude-haiku-4-5", "smol");
			manager.appendModelChange("openai/gpt-4o-mini", "smol", {
				fallback: { from: "anthropic/claude-haiku-4-5", trigger: "request-error" },
			});
			expect(manager.getRestorableModels("google/gemini-2.5-flash")).toEqual([
				"anthropic/claude-haiku-4-5",
				"anthropic/claude-sonnet-4-5",
			]);
		});

		it("preserves an unbound session's durable default without borrowing a profile", () => {
			const manager = SessionManager.inMemory();
			manager.appendModelChange("anthropic/claude-sonnet-4-5", "default");
			manager.appendModelChange("openai/gpt-4o-mini", EPHEMERAL_MODEL_CHANGE_ROLE, {
				fallback: { from: "anthropic/claude-sonnet-4-5", trigger: "request-error" },
			});
			expect(manager.getRestorableModels()).toEqual(["anthropic/claude-sonnet-4-5"]);
		});
	});
});
