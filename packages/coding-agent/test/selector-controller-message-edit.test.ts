import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { Container } from "@oh-my-pi/pi-tui";
import { KeybindingsManager } from "@oh-my-pi/pi-tui/app-keybindings";
import { getKeybindings, setKeybindings } from "@oh-my-pi/pi-tui/keybindings";
import { TreeSelectorComponent } from "@oh-my-pi/pi-tui/overlays/tree-selector";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { SelectorController } from "../src/modes/controllers/selector-controller";
import type { InteractiveModeContext } from "../src/modes/types";
import { AgentSession } from "../src/session/agent-session";
import type { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { closeSessionIndex } from "../src/session/session-index";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import * as externalEditor from "../src/utils/external-editor";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

describe("selected message external editing", () => {
	let root: string;
	let settingsState: SettingsTestState;
	let session: AgentSession;
	let auth: AuthStorage;
	let previousBindings = getKeybindings();
	let selector: TreeSelectorComponent;
	let controller: SelectorController;
	let context: InteractiveModeContext;
	let finished: { promise: Promise<void>; resolve: () => void };
	let errors: string[];
	let openCount: number;
	let entryId: string;

	beforeEach(async () => {
		settingsState = beginSettingsTest();
		await initTheme(false);
		previousBindings = getKeybindings();
		setKeybindings(KeybindingsManager.inMemory());
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-selector-edit-"));
		setAgentDir(root);
		await Settings.init({ inMemory: true });
		auth = createInMemoryAuthStorage();
		const manager = SessionManager.create(root, root);
		entryId = manager.appendMessage({ role: "user", content: "# Original\n\nMessage body", timestamp: 1 });
		await manager.ensureOnDisk();
		await manager.flush();
		session = new AgentSession({
			agent: new Agent({
				initialState: { messages: manager.buildSessionContext().messages, tools: [], systemPrompt: ["test"] },
			}),
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(auth, path.join(root, "models.yml")),
		});
		const gate = Promise.withResolvers<void>();
		finished = { promise: gate.promise, resolve: () => gate.resolve() };
		errors = [];
		openCount = 0;
		context = {
			session,
			sessionManager: manager,
			editorContainer: new Container(),
			ui: { terminal: { rows: 30 }, stop: vi.fn(), start: vi.fn(), requestRender: vi.fn() },
			showStatus: vi.fn(),
			showWarning: vi.fn(),
			showError: (error: string) => {
				errors.push(error);
			},
			showHookSelector: async () => "Reopen edited draft",
			renderInitialMessages: async () => {},
		} as unknown as InteractiveModeContext;
		controller = new SelectorController(context);
		controller.showSelector = create => {
			selector = create(() => {}).component as TreeSelectorComponent;
			openCount++;
			if (openCount > 1) finished.resolve();
		};
		spyOn(externalEditor, "getEditorCommand").mockReturnValue("test-editor");
		controller.showTreeSelector({ selectedEntryId: entryId, filterMode: "all" });
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		setKeybindings(previousBindings);
		await session?.dispose();
		auth?.close();
		closeSessionIndex();
		closeModelCache();
		restoreSettingsTestState(settingsState);
		await fs.rm(root, { recursive: true, force: true });
	});

	it("saves readable Markdown to live agent and reopened JSONL, retaining the selected id", async () => {
		const replay = spyOn(context, "renderInitialMessages");
		const editor = spyOn(externalEditor, "openInEditor").mockResolvedValue("# Edited\n\n**Formatted** body\n");
		selector.handleInput("\x07");
		await finished.promise;
		expect(editor.mock.calls[0]?.[1]).toBe("# Original\n\nMessage body");
		expect(
			session.messages.some(
				message => message.role === "user" && message.content === "# Edited\n\n**Formatted** body\n",
			),
		).toBe(true);
		expect(selector.getSelectedEntryId()).toBe(entryId);
		expect(session.sessionManager.getLeafId()).toBe(entryId);
		const reopened = await SessionManager.open(session.sessionFile!);
		try {
			expect(reopened.getEntry(entryId)).toEqual(session.sessionManager.getEntry(entryId));
		} finally {
			await reopened.close();
		}
		expect(errors).toEqual([]);
		const before = replay.mock.calls[0]?.[0]?.previousTranscript;
		expect(
			before?.messages.some(message => message.role === "user" && message.content === "# Original\n\nMessage body"),
		).toBe(true);
		expect(
			before?.messages.some(
				message => message.role === "user" && message.content === "# Edited\n\n**Formatted** body\n",
			),
		).toBe(false);
	});

	it("keeps memory and file byte-identical when the editor cancels", async () => {
		const before = await Bun.file(session.sessionFile!).text();
		const messages = JSON.stringify(session.messages);
		spyOn(externalEditor, "openInEditor").mockResolvedValue(null);
		selector.handleInput("\x07");
		await finished.promise;
		expect(await Bun.file(session.sessionFile!).text()).toBe(before);
		expect(JSON.stringify(session.messages)).toBe(messages);
		expect(selector.getSelectedEntryId()).toBe(entryId);
	});

	it("reopens malformed multipart text with the unsaved draft and then commits the correction", async () => {
		const assistant = createAssistantMessage("part one");
		assistant.content.push({ type: "text", text: "part two" });
		const id = session.sessionManager.appendMessage(assistant);
		session.agent.replaceMessages(session.sessionManager.buildSessionContext().messages);
		await session.sessionManager.flush();
		controller.showTreeSelector({ selectedEntryId: id, filterMode: "all" });
		const complete = Promise.withResolvers<void>();
		finished = { promise: complete.promise, resolve: () => complete.resolve() };
		const invalid = "version: 1\nparts: [bad";
		const editor = spyOn(externalEditor, "openInEditor")
			.mockResolvedValueOnce(invalid)
			.mockResolvedValueOnce(
				"version: 1\nparts:\n  - index: 0\n    type: text\n    text: corrected\n  - index: 1\n    type: text\n    text: part two\n",
			);
		selector.handleInput("\x07");
		await finished.promise;
		expect(editor.mock.calls[1]?.[1]).toBe(invalid);
		const saved = session.sessionManager.getEntry(id);
		expect(saved?.type === "message" && saved.message.role === "assistant" && saved.message.content[0]).toEqual({
			type: "text",
			text: "corrected",
		});
		expect(errors).toEqual([]);
	});

	it("retains the edited draft when queued work prevents saving", async () => {
		const draft = "# Unsaved work\n\nKeep this draft";
		const before = await Bun.file(session.sessionFile!).text();
		const editor = spyOn(externalEditor, "openInEditor")
			.mockImplementationOnce(async () => {
				session.agent.steer({ role: "user", content: "queued work", timestamp: 2 });
				return draft;
			})
			.mockImplementationOnce(async (_command, content) => {
				expect(content).toBe(draft);
				expect(await Bun.file(session.sessionFile!).text()).toBe(before);
				session.agent.clearAllQueues();
				return content;
			});
		selector.handleInput("\x07");
		await finished.promise;
		expect(editor).toHaveBeenCalledTimes(2);
		expect(session.messages.some(message => message.role === "user" && message.content === draft)).toBe(true);
		expect(await Bun.file(session.sessionFile!).text()).toContain("Keep this draft");
		expect(errors).toEqual([]);
	});

	it("deletes only after confirmation and retains later messages in memory and the file", async () => {
		const replay = spyOn(context, "renderInitialMessages");
		const later = session.sessionManager.appendMessage({ role: "user", content: "Later message", timestamp: 2 });
		await session.sessionManager.flush();
		session.agent.replaceMessages(session.sessionManager.buildSessionContext().messages);
		const consent = Promise.withResolvers<string | undefined>();
		const entered = Promise.withResolvers<void>();
		context.showHookSelector = async () => {
			entered.resolve();
			return consent.promise;
		};
		selector.handleInput("\x1b[3;5~");
		await entered.promise;
		expect(session.sessionManager.getEntry(entryId)).toBeDefined();
		consent.resolve("Delete message");
		await finished.promise;
		expect(session.sessionManager.getEntry(entryId)).toBeUndefined();
		expect(session.sessionManager.getEntry(later)?.parentId).toBeNull();
		expect(session.messages.some(message => message.role === "user" && message.content === "Later message")).toBe(
			true,
		);
		const reopened = await SessionManager.open(session.sessionFile!);
		try {
			expect(reopened.getEntry(entryId)).toBeUndefined();
			expect(reopened.getEntry(later)?.parentId).toBeNull();
		} finally {
			await reopened.close();
		}
		expect(errors).toEqual([]);
		const before = replay.mock.calls[0]?.[0]?.previousTranscript;
		expect(
			before?.messages.some(message => message.role === "user" && message.content === "# Original\n\nMessage body"),
		).toBe(true);
		expect(before?.messages.some(message => message.role === "user" && message.content === "Later message")).toBe(
			true,
		);
	});

	it("does not delete anything when confirmation is cancelled", async () => {
		const before = await Bun.file(session.sessionFile!).text();
		context.showHookSelector = async () => "Cancel";
		selector.handleInput("\x1b[3;5~");
		await finished.promise;
		expect(await Bun.file(session.sessionFile!).text()).toBe(before);
		expect(session.sessionManager.getEntry(entryId)).toBeDefined();
	});

	it("refuses to save or reopen old selection after the UI changes session manager", async () => {
		const entered = Promise.withResolvers<void>();
		const edited = Promise.withResolvers<string | null>();
		spyOn(externalEditor, "openInEditor").mockImplementation(() => {
			entered.resolve();
			return edited.promise;
		});
		const complete = Promise.withResolvers<void>();
		context.ui.requestRender = () => complete.resolve();
		const before = await Bun.file(session.sessionFile!).text();
		selector.handleInput("\x07");
		await entered.promise;
		const replacement = SessionManager.inMemory();
		context.sessionManager = replacement;
		edited.resolve("must not save");
		await complete.promise;
		expect(await Bun.file(session.sessionFile!).text()).toBe(before);
		expect(errors).toHaveLength(1);
		expect(errors[0]).toContain("Session changed");
		expect(openCount).toBe(1);
		await replacement.close();
	});
});
