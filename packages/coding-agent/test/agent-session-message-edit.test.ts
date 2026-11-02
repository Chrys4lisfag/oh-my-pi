import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { AgentSession } from "../src/session/agent-session";
import type { AuthStorage } from "../src/session/auth-storage";
import { MessageEditDocumentError } from "../src/session/session-edit-codec";
import { SessionManager } from "../src/session/session-manager";
import { closeSessionIndex } from "../src/session/session-index";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { FileSessionStorage } from "../src/session/session-storage";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

class FailOnceStorage extends FileSessionStorage {
	failNext = false;
	override renameSync(source: string, target: string): void {
		if (this.failNext && source.includes(".tmp") && target.endsWith(".jsonl")) {
			this.failNext = false;
			throw new Error("injected publish failure");
		}
		super.renameSync(source, target);
	}
}

describe("AgentSession message editing", () => {
	let directory: string;
	let session: AgentSession;
	let auth: AuthStorage;
	let storage: FailOnceStorage;
	let settingsState: SettingsTestState | undefined;

	beforeEach(async () => {
		settingsState = beginSettingsTest();
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-message-edit-"));
		setAgentDir(directory);
		auth = createInMemoryAuthStorage();
		storage = new FailOnceStorage();
		const agent = new Agent({
			initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
		});
		session = new AgentSession({
			agent,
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

	async function seed() {
		const manager = session.sessionManager;
		const user = manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
		const assistant = manager.appendMessage(createAssistantMessage("reply"));
		manager.branch(user);
		const leaf = manager.appendMessage({ role: "user", content: "other branch", timestamp: 2 });
		session.agent.replaceMessages(manager.buildSessionContext().messages);
		await manager.ensureOnDisk();
		await manager.flush();
		return { manager, user, assistant, leaf, file: manager.getSessionFile()! };
	}

	it("updates memory and reopened storage without changing ids, links or active branch", async () => {
		const { manager, user, assistant, leaf, file } = await seed();
		const links = manager.getEntries().map(entry => [entry.id, entry.parentId]);
		expect(await session.commitMessageEdit(session.beginMessageEdit(user), "# Changed\n\nBody")).toBe(true);
		expect(session.messages.some(message => message.role === "user" && message.content === "# Changed\n\nBody")).toBe(
			true,
		);
		expect(await session.commitMessageEdit(session.beginMessageEdit(assistant), "inactive reply")).toBe(true);
		expect(manager.getLeafId()).toBe(leaf);
		expect(manager.getEntries().map(entry => [entry.id, entry.parentId])).toEqual(links);
		expect(session.messages.some(message => message.role === "assistant")).toBe(false);
		const reopened = await SessionManager.open(file);
		try {
			expect(reopened.getEntry(user)).toEqual(manager.getEntry(user));
			expect(reopened.getEntry(assistant)).toEqual(manager.getEntry(assistant));
			expect(reopened.getLeafId()).toBe(leaf);
		} finally {
			await reopened.close();
		}
	});

	it("preserves attachments, tool identity, custom metadata and usage", async () => {
		const { manager } = await seed();
		const content = [
			{ type: "text" as const, text: "tool output" },
			{ type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" },
		];
		const tool = manager.appendMessage({
			role: "toolResult",
			toolCallId: "call",
			toolName: "read",
			content,
			isError: true,
			details: { private: 1 },
			timestamp: 3,
		});
		const custom = manager.appendCustomMessageEntry("notice", "original", true, { private: 2 });
		const assistantMessage = createAssistantMessage("assistant");
		assistantMessage.responseId = "old-response";
		assistantMessage.content = [{ type: "text", text: "assistant", textSignature: "old-text" }];
		assistantMessage.content.unshift({ type: "thinking", thinking: "reason", thinkingSignature: "stale-signature" });
		const assistant = manager.appendMessage(assistantMessage);
		await manager.flush();
		const snapshot = session.beginMessageEdit(tool);
		expect(await session.commitMessageEdit(snapshot, snapshot.document.replace("tool output", "edited output"))).toBe(
			true,
		);
		const edited = manager.getEntry(tool);
		expect(edited?.type === "message" && edited.message).toEqual({
			role: "toolResult",
			toolCallId: "call",
			toolName: "read",
			content: [{ type: "text", text: "edited output" }, content[1]],
			isError: true,
			details: { private: 1 },
			timestamp: 3,
		});
		expect(await session.commitMessageEdit(session.beginMessageEdit(custom), "custom edited")).toBe(true);
		expect(manager.getEntry(custom)).toMatchObject({
			type: "custom_message",
			customType: "notice",
			display: true,
			details: { private: 2 },
			content: "custom edited",
		});
		const assistantSnapshot = session.beginMessageEdit(assistant);
		await session.commitMessageEdit(assistantSnapshot, assistantSnapshot.document.replace("assistant", "changed"));
		expect(manager.getEntry(assistant)).toMatchObject({
			message: {
				usage: assistantMessage.usage,
				content: [
					{ type: "thinking", thinking: "reason" },
					{ type: "text", text: "changed" },
				],
			},
		});
		const changed = manager.getEntry(assistant);
		if (changed?.type !== "message" || changed.message.role !== "assistant") throw new Error("Missing assistant");
		expect(changed.message.responseId).toBeUndefined();
		expect(changed.message.content[0]).toMatchObject({ thinkingSignature: undefined });
		expect(changed.message.content[1]).toMatchObject({ textSignature: undefined });
	});

	it("leaves exact unchanged edits and invalid documents untouched", async () => {
		const { manager, user, file } = await seed();
		const before = await Bun.file(file).text();
		const rewrite = vi.spyOn(manager, "rewriteEntryAtomically");
		const snapshot = session.beginMessageEdit(user);
		expect(await session.commitMessageEdit(snapshot, snapshot.document)).toBe(false);
		expect(rewrite).not.toHaveBeenCalled();
		const multipart = manager.appendMessage({
			role: "user",
			content: [
				{ type: "text", text: "hello" },
				{ type: "text", text: "world" },
			],
			timestamp: 3,
		});
		await manager.flush();
		const original = await Bun.file(file).text();
		const multiSnapshot = session.beginMessageEdit(multipart);
		await expect(session.commitMessageEdit(multiSnapshot, "broken: [")).rejects.toBeInstanceOf(
			MessageEditDocumentError,
		);
		expect(await Bun.file(file).text()).toBe(original);
		expect(before).toContain("first");
		expect(await session.commitMessageEdit(multiSnapshot, multiSnapshot.document.replace("hello", "edited"))).toBe(
			true,
		);
	});

	it("rejects stale targets, foreign snapshots, busy queues and non-message entries", async () => {
		const { manager, user } = await seed();
		const snapshot = session.beginMessageEdit(user);
		await expect(session.commitMessageEdit({ ...snapshot }, "forged")).rejects.toThrow("stale");
		const entry = manager.getEntry(user);
		if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing user");
		entry.message.content = "external update";
		await expect(session.commitMessageEdit(snapshot, "stale")).rejects.toThrow("stale");
		const metadata = manager.appendCustomEntry("metadata", {});
		expect(() => session.beginMessageEdit(metadata)).toThrow("not an editable message");
		session.agent.steer({ role: "user", content: "queued", timestamp: 3 });
		expect(() => session.beginMessageEdit(user)).toThrow();
		session.agent.clearAllQueues();
	});

	it("rolls memory and durable storage back after failed persistence and permits retry", async () => {
		const { manager, user, file } = await seed();
		const originalEntry = structuredClone(manager.getEntry(user));
		const originalFile = await Bun.file(file).text();
		const snapshot = session.beginMessageEdit(user);
		storage.failNext = true;
		await expect(session.commitMessageEdit(snapshot, "failed update")).rejects.toThrow("injected publish failure");
		expect(manager.getEntry(user)).toEqual(originalEntry);
		expect(await Bun.file(file).text()).toBe(originalFile);
		expect(await session.commitMessageEdit(snapshot, "retry update")).toBe(true);
	});

	it("holds turn and session admission while persistence is pending", async () => {
		const { manager, user } = await seed();
		const snapshot = session.beginMessageEdit(user);
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const flush = manager.flush.bind(manager);
		const pendingFlush = vi.spyOn(manager, "flush").mockImplementationOnce(async () => {
			entered.resolve();
			await resume.promise;
			await flush();
		});
		const commit = session.commitMessageEdit(snapshot, "changed");
		await entered.promise;
		await expect(session.prompt("must not start")).rejects.toThrow();
		expect(() => session.beginMessageEdit(user)).toThrow();
		resume.resolve();
		await expect(commit).resolves.toBe(true);
		pendingFlush.mockRestore();
	});

	it("refuses mutation if user work becomes busy during the pre-edit flush", async () => {
		const { manager, user, file } = await seed();
		const before = await Bun.file(file).text();
		const snapshot = session.beginMessageEdit(user);
		const flush = manager.flush.bind(manager);
		const pendingFlush = vi.spyOn(manager, "flush").mockImplementationOnce(async () => {
			session.agent.steer({ role: "user", content: "queued while flushing", timestamp: 3 });
			await flush();
		});
		await expect(session.commitMessageEdit(snapshot, "not saved")).rejects.toThrow();
		expect(await Bun.file(file).text()).toBe(before);
		session.agent.clearAllQueues();
		pendingFlush.mockRestore();
	});

	it("retains foreign journal appends when the atomic writer detects a conflict", async () => {
		const { manager, user, leaf, file } = await seed();
		const snapshot = session.beginMessageEdit(user);
		const foreignId = "foreign-message";
		await fs.appendFile(
			file,
			`${JSON.stringify({ type: "message", id: foreignId, parentId: leaf, timestamp: new Date().toISOString(), message: { role: "user", content: "foreign append", timestamp: 3 } })}\n`,
		);
		await expect(session.commitMessageEdit(snapshot, "local edit")).resolves.toBe(true);
		expect(manager.getEntry(foreignId)).toMatchObject({ message: { content: "foreign append" } });
		const reopened = await SessionManager.open(manager.getSessionFile()!);
		try {
			expect(reopened.getEntry(foreignId)).toMatchObject({ message: { content: "foreign append" } });
			expect(reopened.getEntry(user)).toMatchObject({ message: { content: "local edit" } });
		} finally {
			await reopened.close();
		}
	});

	it("rejects a snapshot after switching manager identity", async () => {
		const { manager, user } = await seed();
		const snapshot = session.beginMessageEdit(user);
		await manager.newSession();
		await expect(session.commitMessageEdit(snapshot, "wrong session")).rejects.toThrow("stale");
	});
});
