import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../src/extensibility/extensions/runner";
import type { SessionCompactEvent } from "../src/extensibility/extensions/types";
import type { InteractiveModeContext } from "../src/modes/types";
import { AgentSession } from "../src/session/agent-session";
import type { AuthStorage } from "../src/session/auth-storage";
import { countCompactMergeMessages } from "../src/session/compact-merge";
import { closeSessionIndex } from "../src/session/session-index";
import { SessionManager } from "../src/session/session-manager";
import { FileSessionStorage } from "../src/session/session-storage";
import { executeBuiltinSlashCommand } from "../src/slash-commands/builtin-registry";
import { EventBus } from "../src/utils/event-bus";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

class MergeLifecycleStorage extends FileSessionStorage {
	failNext = false;
	override renameSync(source: string, target: string): void {
		if (this.failNext && source.includes(".tmp") && target.endsWith(".jsonl")) {
			this.failNext = false;
			throw new Error("injected lifecycle append failure");
		}
		super.renameSync(source, target);
	}
}

function snapshots(messages: AgentMessage[]): AgentMessage[] {
	return messages.filter(message => message.role === "custom" && message.customType === "eval-state-context");
}

describe("committed compaction lifecycle", () => {
	let directory: string;
	let previous: SettingsTestState;
	let auth: AuthStorage;
	let session: AgentSession;
	let runner: ExtensionRunner;
	let storage: MergeLifecycleStorage;
	let events: SessionCompactEvent[];
	let observations: { active: boolean; durable: boolean; memoryMatches: boolean; snapshots: number }[];
	let extensionErrors: string[];
	let appendNote: boolean;
	let throwHook: boolean;
	let modelCalls: number;

	beforeEach(async () => {
		previous = beginSettingsTest();
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-compact-merge-lifecycle-"));
		setAgentDir(directory);
		auth = createInMemoryAuthStorage();
		storage = new MergeLifecycleStorage();
		events = [];
		observations = [];
		extensionErrors = [];
		appendNote = false;
		throwHook = false;
		modelCalls = 0;
		const manager = SessionManager.create(directory, path.join(directory, "sessions"), storage);
		const settings = Settings.isolated({ "compaction.enabled": false, "compaction.keepRecentTokens": 1 });
		const registry = new ModelRegistry(auth, path.join(directory, "models.yml"));
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("session_before_compact", event => ({
					compaction: {
						summary: "Earlier work was compacted by the test extension.",
						firstKeptEntryId: event.preparation.firstKeptEntryId,
						tokensBefore: event.preparation.tokensBefore,
						details: {},
					},
				}));
				pi.on("session_compact", async (event, ctx) => {
					events.push(event);
					const saved = (await Bun.file(session.sessionFile!).text())
						.trim()
						.split("\n")
						.map(line => JSON.parse(line) as { id?: string });
					const branch = ctx.sessionManager.getBranch();
					const boundary = branch.findIndex(entry => entry.id === event.compactionEntry.id);
					const freshSnapshots = branch
						.slice(boundary + 1)
						.filter(
							entry =>
								entry.type === "message" &&
								entry.message.role === "custom" &&
								entry.message.customType === "eval-state-context",
						);
					observations.push({
						active: boundary >= 0,
						durable:
							saved.some(entry => entry.id === event.compactionEntry.id) &&
							freshSnapshots.every(snapshot => saved.some(entry => entry.id === snapshot.id)),
						memoryMatches: Bun.deepEquals(session.messages, manager.buildSessionContext().messages),
						snapshots: freshSnapshots.length,
					});
					if (appendNote) {
						await session.sendCustomMessage({
							customType: "compact-merge-hook-note",
							content: "Committed context observed by extension",
							display: false,
						});
					}
					if (throwHook) throw new Error("post-commit lifecycle hook failure");
				});
			},
			directory,
			new EventBus(),
			runtime,
			"compact-merge-lifecycle",
		);
		runner = new ExtensionRunner([extension], runtime, directory, manager, registry);
		runner.onError(error => extensionErrors.push(error.error));
		for (let turn = 0; turn < 60; turn++) {
			manager.appendMessage({ role: "user", content: `Request ${turn}`, timestamp: turn * 4 });
			const assistant = createAssistantMessage(
				`Answer ${turn}\n\n\`\`\`log\n${"old diagnostic line\n".repeat(180)}\`\`\``,
			);
			assistant.content.push({ type: "toolCall", id: `call-${turn}`, name: "eval", arguments: { code: "1+1" } });
			assistant.stopReason = "toolUse";
			manager.appendMessage(assistant);
			manager.appendMessage({
				role: "toolResult",
				toolCallId: `call-${turn}`,
				toolName: "eval",
				content: [{ type: "text", text: "tool output line\n".repeat(300) }],
				isError: false,
				timestamp: turn * 4 + 2,
			});
		}
		manager.appendMessage({ role: "user", content: "LATEST USER REQUEST", timestamp: 1000 });
		const agent = new Agent({
			initialState: {
				model: getBundledModel("openai", "gpt-4.1")!,
				systemPrompt: ["Test"],
				tools: [],
				messages: manager.buildSessionContext().messages,
			},
			streamFn: () => {
				modelCalls++;
				throw new Error("lifecycle regressions must not call a model");
			},
		});
		session = new AgentSession({
			agent,
			sessionManager: manager,
			settings,
			modelRegistry: registry,
			extensionRunner: runner,
			evalToolSession: {
				cwd: directory,
				hasUI: false,
				settings,
				getSessionFile: () => manager.getSessionFile() ?? null,
				getSessionSpawns: () => null,
				getEvalSessionId: () => "compact-merge-lifecycle",
			},
		});
		await manager.ensureOnDisk();
		await manager.flush();
	});

	afterEach(async () => {
		await session?.dispose();
		auth?.close();
		closeSessionIndex();
		closeModelCache();
		restoreSettingsTestState(previous);
		await fs.rm(directory, { recursive: true, force: true });
	});

	it("publishes boundary and eval snapshot before the hook, allowing awaited notes and truthful counts", async () => {
		appendNote = true;
		const result = await session.compactMerge(40);
		expect(result.changed).toBe(true);
		expect(events).toHaveLength(1);
		expect(events[0].fromExtension).toBe(false);
		expect(observations).toEqual([{ active: true, durable: true, memoryMatches: true, snapshots: 1 }]);
		expect(extensionErrors).toEqual([]);
		expect(session.messages.at(-1)).toMatchObject({ role: "custom", customType: "compact-merge-hook-note" });
		expect(result.afterMessages).toBe(countCompactMergeMessages(session.messages, 1));
		const tokenizer = new Tokenizer(session.model);
		expect(result.tokensAfter).toBe(tokenizer.countMessages(session.messages) + tokenizer.countTokens(["Test"]));
		await session.sessionManager.flush();
		const reopened = await SessionManager.open(session.sessionFile!);
		try {
			// Custom-note delivery and journal append stamp their clocks independently.
			expect(reopened.buildSessionContext().messages.map(({ timestamp: _time, ...message }) => message)).toEqual(
				session.messages.map(({ timestamp: _time, ...message }) => message),
			);
			expect(snapshots(reopened.buildSessionContext().messages)).toEqual(snapshots(session.messages));
		} finally {
			await reopened.close();
		}
		expect(modelCalls).toBe(0);
	});

	it("uses the same refresh and eval snapshot lifecycle for ordinary extension compaction", async () => {
		await session.compact();
		expect(events).toHaveLength(1);
		expect(events[0].fromExtension).toBe(true);
		expect(observations[0]).toMatchObject({ active: true, memoryMatches: true, snapshots: 1 });
		expect(extensionErrors).toEqual([]);
		expect(snapshots(session.messages).length).toBeGreaterThanOrEqual(1);
		expect(modelCalls).toBe(0);
	});

	it("never emits completion or publishes an eval snapshot when atomic append fails", async () => {
		const before = await Bun.file(session.sessionFile!).text();
		const messages = structuredClone(session.messages);
		const leaf = session.sessionManager.getLeafId();
		storage.failNext = true;
		await expect(session.compactMerge(40)).rejects.toThrow("injected lifecycle append failure");
		expect(events).toEqual([]);
		expect(session.messages).toEqual(messages);
		expect(session.sessionManager.getLeafId()).toBe(leaf);
		expect(await Bun.file(session.sessionFile!).text()).toBe(before);
		expect((await session.compactMerge(40)).changed).toBe(true);
		expect(events).toHaveLength(1);
		expect(modelCalls).toBe(0);
	});

	it("isolates ordinary extension hook failures after the durable commit", async () => {
		throwHook = true;
		expect((await session.compactMerge(40)).changed).toBe(true);
		expect(extensionErrors).toEqual(["post-commit lifecycle hook failure"]);
		expect(events).toHaveLength(1);
		expect(observations).toEqual([{ active: true, durable: true, memoryMatches: true, snapshots: 1 }]);
		expect(session.messages[0]?.role).toBe("compactionSummary");
		expect(modelCalls).toBe(0);
	});

	it("refreshes committed TUI context when extension error delivery rejects after publication", async () => {
		throwHook = true;
		runner.onError(error => {
			throw new Error(error.error);
		});
		const errors: string[] = [];
		const statuses: string[] = [];
		const rendered: AgentMessage[][] = [];
		const ctx = {
			session,
			sessionManager: session.sessionManager,
			editor: { setText: () => {} },
			renderInitialMessages: async () => {
				rendered.push(structuredClone(session.messages));
			},
			showStatus: (text: string) => statuses.push(text),
			showError: (text: string) => errors.push(text),
			ui: { requestRender: () => {} },
		} as unknown as InteractiveModeContext;
		expect(await executeBuiltinSlashCommand("/compact-merge 40", { ctx })).toBe(true);
		expect(errors).toHaveLength(1);
		expect(errors[0]).toContain("post-commit lifecycle hook failure");
		expect(statuses).toEqual([]);
		expect(rendered).toEqual([session.messages]);
		expect(events).toHaveLength(1);
		expect(observations).toEqual([{ active: true, durable: true, memoryMatches: true, snapshots: 1 }]);
		expect(session.isSessionTransitioning).toBe(false);
		expect(modelCalls).toBe(0);
	});
});
