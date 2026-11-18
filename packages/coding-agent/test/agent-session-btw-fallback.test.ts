import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent, type StreamFn } from "@oh-my-pi/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AuthStorage } from "../src/session/auth-storage";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { AgentSession } from "../src/session/agent-session";
import { SessionManager } from "../src/session/session-manager";
import { runBtwTurn } from "../src/session/btw-turn";

const primary = getBundledModel("openai", "gpt-4o")!;
const fallback = getBundledModel("anthropic", "claude-sonnet-4-5")!;
function result(model: Model, error?: string): AssistantMessage {
	return {
		role: "assistant",
		content: error ? [] : [{ type: "text", text: "Recovered side answer" }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: error ? "error" : "stop",
		errorMessage: error,
		timestamp: Date.now(),
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}
function response(model: Model, error?: string, partial?: string) {
	const stream = createAssistantMessageEventStream();
	queueMicrotask(() => {
		const message = result(model, error);
		if (partial) {
			message.content = [{ type: "text", text: partial }];
			stream.push({ type: "text_delta", contentIndex: 0, delta: partial, partial: message });
		}
		if (error) stream.push({ type: "error", reason: "error", error: message });
		else {
			stream.push({ type: "text_delta", contentIndex: 0, delta: "Recovered side answer", partial: message });
			stream.push({ type: "done", reason: "stop", message });
		}
		stream.end();
	});
	return stream;
}

describe("BTW request-local fallback", () => {
	let dir: TempDir;
	let auth: AuthStorage;
	let registry: ModelRegistry;
	let session: AgentSession | undefined;
	beforeAll(async () => {
		dir = TempDir.createSync("@pi-btw-fallback-");
		auth = await AuthStorage.create(path.join(dir.path(), "auth.db"));
		auth.keys.setRuntime("openai", "test");
		auth.keys.setRuntime("anthropic", "test");
		registry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"));
	});
	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		registry.clearSuppressedSelectors();
	});
	afterAll(() => {
		auth.close();
		dir.removeSync();
	});
	function setup(stream: StreamFn, enabled = true) {
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": enabled,
			"retry.fallbackChains": { default: ["anthropic/claude-sonnet-4-5"] },
		});
		settings.setModelRole("default", "openai/gpt-4o");
		session = new AgentSession({
			agent: new Agent({
				initialState: {
					model: primary,
					systemPrompt: ["Coding assistant"],
					messages: [{ role: "user", content: "Main task", timestamp: 1 }],
					tools: [],
				},
			}),
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry: registry,
			sideStreamFn: stream,
		});
		return session;
	}
	function ask(s: AgentSession, signal = new AbortController().signal, onTextDelta = (text: string) => {}) {
		return runBtwTurn(s, { question: "What is 2 + 2?", conversationKey: "test-topic", onTextDelta, signal });
	}
	it("uses the next configured model after transport timeout without modifying the main turn", async () => {
		const attempts: string[] = [];
		const lineages: (string | undefined)[] = [];
		const s = setup((m, _c, o) => {
			attempts.push(m.id);
			lineages.push(o?.sessionId);
			return response(m, m.provider === primary.provider ? "Request timed out" : undefined);
		});
		const main = [...s.messages];
		const entries = [...s.sessionManager.getEntries()];
		const reply = await ask(s);
		expect(reply.replyText).toBe("Recovered side answer");
		expect(reply.assistantMessage.provider).toBe(fallback.provider);
		expect(attempts).toEqual([primary.id, fallback.id]);
		expect(s.model).toBe(primary);
		expect(s.messages).toEqual(main);
		// Side attempts journal their usage; the conversation itself is untouched.
		const conversation: unknown[] = s.sessionManager.getEntries().filter(entry => entry.type !== "model_usage");
		expect(conversation).toEqual(entries);
		expect(lineages[1]).not.toBe(lineages[0]);
	});
	it("does not route elsewhere when the caller cancels", async () => {
		const abort = new AbortController();
		const attempts: string[] = [];
		const s = setup(m => {
			attempts.push(m.id);
			abort.abort();
			return response(m, "Request timed out");
		});
		await expect(ask(s, abort.signal)).rejects.toThrow();
		expect(attempts).toEqual([primary.id]);
	});
	it("recovers a provider watchdog timeout marked aborted when the caller is not cancelled", async () => {
		const attempts: string[] = [];
		const s = setup(m => {
			attempts.push(m.id);
			if (m.provider !== "openai") return response(m);
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({
					type: "error",
					reason: "aborted",
					error: { ...result(m, "Stream timed out waiting for first event"), stopReason: "aborted" },
				});
				stream.end();
			});
			return stream;
		});
		expect((await ask(s)).replyText).toBe("Recovered side answer");
		expect(attempts).toEqual([primary.id, fallback.id]);
	});
	it("does not concatenate a partial answer with another model response", async () => {
		const attempts: string[] = [];
		const deltas: string[] = [];
		const s = setup(m => {
			attempts.push(m.id);
			return response(m, "Request timed out", "Partial answer");
		});
		await expect(
			ask(s, undefined, text => {
				deltas.push(text);
			}),
		).rejects.toThrow();
		expect(attempts).toEqual([primary.id]);
		expect(deltas).toEqual(["Partial answer"]);
	});
	it("respects disabled recovery", async () => {
		const attempts: string[] = [];
		const s = setup(m => {
			attempts.push(m.id);
			return response(m, "Request timed out");
		}, false);
		await expect(ask(s)).rejects.toThrow();
		expect(attempts).toEqual([primary.id]);
	});
	it("skips forbidden fallback providers without changing the main model", async () => {
		const attempts: string[] = [];
		const s = setup(m => {
			attempts.push(m.id);
			return response(m, "Request timed out");
		});
		await s.setForbiddenProviders(["anthropic"]);
		await expect(ask(s)).rejects.toThrow();
		expect(attempts).toEqual([primary.id]);
		expect(s.model).toBe(primary);
	});
	it("preserves the final provider error when the chain is exhausted", async () => {
		const attempts: string[] = [];
		const s = setup(m => {
			attempts.push(m.id);
			return response(m, m.provider === "openai" ? "Request timed out" : "503 service unavailable");
		});
		await expect(ask(s)).rejects.toThrow("503");
		expect(attempts).toEqual([primary.id, fallback.id]);
		expect(s.model).toBe(primary);
	});
	it("does not fall back when the output consumer throws", async () => {
		const attempts: string[] = [];
		const s = setup(m => {
			attempts.push(m.id);
			return response(m);
		});
		await expect(
			ask(s, undefined, () => {
				throw Error("Delivery unavailable");
			}),
		).rejects.toThrow("Delivery unavailable");
		expect(attempts).toEqual([primary.id]);
	});
});
