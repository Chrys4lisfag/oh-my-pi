import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { detectMessageCountLimit } from "@oh-my-pi/pi-coding-agent/session/compact-merge-types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

const MESSAGE_COUNT_ERROR =
	'413 {"error":{"code":"chat_history_too_large","message":"Chat history exceeds the 800-message limit. Reduce the number of messages and try again."}}';

function completedAssistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

describe("compact-merge message-count classification", () => {
	it.each([
		"413 Chat history exceeds 800-message limit. Reduce the number of messages and try again.",
		MESSAGE_COUNT_ERROR,
	])("detects the explicit count limit: %s", error => {
		expect(detectMessageCountLimit(error)).toEqual({ limit: 800 });
	});

	it("recognizes the count-limit code without inventing a numeric cap", () => {
		expect(detectMessageCountLimit('413 {"code":"chat_history_too_large"}')).toEqual({});
	});

	it.each([
		undefined,
		"",
		"prompt is too long: 250000 tokens > 200000 maximum",
		"This model's maximum context length is 200000 tokens. Your messages resulted in 250000 tokens.",
		"413 Request Entity Too Large",
		"413 Request body exceeds the maximum allowed size of 32 MB",
		"413 Image exceeds the maximum allowed size of 5 MB",
		"400 Too many images: at most 100 images are allowed",
		"400 Audio duration exceeds the 600-second limit",
	])("does not misclassify token, byte, or media failures: %s", error => {
		expect(detectMessageCountLimit(error)).toBeUndefined();
	});
});

describe("compact-merge session recovery", () => {
	let fixtureDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];
	const managers: SessionManager[] = [];

	beforeAll(async () => {
		fixtureDir = TempDir.createSync("@pi-compact-merge-recovery-");
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(fixtureDir.path(), "models.yml"));
	});

	afterEach(async () => {
		for (const session of sessions.splice(0)) {
			if (!session.isDisposed) await session.dispose();
		}
		for (const manager of managers.splice(0)) await manager.close();
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
		fixtureDir.removeSync();
	});

	function createSession(response: MockResponse, turns = 3, latestUser?: string) {
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected bundled Anthropic test model");
		const model = { ...bundled, contextWindow: 200_000, maxTokens: 32_768 };
		const mock = createMockModel({ responses: [response] });
		const manager = SessionManager.create(fixtureDir.path(), path.join(fixtureDir.path(), "sessions"));
		managers.push(manager);
		for (let index = 0; index < turns; index++) {
			manager.appendMessage({ role: "user", content: `Previous question ${index}`, timestamp: Date.now() });
			manager.appendMessage(completedAssistant(`Previous answer ${index}`));
		}
		if (latestUser !== undefined) {
			manager.appendMessage({ role: "user", content: latestUser, timestamp: Date.now() });
		}
		const agent = new Agent({
			getApiKey: requestedModel => modelRegistry.resolver(requestedModel, agent.sessionId),
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: manager.buildSessionContext().messages,
			},
			streamFn: mock.stream,
		});
		const settings = Settings.isolated({
			"compaction.enabled": true,
			"compaction.autoContinue": true,
			"compaction.asyncEnabled": false,
			"compaction.methodOrder": ["soft"],
			"compaction.keepRecentTokens": 4000,
			"retry.enabled": true,
			"retry.baseDelayMs": 1,
			"retry.maxDelayMs": 1,
			"retry.maxRetries": 1,
			"retry.modelFallback": false,
			"features.unexpectedStopDetection": "none",
		});
		settings.setModelRole("default", `${model.provider}/${model.id}`);
		const session = new AgentSession({ agent, sessionManager: manager, settings, modelRegistry });
		sessions.push(session);
		const events: AgentSessionEvent[] = [];
		session.subscribe(event => events.push(event));
		return { session, manager, mock, events };
	}

	it("preserves a provider count-limit error and recommends local packing without automatic LLM compaction", async () => {
		const compact = vi.spyOn(compactionModule, "compact").mockImplementation(async () => {
			throw new Error("Count-limit recovery must not call LLM compaction");
		});
		const { session, manager, mock, events } = createSession({ throw: MESSAGE_COUNT_ERROR });

		await session.prompt("Continue the conversation");
		await session.waitForIdle();
		await manager.flush();

		expect(mock.calls).toHaveLength(1);
		expect(compact).not.toHaveBeenCalled();
		expect(
			events.filter(event => event.type === "auto_compaction_start" || event.type === "auto_compaction_end"),
		).toHaveLength(0);
		const guidance = events.filter(event => event.type === "notice" && event.message.includes("/compact-merge"));
		expect(guidance).toHaveLength(1);
		expect(guidance[0]).toMatchObject({ type: "notice", level: "warning", source: "compaction" });
		if (guidance[0]?.type !== "notice") throw new Error("Expected a count-limit recovery notice");
		expect(guidance[0].message).toContain("800");
		expect(session.getLastAssistantMessage()).toMatchObject({
			stopReason: "error",
			errorMessage: MESSAGE_COUNT_ERROR,
		});
		expect(manager.getEntries()).toContainEqual(
			expect.objectContaining({
				type: "message",
				message: expect.objectContaining({
					role: "assistant",
					stopReason: "error",
					errorMessage: MESSAGE_COUNT_ERROR,
				}),
			}),
		);
		expect(manager.getEntries().some(entry => entry.type === "compaction")).toBe(false);
	});

	describe("print-mode local dispatch", () => {
		it("runs /compact-merge against the real session without streaming a model turn", async () => {
			const output: string[] = [];
			vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
				output.push(String(chunk));
				return true;
			});
			const { session, manager, mock } = createSession(
				{ throw: "A local compact-merge command must never reach the model" },
				30,
				"Preserve this newest user turn. ".repeat(4000),
			);
			await manager.ensureOnDisk();
			await manager.flush();
			const beforeMessages = session.state.messages.length;
			const compactMerge = vi.spyOn(session, "compactMerge");
			const prompt = vi.spyOn(session, "prompt");

			const exitCode = await runPrintMode(session, { mode: "text", messages: ["/compact-merge 40"] });

			expect(exitCode).toBe(0);
			expect(compactMerge).toHaveBeenCalledTimes(1);
			expect(compactMerge).toHaveBeenCalledWith(40);
			expect(prompt).not.toHaveBeenCalled();
			expect(mock.calls).toHaveLength(0);
			expect(output.join("")).toContain("Compact merge:");
			expect(output.join("")).toContain("target 40");
			expect(manager.buildSessionContext().messages.length).toBeLessThan(beforeMessages);
		});
	});
});
