import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { ModelRegistry } from "../../src/config/model-registry";
import { AgentSession } from "../../src/session/agent-session";
import type { AuthStorage } from "../../src/session/auth-storage";
import { SessionManager } from "../../src/session/session-manager";
import { FileSessionStorage } from "../../src/session/session-storage";
import { closeSessionIndex } from "../../src/session/session-index";
import { executeAcpBuiltinSlashCommand } from "../../src/slash-commands/acp-builtins";
import { executeBuiltinSlashCommand } from "../../src/slash-commands/builtin-registry";
import type { SlashCommandRuntime } from "../../src/slash-commands/types";
import type { InteractiveModeContext } from "../../src/modes/types";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

class MergeFailureStorage extends FileSessionStorage {
	failNext = false;
	override renameSync(source: string, target: string): void {
		if (this.failNext && source.includes(".tmp") && target.endsWith(".jsonl")) {
			this.failNext = false;
			throw new Error("injected compact merge failure");
		}
		super.renameSync(source, target);
	}
}

describe("/compact-merge local command", () => {
	let directory: string;
	let session: AgentSession;
	let auth: AuthStorage;
	let previous: SettingsTestState;
	let output: string[];
	let storage: MergeFailureStorage;
	beforeEach(async () => {
		previous = beginSettingsTest();
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-compact-merge-command-"));
		setAgentDir(directory);
		auth = createInMemoryAuthStorage();
		output = [];
		storage = new MergeFailureStorage();
		const agent = new Agent({
			initialState: { model: getBundledModel("openai", "gpt-4.1")!, systemPrompt: ["Test"], tools: [] },
		});
		agent.streamFn = () => {
			throw new Error("compact-merge must not call a model");
		};
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.create(directory, path.join(directory, "sessions"), storage),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(auth, path.join(directory, "models.yml")),
		});
		for (let turn = 0; turn < 60; turn++) {
			session.sessionManager.appendMessage({ role: "user", content: `Request ${turn}`, timestamp: turn * 4 });
			const assistant = createAssistantMessage(
				`Answer ${turn}\n\n\`\`\`log\n${"old diagnostic line\n".repeat(180)}\`\`\``,
			);
			assistant.content.push({
				type: "toolCall",
				id: `call-${turn}`,
				name: "bash",
				arguments: { command: "echo example" },
			});
			assistant.stopReason = "toolUse";
			session.sessionManager.appendMessage(assistant);
			session.sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: `call-${turn}`,
				toolName: "bash",
				content: [{ type: "text", text: "tool output line\n".repeat(300) }],
				isError: false,
				timestamp: turn * 4 + 2,
			});
		}
		session.sessionManager.appendMessage({
			role: "user",
			content: "LATEST USER REQUEST MUST REMAIN",
			timestamp: 1000,
		});
		session.agent.replaceMessages(session.sessionManager.buildSessionContext().messages);
		await session.sessionManager.ensureOnDisk();
		await session.sessionManager.flush();
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		auth?.close();
		closeSessionIndex();
		closeModelCache();
		restoreSettingsTestState(previous);
		await fs.rm(directory, { recursive: true, force: true });
	});
	function runtime(): SlashCommandRuntime {
		return {
			session,
			sessionManager: session.sessionManager,
			settings: session.settings,
			cwd: directory,
			output: async text => {
				output.push(text);
			},
		} as SlashCommandRuntime;
	}
	it("packs via ACP without model calls and preserves original entries on disk", async () => {
		const originalIds = session.sessionManager.getEntries().map(entry => entry.id);
		const before = session.messages.length;
		const result = await executeAcpBuiltinSlashCommand("/compact-merge 40", runtime());
		expect(result).toEqual({ consumed: true });
		expect(session.messages.length).toBeLessThan(before);
		expect(session.messages.length).toBeLessThanOrEqual(40);
		expect(session.messages.at(-1)?.role).toBe("user");
		expect(JSON.stringify(session.messages.at(-1))).toContain("LATEST USER REQUEST MUST REMAIN");
		for (const id of originalIds) expect(session.sessionManager.getEntry(id)).toBeDefined();
		const reopened = await SessionManager.open(session.sessionFile!);
		try {
			expect(reopened.buildSessionContext().messages).toEqual(session.sessionManager.buildSessionContext().messages);
		} finally {
			await reopened.close();
		}
	});
	it("rejects invalid targets before changing persisted history", async () => {
		const before = await Bun.file(session.sessionFile!).text();
		for (const arg of ["3", "10.5", "ten", "20 extra", "-1"]) {
			expect(await executeAcpBuiltinSlashCommand(`/compact-merge ${arg}`, runtime())).toEqual({
				consumed: true,
				failed: true,
			});
			expect(await Bun.file(session.sessionFile!).text()).toBe(before);
		}
	});
	it("keeps live and persisted history unchanged when the merge cannot publish", async () => {
		const file = session.sessionFile!;
		const before = await Bun.file(file).text();
		const messages = structuredClone(session.messages);
		const leaf = session.sessionManager.getLeafId();
		storage.failNext = true;
		await expect(session.compactMerge(40)).rejects.toThrow("injected compact merge failure");
		expect(await Bun.file(file).text()).toBe(before);
		expect(session.messages).toEqual(messages);
		expect(session.sessionManager.getLeafId()).toBe(leaf);
		expect((await session.compactMerge(40)).changed).toBe(true);
	});
	it("does not change messages or parents on an inactive sibling branch", async () => {
		const manager = session.sessionManager;
		const leaf = manager.getLeafId()!;
		const first = manager.getBranch().find(entry => entry.type === "message")!;
		manager.branch(first.id);
		const sibling = manager.appendMessage({ role: "user", content: "INACTIVE BRANCH", timestamp: 1001 });
		const original = structuredClone(manager.getEntry(sibling));
		manager.branch(leaf);
		await manager.flush();
		await session.compactMerge(40);
		expect(manager.getEntry(sibling)).toEqual(original);
		expect(manager.getBranch(sibling).at(-1)).toEqual(original);
	});
	it("refreshes the TUI after the local packing transaction", async () => {
		let renderedCount = 0;
		let renderedMessages = 0;
		const errors: string[] = [];
		const ctx = {
			session,
			sessionManager: session.sessionManager,
			editor: { setText: () => {} },
			renderInitialMessages: async () => {
				renderedCount++;
				renderedMessages = session.messages.length;
			},
			showStatus: (text: string) => output.push(text),
			showError: (text: string) => errors.push(text),
			ui: { requestRender: () => {} },
		} as unknown as InteractiveModeContext;
		expect(await executeBuiltinSlashCommand("/compact-merge 40", { ctx })).toBe(true);
		expect(errors).toEqual([]);
		expect(renderedCount).toBe(1);
		expect(renderedMessages).toBeLessThanOrEqual(40);
	});
});
