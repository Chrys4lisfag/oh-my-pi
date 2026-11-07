import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import { Settings } from "../src/config/settings";
import { ModelRegistry } from "../src/config/model-registry";
import { AgentSession, type AgentSessionEvent } from "../src/session/agent-session";
import type { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { closeSessionIndex } from "../src/session/session-index";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

const COUNT_ERROR =
	"413 Chat history exceeds the 800-message limit; compact the conversation and retry. (type=payload_too_large param=chat_history_too_large)";

describe("provider message-count limit fallback", () => {
	let root: string;
	let previous: SettingsTestState;
	let auth: AuthStorage;
	let session: AgentSession | undefined;
	beforeEach(async () => {
		previous = beginSettingsTest();
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-message-count-fallback-"));
		setAgentDir(root);
		auth = createInMemoryAuthStorage();
		for (const provider of ["anthropic", "openai", "google"]) auth.keys.setRuntime(provider, "test-key");
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		session = undefined;
		auth.close();
		closeSessionIndex();
		closeModelCache();
		restoreSettingsTestState(previous);
		await fs.rm(root, { recursive: true, force: true });
	});

	function setup(errors: readonly (string | undefined)[], fallback = true) {
		const models = [
			getBundledModel("anthropic", "claude-sonnet-4-5")!,
			getBundledModel("openai", "gpt-4o-mini")!,
			getBundledModel("google", "gemini-2.5-flash")!,
		];
		const selectors = models.map(model => `${model.provider}/${model.id}`);
		const requested: string[] = [];
		const events: AgentSessionEvent[] = [];
		const mock = createMockModel();
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: models[0], systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (model, context, options) => {
				const selector = `${model.provider}/${model.id}`;
				requested.push(selector);
				if (requested.length > models.length) throw new Error("Fallback visited a model more than once");
				const error = errors[selectors.indexOf(selector)];
				mock.push(error ? { throw: error } : { content: ["Recovered on a usable provider"] });
				return mock.stream(model, context, options);
			},
		});
		const settings = Settings.isolated({
			"retry.enabled": true,
			"retry.modelFallback": fallback,
			"retry.maxRetries": 1,
			"retry.baseDelayMs": 1,
			"retry.maxDelayMs": 1,
			"retry.fallbackChains": { default: selectors.slice(1) },
			"compaction.enabled": true,
			"compaction.asyncEnabled": false,
			"compaction.methodOrder": ["soft"],
			"features.unexpectedStopDetection": "none",
		});
		settings.setModelRole("default", selectors[0]);
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry: new ModelRegistry(auth, path.join(root, "models.yml")),
		});
		session.subscribe(event => events.push(event));
		return { session, requested, events, selectors };
	}

	it("continues past a count-limited fallback after the primary budget failure", async () => {
		const h = setup(["429 Budget has been exceeded", COUNT_ERROR, undefined]);
		await h.session.prompt("Continue work");
		await h.session.waitForIdle();
		expect(h.requested).toEqual(h.selectors);
		expect(h.session.getLastAssistantMessage()).toMatchObject({ stopReason: "stop" });
		expect(h.events.filter(event => event.type === "retry_fallback_applied")).toHaveLength(2);
		expect(h.events.filter(event => event.type === "notice" && event.message.includes("/compact-merge"))).toEqual([]);
		expect(h.events.filter(event => event.type === "auto_compaction_start")).toEqual([]);
	});

	it("walks all count-limited routes once and then preserves the terminal error and packing advice", async () => {
		const h = setup([COUNT_ERROR, COUNT_ERROR, COUNT_ERROR]);
		await h.session.prompt("Continue work");
		await h.session.waitForIdle();
		expect(h.requested).toEqual(h.selectors);
		expect(h.session.getLastAssistantMessage()).toMatchObject({ stopReason: "error", errorMessage: COUNT_ERROR });
		expect(
			h.events.filter(event => event.type === "notice" && event.message.includes("/compact-merge")),
		).toHaveLength(1);
		expect(h.events.filter(event => event.type === "auto_compaction_start")).toEqual([]);
	});

	it("honors disabled fallback instead of retrying the same count-limited route", async () => {
		const h = setup([COUNT_ERROR], false);
		await h.session.prompt("Continue work");
		await h.session.waitForIdle();
		expect(h.requested).toEqual([h.selectors[0]]);
		expect(h.session.getLastAssistantMessage()).toMatchObject({ stopReason: "error", errorMessage: COUNT_ERROR });
	});
});
