import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import { getKeybindings, KeybindingsManager, setKeybindings } from "../src/config/keybindings/keybindings";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { SelectorController } from "../src/modes/controllers/selector-controller";
import type { InteractiveModeContext } from "../src/modes/types";
import { AgentSession } from "../src/session/agent-session";
import type { AuthStorage } from "../src/session/auth-storage";
import { closeSessionIndex } from "../src/session/session-index";
import { SessionManager } from "../src/session/session-manager";
import { initTheme } from "../src/ui/theme/service";
import * as externalEditor from "../src/utils/external-editor";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { type LayerTerminal, mountLayer } from "./helpers/layer-terminal";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

/** Ctrl+G (`app.editor.external`) and Ctrl+Delete (`app.message.delete`) as the terminal sends them. */
const EDIT_KEY = "\x07";
const DELETE_KEY = "\x1b[3;5~";

describe("selected message external editing", () => {
	let root: string;
	let settingsState: SettingsTestState;
	let session: AgentSession;
	let auth: AuthStorage;
	let previousBindings = getKeybindings();
	let controller: SelectorController;
	let context: InteractiveModeContext;
	let finished: { promise: Promise<void>; resolve: () => void };
	let errors: string[];
	let openCount: number;
	let entryId: string;
	/** Every tree picker the controller mounted, latest last. */
	let pickers: LayerTerminal[];
	/** The `restore` each reopened tree picker received. */
	let reopened: Parameters<SelectorController["showTreeSelector"]>[0][];
	const selector = (): LayerTerminal => pickers.at(-1)!;

	beforeEach(async () => {
		settingsState = beginSettingsTest();
		initTheme();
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
		pickers = [];
		reopened = [];
		context = createInteractiveModeContext({
			session,
			sessionManager: manager,
			showStatus: vi.fn(),
			showWarning: vi.fn(),
			showError: (error: string) => {
				errors.push(error);
			},
			showHookSelector: async () => "Reopen edited draft",
			renderInitialMessages: async () => {},
			showEditorAreaDialog: (factory: () => JSXNode) => {
				pickers.push(mountLayer(factory, { rows: 30 }));
				openCount++;
				if (openCount > 1) finished.resolve();
				return { close: () => {} } as never;
			},
		});
		controller = new SelectorController(context);
		spyOn(externalEditor, "getEditorCommand").mockReturnValue("test-editor");
		await controller.showTreeSelector({ selectedEntryId: entryId, filterMode: "all" });
		const show = controller.showTreeSelector.bind(controller);
		spyOn(controller, "showTreeSelector").mockImplementation(restore => {
			reopened.push(restore);
			return show(restore);
		});
	});
	afterEach(async () => {
		for (const picker of pickers) picker.dispose();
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
		selector().handleInput(EDIT_KEY);
		await finished.promise;
		expect(editor.mock.calls[0]?.[1]).toBe("# Original\n\nMessage body");
		expect(
			session.messages.some(
				message => message.role === "user" && message.content === "# Edited\n\n**Formatted** body\n",
			),
		).toBe(true);
		expect(reopened.at(-1)?.selectedEntryId).toBe(entryId);
		expect(session.sessionManager.getLeafId()).toBe(entryId);
		const reopenedFile = await SessionManager.open(session.sessionFile!);
		try {
			expect(reopenedFile.getEntry(entryId)).toEqual(session.sessionManager.getEntry(entryId));
		} finally {
			await reopenedFile.close();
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
		selector().handleInput(EDIT_KEY);
		await finished.promise;
		expect(await Bun.file(session.sessionFile!).text()).toBe(before);
		expect(JSON.stringify(session.messages)).toBe(messages);
		expect(reopened.at(-1)?.selectedEntryId).toBe(entryId);
	});

	it("reopens malformed multipart text with the unsaved draft and then commits the correction", async () => {
		const assistant = createAssistantMessage("part one");
		assistant.content.push({ type: "text", text: "part two" });
		const id = session.sessionManager.appendMessage(assistant);
		session.agent.replaceMessages(session.sessionManager.buildSessionContext().messages);
		await session.sessionManager.flush();
		await controller.showTreeSelector({ selectedEntryId: id, filterMode: "all" });
		const complete = Promise.withResolvers<void>();
		finished = { promise: complete.promise, resolve: () => complete.resolve() };
		const invalid = "version: 1\nparts: [bad";
		const editor = spyOn(externalEditor, "openInEditor")
			.mockResolvedValueOnce(invalid)
			.mockResolvedValueOnce(
				"version: 1\nparts:\n  - index: 0\n    type: text\n    text: corrected\n  - index: 1\n    type: text\n    text: part two\n",
			);
		selector().handleInput(EDIT_KEY);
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
		selector().handleInput(EDIT_KEY);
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
		selector().handleInput(DELETE_KEY);
		await entered.promise;
		expect(session.sessionManager.getEntry(entryId)).toBeDefined();
		consent.resolve("Delete message");
		await finished.promise;
		expect(session.sessionManager.getEntry(entryId)).toBeUndefined();
		expect(session.sessionManager.getEntry(later)?.parentId).toBeNull();
		expect(session.messages.some(message => message.role === "user" && message.content === "Later message")).toBe(
			true,
		);
		const reopenedFile = await SessionManager.open(session.sessionFile!);
		try {
			expect(reopenedFile.getEntry(entryId)).toBeUndefined();
			expect(reopenedFile.getEntry(later)?.parentId).toBeNull();
		} finally {
			await reopenedFile.close();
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
		selector().handleInput(DELETE_KEY);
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
		const failed = Promise.withResolvers<void>();
		context.showError = (error: string) => {
			errors.push(error);
			failed.resolve();
		};
		const before = await Bun.file(session.sessionFile!).text();
		selector().handleInput(EDIT_KEY);
		await entered.promise;
		const replacement = SessionManager.inMemory();
		context.sessionManager = replacement;
		edited.resolve("must not save");
		await failed.promise;
		expect(await Bun.file(session.sessionFile!).text()).toBe(before);
		expect(errors).toHaveLength(1);
		expect(errors[0]).toContain("Session changed");
		expect(openCount).toBe(1);
		expect(reopened).toEqual([]);
		await replacement.close();
	});
});
