import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { AgentSession } from "../src/session/agent-session";
import type { AuthStorage } from "../src/session/auth-storage";
import { closeSessionIndex } from "../src/session/session-index";
import { SessionManager } from "../src/session/session-manager";
import { FileSessionStorage } from "../src/session/session-storage";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

class DeleteFailureStorage extends FileSessionStorage {
	failNext = false;
	override renameSync(source: string, target: string): void {
		if (this.failNext && source.includes(".tmp") && target.endsWith(".jsonl")) {
			this.failNext = false;
			throw new Error("injected deletion publish failure");
		}
		super.renameSync(source, target);
	}
}

describe("AgentSession selected message deletion", () => {
	let directory: string;
	let session: AgentSession;
	let auth: AuthStorage;
	let storage: DeleteFailureStorage;
	let settingsState: SettingsTestState | undefined;

	beforeEach(async () => {
		settingsState = beginSettingsTest();
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-message-delete-"));
		setAgentDir(directory);
		auth = createInMemoryAuthStorage();
		storage = new DeleteFailureStorage();
		session = new AgentSession({
			agent: new Agent({
				initialState: {
					model: getBundledModel("anthropic", "claude-sonnet-4-5")!,
					systemPrompt: ["Test"],
					tools: [],
				},
			}),
			sessionManager: SessionManager.create(directory, path.join(directory, "sessions"), storage),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(auth, path.join(directory, "models.yml")),
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		try {
			await session?.dispose();
		} finally {
			auth?.close();
			closeSessionIndex();
			closeModelCache();
			restoreSettingsTestState(settingsState);
			await fs.rm(directory, { recursive: true, force: true });
		}
	});

	async function persist() {
		const manager = session.sessionManager;
		session.agent.replaceMessages(manager.buildSessionContext().messages);
		await manager.ensureOnDisk();
		await manager.flush();
		return manager.getSessionFile()!;
	}

	function toolResult(callId = "call") {
		return {
			role: "toolResult" as const,
			toolCallId: callId,
			toolName: "read",
			content: [{ type: "text" as const, text: "result" }],
			isError: false,
			timestamp: 2,
		};
	}

	function toolAssistant() {
		const message = createAssistantMessage("keep this text");
		message.responseId = "old-response";
		message.content = [
			{ type: "text", text: "keep this text", textSignature: "old-signature" },
			{ type: "toolCall", id: "call", name: "read", arguments: {}, thoughtSignature: "old-thought" },
		];
		message.stopReason = "toolUse";
		return message;
	}

	it("deletes a root while preserving both branches, descendants, ids and the active leaf on reopen", async () => {
		const manager = session.sessionManager;
		const root = manager.appendMessage({ role: "user", content: "root", timestamp: 1 });
		const reply = createAssistantMessage("first branch");
		reply.responseId = "old-response";
		reply.content = [
			{ type: "thinking", thinking: "reason", thinkingSignature: "old-thinking" },
			{ type: "text", text: "first branch", textSignature: "old-text" },
		];
		const first = manager.appendMessage(reply);
		const descendant = manager.appendMessage({ role: "user", content: "later", timestamp: 2 });
		manager.branch(root);
		const second = manager.appendMessage(createAssistantMessage("second branch"));
		const file = await persist();
		const snapshot = session.beginMessageDelete(root);
		expect(snapshot.preview).toBe("root");
		expect(Object.isFrozen(snapshot)).toBe(true);
		expect(await session.commitMessageDelete(snapshot)).toEqual({ selectedEntryId: second });
		expect(manager.getEntry(root)).toBeUndefined();
		expect(manager.getEntry(first)?.parentId).toBeNull();
		expect(manager.getEntry(second)?.parentId).toBeNull();
		expect(manager.getEntry(descendant)?.parentId).toBe(first);
		const changed = manager.getEntry(first);
		if (changed?.type !== "message" || changed.message.role !== "assistant") throw new Error("missing assistant");
		expect(changed.message.responseId).toBeUndefined();
		expect(changed.message.content).toEqual([
			{ type: "thinking", thinking: "reason", thinkingSignature: undefined, itemId: undefined },
			{ type: "text", text: "first branch", textSignature: undefined },
		]);
		expect(session.messages.some(message => message.role === "user" && message.content === "root")).toBe(false);
		const reopened = await SessionManager.open(file);
		try {
			expect(reopened.getEntries()).toEqual(manager.getEntries());
			expect(reopened.getLeafId()).toBe(second);
		} finally {
			await reopened.close();
		}
	});

	it("preserves a selected older active branch when deleting a physically later inactive leaf", async () => {
		const manager = session.sessionManager;
		const root = manager.appendMessage({ role: "user", content: "root", timestamp: 1 });
		const active = manager.appendMessage(createAssistantMessage("active"));
		manager.branch(root);
		const inactive = manager.appendMessage(createAssistantMessage("inactive"));
		manager.branch(active);
		const file = await persist();
		await session.commitMessageDelete(session.beginMessageDelete(inactive));
		const reopened = await SessionManager.open(file);
		try {
			expect(reopened.getLeafId()).toBe(active);
		} finally {
			await reopened.close();
		}
	});

	it("deletes a custom leaf and then the sole root to an empty session", async () => {
		const manager = session.sessionManager;
		const root = manager.appendMessage({ role: "user", content: "root", timestamp: 1 });
		const custom = manager.appendCustomMessageEntry("notice", "notice", true);
		const file = await persist();
		expect(await session.commitMessageDelete(session.beginMessageDelete(custom))).toEqual({ selectedEntryId: root });
		expect(await session.commitMessageDelete(session.beginMessageDelete(root))).toEqual({ selectedEntryId: null });
		expect(manager.getEntries()).toEqual([]);
		expect(session.messages).toEqual([]);
		const reopened = await SessionManager.open(file);
		try {
			expect(reopened.getLeafId()).toBeNull();
			expect(reopened.getEntries()).toEqual([]);
		} finally {
			await reopened.close();
		}
	});

	it("removes associated labels/bookmarks and repairs captured off-branch active leaves", async () => {
		const manager = session.sessionManager;
		const root = manager.appendMessage({ role: "user", content: "root", timestamp: 1 });
		const target = manager.appendMessage(createAssistantMessage("target"));
		const label = manager.appendLabelChange(target, "bookmark");
		manager.branch(target);
		const offBranch = manager.appendMessageToBranch({ role: "user", content: "off branch", timestamp: 3 }, root);
		await persist();
		const snapshot = session.beginMessageDelete(target);
		expect(snapshot.description).toContain("label/bookmark");
		await session.commitMessageDelete(snapshot);
		expect(manager.getEntry(label)).toBeUndefined();
		expect(manager.getLabel(target)).toBeUndefined();
		expect(manager.getEntry(offBranch)?.activeLeafId).toBe(root);
		expect(manager.getLeafId()).toBe(root);
	});

	it("describes and removes a tool assistant's results across branches but retains unrelated descendants", async () => {
		const manager = session.sessionManager;
		const root = manager.appendMessage({ role: "user", content: "root", timestamp: 1 });
		const owner = manager.appendMessage(toolAssistant());
		const first = manager.appendMessage(toolResult());
		const later = manager.appendMessage(createAssistantMessage("later"));
		manager.branch(owner);
		const second = manager.appendMessage(toolResult());
		const leaf = manager.appendMessage({ role: "user", content: "still here", timestamp: 3 });
		await persist();
		const snapshot = session.beginMessageDelete(owner);
		expect(snapshot.description).toContain("2 linked tool-result");
		expect(snapshot.affectedEntryIds).toEqual([owner, first, second, later]);
		await session.commitMessageDelete(snapshot);
		for (const id of [owner, first, second]) expect(manager.getEntry(id)).toBeUndefined();
		expect(manager.getEntry(later)?.parentId).toBe(root);
		expect(manager.getEntry(leaf)?.parentId).toBe(root);
		expect(manager.getLeafId()).toBe(leaf);
	});

	it("deleting a result strips its call and sibling results, sanitizing the retained assistant", async () => {
		const manager = session.sessionManager;
		const owner = manager.appendMessage(toolAssistant());
		const first = manager.appendMessage(toolResult());
		manager.branch(owner);
		const second = manager.appendMessage(toolResult());
		const later = manager.appendMessage({ role: "user", content: "later", timestamp: 3 });
		await persist();
		const snapshot = session.beginMessageDelete(first);
		expect(snapshot.description).toContain(`Remove tool call call from assistant message ${owner}`);
		expect(snapshot.description).toContain(second);
		await session.commitMessageDelete(snapshot);
		const entry = manager.getEntry(owner);
		if (entry?.type !== "message" || entry.message.role !== "assistant") throw new Error("missing owner");
		expect(entry.message.content).toEqual([{ type: "text", text: "keep this text", textSignature: undefined }]);
		expect(entry.message.responseId).toBeUndefined();
		expect(entry.message.stopReason).toBe("stop");
		expect(manager.getEntry(later)?.parentId).toBe(owner);
	});

	it("does not remove results for reused call IDs owned by another assistant", async () => {
		const manager = session.sessionManager;
		const first = manager.appendMessage(toolAssistant());
		manager.appendMessage(toolResult());
		const second = manager.appendMessage(toolAssistant());
		const retainedResult = manager.appendMessage(toolResult());
		await persist();
		await session.commitMessageDelete(session.beginMessageDelete(first));
		expect(manager.getEntry(second)).toBeDefined();
		expect(manager.getEntry(retainedResult)?.parentId).toBe(second);
	});

	it("describes and removes an assistant left empty by deleting its only tool result", async () => {
		const manager = session.sessionManager;
		const message = toolAssistant();
		message.content = message.content.filter(block => block.type === "toolCall");
		const owner = manager.appendMessage(message);
		const result = manager.appendMessage(toolResult());
		const later = manager.appendMessage({ role: "user", content: "retained", timestamp: 3 });
		await persist();
		const snapshot = session.beginMessageDelete(result);
		expect(snapshot.description).toContain(`now-empty assistant message ${owner}`);
		await session.commitMessageDelete(snapshot);
		expect(manager.getEntry(owner)).toBeUndefined();
		expect(manager.getEntry(result)).toBeUndefined();
		expect(manager.getEntry(later)?.parentId).toBeNull();
	});

	it("rejects referenced compaction anchors and non-message selections before confirmation", async () => {
		const manager = session.sessionManager;
		const root = manager.appendMessage({ role: "user", content: "root", timestamp: 1 });
		const compaction = manager.appendCompaction("summary", undefined, root, 100);
		expect(() => session.beginMessageDelete(root)).toThrow(`compaction ${compaction}`);
		expect(() => session.beginMessageDelete(compaction)).toThrow("not a deletable message");
	});

	it("rejects stale, forged, changed-branch and changed-session snapshots", async () => {
		const manager = session.sessionManager;
		const root = manager.appendMessage({ role: "user", content: "root", timestamp: 1 });
		const leaf = manager.appendMessage(createAssistantMessage("reply"));
		await persist();
		const snapshot = session.beginMessageDelete(root);
		await expect(session.commitMessageDelete({ ...snapshot })).rejects.toThrow("stale");
		manager.branch(root);
		await expect(session.commitMessageDelete(snapshot)).rejects.toThrow("stale");
		manager.branch(leaf);
		const next = session.beginMessageDelete(root);
		manager.appendMessage({ role: "user", content: "new descendant", timestamp: 3 });
		await expect(session.commitMessageDelete(next)).rejects.toThrow("stale");
		const last = session.beginMessageDelete(root);
		await manager.newSession();
		await expect(session.commitMessageDelete(last)).rejects.toThrow("stale");
	});

	it("rejects deletion after an unrelated retained message changes in place", async () => {
		const manager = session.sessionManager;
		const root = manager.appendMessage({ role: "user", content: "root", timestamp: 1 });
		const reply = manager.appendMessage(createAssistantMessage("original"));
		await persist();
		const snapshot = session.beginMessageDelete(root);
		const entry = manager.getEntry(reply);
		if (entry?.type !== "message" || entry.message.role !== "assistant") throw new Error("Missing reply");
		const text = entry.message.content[0];
		if (text?.type !== "text") throw new Error("Missing text");
		text.text = "concurrently changed";
		await expect(session.commitMessageDelete(snapshot)).rejects.toThrow("stale");
		expect(manager.getEntry(root)).toBeDefined();
		expect(text.text).toBe("concurrently changed");
	});

	it("rolls back memory, labels, links and file bytes on failure and permits retry", async () => {
		const manager = session.sessionManager;
		const root = manager.appendMessage({ role: "user", content: "root", timestamp: 1 });
		const leaf = manager.appendMessage(createAssistantMessage("reply"));
		manager.appendLabelChange(root, "bookmark");
		manager.branch(leaf);
		const file = await persist();
		const before = await Bun.file(file).text();
		const entries = structuredClone(manager.getEntries());
		const snapshot = session.beginMessageDelete(root);
		storage.failNext = true;
		await expect(session.commitMessageDelete(snapshot)).rejects.toThrow("injected deletion publish failure");
		expect(manager.getEntries()).toEqual(entries);
		expect(manager.getLeafId()).toBe(leaf);
		expect(manager.getLabel(root)).toBe("bookmark");
		expect(await Bun.file(file).text()).toBe(before);
		await expect(session.commitMessageDelete(snapshot)).resolves.toEqual({ selectedEntryId: leaf });
	});

	it("holds admission during persistence and rejects queued work before mutation", async () => {
		const manager = session.sessionManager;
		const root = manager.appendMessage({ role: "user", content: "root", timestamp: 1 });
		await persist();
		const snapshot = session.beginMessageDelete(root);
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const flush = manager.flush.bind(manager);
		vi.spyOn(manager, "flush").mockImplementationOnce(async () => {
			entered.resolve();
			await resume.promise;
			await flush();
		});
		const commit = session.commitMessageDelete(snapshot);
		await entered.promise;
		await expect(session.prompt("must not start")).rejects.toThrow();
		expect(() => session.beginMessageDelete(root)).toThrow();
		session.agent.steer({ role: "user", content: "queued", timestamp: 3 });
		resume.resolve();
		await expect(commit).rejects.toThrow();
		expect(manager.getEntry(root)).toBeDefined();
		session.agent.clearAllQueues();
	});
});
