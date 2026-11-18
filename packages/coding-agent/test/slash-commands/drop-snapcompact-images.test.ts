import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import { PRESERVE_KEY } from "@oh-my-pi/snapcompact";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { resetActiveSkillsForTests } from "../../src/extensibility/skills";
import { CommandController } from "../../src/modes/controllers/command-controller";
import { runPrintMode } from "../../src/modes/print-mode";
import type { InteractiveModeContext } from "../../src/modes/types";
import { AgentSession } from "../../src/session/agent-session";
import type { AuthStorage } from "../../src/session/auth-storage";
import { closeSessionIndex } from "../../src/session/session-index";
import { SessionManager } from "../../src/session/session-manager";
import { executeAcpBuiltinSlashCommand } from "../../src/slash-commands/acp-builtins";
import { executeBuiltinSlashCommand } from "../../src/slash-commands/builtin-registry";
import type { SlashCommandRuntime } from "../../src/slash-commands/types";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

const FRAME = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6Y9sAAAAASUVORK5CYII=";
const HEAD = "KEEP COMMAND HEAD";
const TAIL = "KEEP COMMAND TAIL";
const MIDDLE = "DROP COMMAND IMAGED MIDDLE";

describe("/shake snapcompact-images", () => {
	let directory: string;
	let previous: SettingsTestState;
	let auth: AuthStorage;
	let session: AgentSession;
	let compactionId: string;
	let modelCalls: number;
	let output: string[];

	beforeEach(async () => {
		previous = beginSettingsTest();
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-drop-snapcompact-command-"));
		setAgentDir(directory);
		auth = createInMemoryAuthStorage();
		output = [];
		modelCalls = 0;
		const manager = SessionManager.create(directory, path.join(directory, "sessions"));
		const kept = manager.appendMessage({ role: "user", content: "Kept user turn", timestamp: 1 });
		const archive = {
			frames: [{ data: FRAME, mimeType: "image/png", cols: 1, rows: 1, chars: 1 }],
			totalChars: 100,
			truncatedChars: 0,
			text: `${HEAD}\n${MIDDLE}\n${TAIL}`,
			textHead: HEAD,
			textTail: TAIL,
		};
		compactionId = manager.appendCompaction("Original image archive summary", undefined, kept, 1000, {
			method: "snapcompact",
			preserveData: {
				[PRESERVE_KEY]: {
					...archive,
					withoutThinking: { summary: "Cached variant", archive: structuredClone(archive) },
				},
			},
		});
		manager.appendMessage(createAssistantMessage("Kept assistant turn"));
		session = new AgentSession({
			agent: new Agent({
				initialState: {
					model: getBundledModel("openai", "gpt-4.1")!,
					systemPrompt: ["Test"],
					tools: [],
					messages: manager.buildSessionContext().messages,
				},
				streamFn: () => {
					modelCalls++;
					throw new Error("local snapcompact command must not call a model");
				},
			}),
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(auth, path.join(directory, "models.yml")),
		});
		await manager.ensureOnDisk();
		await manager.flush();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		try {
			await session?.dispose();
		} finally {
			auth?.close();
			closeSessionIndex();
			closeModelCache();
			resetActiveSkillsForTests();
			restoreSettingsTestState(previous);
			await fs.rm(directory, { recursive: true, force: true });
		}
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

	function expectDropped() {
		const entry = session.sessionManager.getEntry(compactionId);
		if (entry?.type !== "compaction") throw new Error("Expected original compaction ID");
		expect(entry.preserveData?.[PRESERVE_KEY]).toBeUndefined();
		const messages = JSON.stringify(session.messages);
		expect(messages).not.toContain(FRAME);
		expect(messages).not.toContain(MIDDLE);
		expect(messages).toContain(HEAD);
		expect(messages).toContain(TAIL);
		expect(messages).toMatch(/local:\/\/\d+\.log/);
		expect(modelCalls).toBe(0);
	}

	it("executes through ACP and reports frame variants, explicit data loss, and recovery", async () => {
		expect(await executeAcpBuiltinSlashCommand("/shake snapcompact-images", runtime())).toEqual({ consumed: true });
		expectDropped();
		const text = output.join("\n");
		expect(text).toContain("2 stored Snapcompact frames");
		expect(text).toContain("cached variants");
		expect(text).toContain("imaged middle");
		expect(text).toContain("no longer in active context");
		expect(text).toMatch(/local:\/\/\d+\.log/);
	});

	it("routes the TUI mode to the real controller and refreshes the visible transcript", async () => {
		const rebuildChatFromMessages = vi.fn();
		const invalidate = vi.fn();
		const requestRender = vi.fn();
		const setText = vi.fn();
		const showError = vi.fn();
		const showWarning = vi.fn();
		const ctx = {
			session,
			editor: { setText },
			rebuildChatFromMessages,
			statusLine: { invalidate },
			ui: { requestRender },
			showStatus: (text: string) => output.push(text),
			showError,
			showWarning,
		} as unknown as InteractiveModeContext;
		ctx.handleShakeCommand = mode => new CommandController(ctx).handleShakeCommand(mode);
		expect(await executeBuiltinSlashCommand("/shake snapcompact-images", { ctx })).toBe(true);
		expectDropped();
		expect(setText).toHaveBeenCalledWith("");
		expect(rebuildChatFromMessages).toHaveBeenCalledTimes(1);
		expect(invalidate).toHaveBeenCalledTimes(1);
		expect(requestRender).toHaveBeenCalledTimes(1);
		expect(showError).not.toHaveBeenCalled();
		expect(showWarning).not.toHaveBeenCalled();
		expect(output.join("\n")).toMatch(/local:\/\/\d+\.log/);
		output.length = 0;
		await ctx.handleShakeCommand("snapcompact-images");
		expect(output.join("\n")).toContain("No stored Snapcompact images found on this branch.");
	});

	it("reports a specific no-op without creating a second recovery artifact", async () => {
		await executeAcpBuiltinSlashCommand("/shake snapcompact-images", runtime());
		const file = session.sessionFile!;
		const before = await fs.readFile(file, "utf8");
		const save = vi.spyOn(session.sessionManager, "saveArtifact");
		output.length = 0;
		expect(await executeAcpBuiltinSlashCommand("/shake snapcompact-images", runtime())).toEqual({ consumed: true });
		expect(output.join("\n")).toContain("No stored Snapcompact images found on this branch.");
		expect(save).not.toHaveBeenCalled();
		expect(await fs.readFile(file, "utf8")).toBe(before);
	});

	it("rejects extra arguments without falling through to a prompt or changing the journal", async () => {
		const before = await fs.readFile(session.sessionFile!, "utf8");
		const shake = vi.spyOn(session, "shake");
		expect(await executeAcpBuiltinSlashCommand("/shake snapcompact-images extra", runtime())).toEqual({
			consumed: true,
			failed: true,
		});
		expect(shake).not.toHaveBeenCalled();
		expect(await fs.readFile(session.sessionFile!, "utf8")).toBe(before);
		expect(modelCalls).toBe(0);
	});

	it("runs in real print mode as a local command, persists removal, and never prompts the model", async () => {
		const file = session.sessionFile!;
		const prompt = vi.spyOn(session, "prompt");
		vi.spyOn(process.stderr, "write").mockImplementation((...args: unknown[]) => {
			const chunk = args[0];
			output.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString());
			const callback = args[args.length - 1];
			if (typeof callback === "function") (callback as (error?: Error | null) => void)(null);
			return true;
		});
		expect(await runPrintMode(session, { mode: "text", messages: ["/shake snapcompact-images"] })).toBe(0);
		expect(prompt).not.toHaveBeenCalled();
		expect(modelCalls).toBe(0);
		expect(output.join("\n")).toContain("2 stored Snapcompact frames");
		expect(output.join("\n")).toMatch(/local:\/\/\d+\.log/);
		const reopened = await SessionManager.open(file);
		try {
			const entry = reopened.getEntry(compactionId);
			if (entry?.type !== "compaction") throw new Error("Missing compaction after print mode");
			expect(entry.preserveData?.[PRESERVE_KEY]).toBeUndefined();
			const context = JSON.stringify(reopened.buildSessionContext().messages);
			expect(context).not.toContain(FRAME);
			expect(context).not.toContain(MIDDLE);
			expect(context).toContain(HEAD);
			expect(context).toContain(TAIL);
		} finally {
			await reopened.close();
		}
	});
});
