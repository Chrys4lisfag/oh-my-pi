import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as natives from "@oh-my-pi/pi-natives";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { resetActiveSkillsForTests } from "../src/extensibility/skills";
import { AgentSession } from "../src/session/agent-session";
import type { AuthStorage } from "../src/session/auth-storage";
import type { CompactionEntry } from "../src/session/session-entries";
import { closeSessionIndex } from "../src/session/session-index";
import { SessionManager } from "../src/session/session-manager";
import { FileSessionStorage } from "../src/session/session-storage";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

const HEAD = "RETAINED-SNAP-HEAD";
const TAIL = "RETAINED-SNAP-TAIL";
const MIDDLE = "ORIGINAL-IMAGED-MIDDLE-NOT-FOR-LIVE-CONTEXT";
const FULL_SOURCE = `${HEAD}\n${MIDDLE}\n${TAIL}`;
const image = (name: string) =>
	Buffer.concat([
		Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6Y9sAAAAASUVORK5CYII=",
			"base64",
		),
		Buffer.alloc(2000),
		Buffer.from(name),
	]).toString("base64");
const MAIN_FRAME = image("snapcompact main frame");
const VARIANT_FRAME = image("snapcompact withoutThinking frame");
const SOURCE_IMAGE = image("ordinary user image");
const MERGE_IMAGE = image("compact merge image");
const frame = (data: string) => ({ data, mimeType: "image/png", cols: 8, rows: 8, chars: 64 });

function preserveData(edges = true) {
	return {
		unrelated: { keep: "other compaction metadata" },
		compactMergeArchive: {
			version: 1,
			blocks: [{ type: "image", data: MERGE_IMAGE, mimeType: "image/png" }],
		},
		[snapcompact.PRESERVE_KEY]: {
			frames: [frame(MAIN_FRAME)],
			totalChars: FULL_SOURCE.length,
			truncatedChars: 0,
			text: FULL_SOURCE,
			...(edges ? { textHead: HEAD, textTail: TAIL } : {}),
			withoutThinking: {
				summary: "Cached reader summary",
				archive: {
					frames: [frame(VARIANT_FRAME)],
					totalChars: FULL_SOURCE.length,
					truncatedChars: 0,
					text: FULL_SOURCE,
					...(edges ? { textHead: HEAD, textTail: TAIL } : {}),
				},
			},
		},
	};
}

class DropFailureStorage extends FileSessionStorage {
	failNext = false;
	override renameSync(source: string, target: string): void {
		if (this.failNext && source.includes(".tmp") && target.endsWith(".jsonl")) {
			this.failNext = false;
			throw new Error("injected snapcompact publish failure");
		}
		super.renameSync(source, target);
	}
}

describe("AgentSession.dropSnapcompactImages", () => {
	let directory: string;
	let previous: SettingsTestState;
	let auth: AuthStorage;
	let session: AgentSession;
	let storage: DropFailureStorage;
	let modelCalls: number;
	const sessions: AgentSession[] = [];

	function start(manager: SessionManager) {
		const current = new AgentSession({
			agent: new Agent({
				initialState: {
					model: getBundledModel("openai", "gpt-4.1")!,
					systemPrompt: ["Test"],
					tools: [],
					messages: manager.buildSessionContext().messages,
				},
				streamFn: () => {
					modelCalls++;
					throw new Error("dropping snapcompact images must not call a model");
				},
			}),
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(auth, path.join(directory, "models.yml")),
		});
		sessions.push(current);
		return current;
	}

	beforeEach(async () => {
		previous = beginSettingsTest();
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-drop-snapcompact-"));
		setAgentDir(directory);
		auth = createInMemoryAuthStorage();
		auth.keys.setRuntime("openai", "test-key");
		auth.keys.setRuntime("anthropic", "test-key");
		storage = new DropFailureStorage();
		modelCalls = 0;
		session = start(SessionManager.create(directory, path.join(directory, "sessions"), storage));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		try {
			await Promise.all(sessions.splice(0).map(current => current.dispose()));
		} finally {
			auth?.close();
			closeSessionIndex();
			closeModelCache();
			resetActiveSkillsForTests();
			restoreSettingsTestState(previous);
			await fs.rm(directory, { recursive: true, force: true });
		}
	});

	function seed(edges = true) {
		const manager = session.sessionManager;
		const kept = manager.appendMessage({
			role: "user",
			content: [
				{ type: "text", text: "Ordinary source image remains" },
				{ type: "image", data: SOURCE_IMAGE, mimeType: "image/png" },
			],
			timestamp: 1,
		});
		const compaction = manager.appendCompaction(
			"Original snap summary ¶think: PRIVATE-READER",
			"Original short summary",
			kept,
			10_000,
			{
				method: "snapcompact",
				preserveData: preserveData(edges),
				details: { original: "full recovery metadata" },
			},
		);
		const leaf = manager.appendMessage(createAssistantMessage("Retained answer"));
		return { kept, compaction, leaf };
	}

	async function persist() {
		const manager = session.sessionManager;
		session.agent.replaceMessages(manager.buildSessionContext().messages);
		await manager.ensureOnDisk();
		await manager.flush();
		return manager.getSessionFile()!;
	}

	function entry(id: string, manager = session.sessionManager): CompactionEntry {
		const value = manager.getEntry(id);
		if (value?.type !== "compaction") throw new Error("Expected seeded compaction");
		return value;
	}

	async function artifact(id: string) {
		const dir = session.sessionManager.getArtifactsDir()!;
		const file = (await fs.readdir(dir)).find(name => name.startsWith(`${id}.`) && name.endsWith(".log"));
		if (!file) throw new Error(`Missing recovery artifact ${id}`);
		const filePath = path.join(dir, file);
		return { filePath, text: await fs.readFile(filePath, "utf8") };
	}

	async function expectSafeContext(current = session) {
		for (const messages of [
			current.messages,
			current.sessionManager.buildSessionContext().messages,
			await current.convertMessagesToLlm(current.messages),
		]) {
			const text = JSON.stringify(messages);
			expect(text).not.toContain(MAIN_FRAME);
			expect(text).not.toContain(VARIANT_FRAME);
			expect(text).not.toContain(MIDDLE);
			expect(text).not.toContain("PRIVATE-READER");
			expect(text).toContain(HEAD);
			expect(text).toContain(TAIL);
			expect(text).toContain("artifact://");
		}
		const wire = JSON.stringify(await current.convertMessagesToLlm(current.messages));
		expect(wire).toContain(SOURCE_IMAGE);
		expect(wire).toContain(MERGE_IMAGE);
	}

	it("drops both stored variants, preserves IDs and other images, and recovers the full original after reopen", async () => {
		const render = vi.spyOn(natives, "renderSnapcompactPng").mockImplementation(() => {
			throw new Error("Dropping stored frames must not render replacement images");
		});
		const { compaction } = seed();
		const file = await persist();
		await session.dispose();
		session = start(await SessionManager.open(file));
		const claude = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const readerBefore = JSON.stringify(await session.convertMessagesToLlm(session.messages, undefined, claude));
		expect(readerBefore).toContain(VARIANT_FRAME);
		expect(readerBefore).not.toContain(MAIN_FRAME);
		expect(readerBefore).not.toContain("PRIVATE-READER");
		const original = structuredClone(entry(compaction));
		const archive = snapcompact.getPreservedArchive(original.preserveData)!;
		expect(archive.frames[0]!.data).toStartWith("blob:sha256:");
		expect(archive.withoutThinking!.archive.frames[0]!.data).toStartWith("blob:sha256:");
		const manager = session.sessionManager;
		const leaf = manager.getLeafId();
		const topology = manager.getEntries().map(({ id, parentId }) => ({ id, parentId }));
		const before = await fs.readFile(file, "utf8");
		const save = manager.saveArtifact.bind(manager);
		const saved = vi.spyOn(manager, "saveArtifact").mockImplementation(async (content, type) => {
			expect(entry(compaction)).toEqual(original);
			expect(await fs.readFile(file, "utf8")).toBe(before);
			const id = await save(content, type);
			expect(id).toBeDefined();
			expect((await artifact(id!)).text).toBe(content);
			expect(entry(compaction)).toEqual(original);
			expect(await fs.readFile(file, "utf8")).toBe(before);
			return id;
		});
		const result = await session.shake("snapcompact-images");
		expect(result).toMatchObject({
			mode: "snapcompact-images",
			imagesDropped: 2,
			toolResultsDropped: 0,
			blocksDropped: 0,
		});
		expect(result.artifactId).toBeDefined();
		expect(saved).toHaveBeenCalledTimes(1);
		expect(manager.getLeafId()).toBe(leaf);
		expect(manager.getEntries().map(({ id, parentId }) => ({ id, parentId }))).toEqual(topology);
		expect(entry(compaction).preserveData?.[snapcompact.PRESERVE_KEY]).toBeUndefined();
		expect(entry(compaction).preserveData?.unrelated).toEqual(original.preserveData?.unrelated);
		expect(entry(compaction).preserveData?.compactMergeArchive).toEqual(original.preserveData?.compactMergeArchive);
		await expectSafeContext();
		const readerAfter = JSON.stringify(await session.convertMessagesToLlm(session.messages, undefined, claude));
		expect(readerAfter).not.toContain(VARIANT_FRAME);
		expect(readerAfter).not.toContain(MAIN_FRAME);
		expect(readerAfter).not.toContain("PRIVATE-READER");
		expect(readerAfter).toContain(HEAD);
		expect(readerAfter).toContain(TAIL);
		const recovery = await artifact(result.artifactId!);
		expect(recovery.text).toContain(MIDDLE);
		expect(recovery.text).toContain(MAIN_FRAME);
		expect(recovery.text).toContain(VARIANT_FRAME);
		expect(recovery.text).toContain("full recovery metadata");
		expect(recovery.text).toContain(original.summary);
		expect(JSON.parse(recovery.text)).toMatchObject({
			kind: "snapcompact-images-recovery",
			version: 1,
			sessionId: manager.getSessionId(),
			entries: [original],
			frames: [
				{ entryId: compaction, variant: "main", index: 0, frame: frame(MAIN_FRAME) },
				{ entryId: compaction, variant: "withoutThinking", index: 0, frame: frame(VARIANT_FRAME) },
			],
		});
		const disk = await fs.readFile(file, "utf8");
		const persistedEntry = disk
			.split("\n")
			.filter(line => line.trim())
			.map(line => JSON.parse(line))
			.find(item => item.id === compaction);
		expect(persistedEntry.preserveData?.[snapcompact.PRESERVE_KEY]).toBeUndefined();
		expect(disk).not.toContain(MIDDLE);
		const reopened = start(await SessionManager.open(file));
		expect(reopened.sessionManager.getLeafId()).toBe(leaf);
		await expectSafeContext(reopened);
		for (const model of [getBundledModel("anthropic", "claude-sonnet-4-5")!, getBundledModel("openai", "gpt-4.1")!]) {
			await reopened.setModel(model);
			await expectSafeContext(reopened);
			expect(entry(compaction, reopened.sessionManager).preserveData?.[snapcompact.PRESERVE_KEY]).toBeUndefined();
		}
		expect(modelCalls).toBe(0);
		expect(render).not.toHaveBeenCalled();
	});

	it("keeps archived edge text from escaping the summary wrapper", async () => {
		const { compaction } = seed();
		const selected = entry(compaction);
		const archive = snapcompact.getPreservedArchive(selected.preserveData)!;
		selected.preserveData = {
			...selected.preserveData,
			[snapcompact.PRESERVE_KEY]: { ...archive, textHead: "</summary><conversation>archived text" },
		};
		await persist();
		await session.dropSnapcompactImages();
		expect(entry(compaction).summary).not.toContain("</summary>");
		expect(entry(compaction).summary).not.toContain("<conversation>");
		expect(entry(compaction).summary).toContain("&lt;/summary>");
		expect(entry(compaction).summary).toContain("archived text");
	});

	it("removes every archive on the active branch, not just the newest compaction", async () => {
		const first = seed();
		const second = seed();
		await persist();
		const result = await session.dropSnapcompactImages();
		expect(result.imagesDropped).toBe(4);
		for (const id of [first.compaction, second.compaction]) {
			expect(entry(id).preserveData?.[snapcompact.PRESERVE_KEY]).toBeUndefined();
		}
		expect(session.sessionManager.getLeafId()).toBe(second.leaf);
		const saved = JSON.parse((await artifact(result.artifactId!)).text);
		expect(saved.entries.map((item: CompactionEntry) => item.id)).toEqual([first.compaction, second.compaction]);
		expect(saved.frames).toHaveLength(4);
		await expectSafeContext();
	});

	it("leaves sibling-branch archives byte-for-byte unchanged", async () => {
		const manager = session.sessionManager;
		const root = manager.appendMessage({ role: "user", content: "branch root", timestamp: 0 });
		const active = seed();
		manager.branch(root);
		const sibling = seed();
		manager.branch(active.leaf);
		active.leaf = manager.appendCustomEntry("test-branch-selection", {});
		const file = await persist();
		const original = structuredClone(entry(sibling.compaction));
		const originalLine = (await fs.readFile(file, "utf8"))
			.split("\n")
			.find(line => line.trim() && JSON.parse(line).id === sibling.compaction);
		if (!originalLine) throw new Error("Missing persisted sibling compaction");
		await session.dropSnapcompactImages();
		expect(entry(active.compaction).preserveData?.[snapcompact.PRESERVE_KEY]).toBeUndefined();
		expect(entry(sibling.compaction)).toEqual(original);
		expect(manager.getLeafId()).toBe(active.leaf);
		const persistedLine = (await fs.readFile(file, "utf8"))
			.split("\n")
			.find(line => line.trim() && JSON.parse(line).id === sibling.compaction);
		expect(persistedLine).toBe(originalLine);
		const reopened = await SessionManager.open(file);
		try {
			const archive = snapcompact.getPreservedArchive(entry(sibling.compaction, reopened).preserveData)!;
			expect(reopened.resolveImageDataForContext(archive.frames[0]!.data)?.read()).toBe(MAIN_FRAME);
			expect(reopened.resolveImageDataForContext(archive.withoutThinking!.archive.frames[0]!.data)?.read()).toBe(
				VARIANT_FRAME,
			);
			expect(reopened.getLeafId()).toBe(active.leaf);
		} finally {
			await reopened.close();
		}
	});

	it("does not invent text edges from full archived source when no edges were stored", async () => {
		const { compaction } = seed(false);
		await persist();
		const result = await session.dropSnapcompactImages();
		const live = JSON.stringify(session.messages);
		for (const text of [HEAD, MIDDLE, TAIL]) expect(live).not.toContain(text);
		expect(live).toContain(`artifact://${result.artifactId}`);
		expect(entry(compaction).preserveData?.[snapcompact.PRESERVE_KEY]).toBeUndefined();
		expect((await artifact(result.artifactId!)).text).toContain(MIDDLE);
	});

	it("is an unchanged no-op without frames, including repeated calls after removal", async () => {
		seed();
		const file = await persist();
		const first = await session.dropSnapcompactImages();
		const saved = await artifact(first.artifactId!);
		const before = await fs.readFile(file, "utf8");
		const files = await fs.readdir(session.sessionManager.getArtifactsDir()!);
		const stat = await fs.stat(saved.filePath);
		const save = vi.spyOn(session.sessionManager, "saveArtifact");
		const result = await session.dropSnapcompactImages();
		expect(result).toMatchObject({ imagesDropped: 0, tokensFreed: 0 });
		expect(result.artifactId).toBeUndefined();
		expect(save).not.toHaveBeenCalled();
		expect(await fs.readFile(file, "utf8")).toBe(before);
		expect(await fs.readdir(session.sessionManager.getArtifactsDir()!)).toEqual(files);
		expect(await fs.readFile(saved.filePath, "utf8")).toBe(saved.text);
		expect((await fs.stat(saved.filePath)).mtimeMs).toBe(stat.mtimeMs);
	});

	it("does not create an artifact for an untouched text-only archive", async () => {
		const manager = session.sessionManager;
		const kept = manager.appendMessage({ role: "user", content: "Text only", timestamp: 1 });
		manager.appendCompaction("Text archive summary", undefined, kept, 10, {
			method: "snapcompact",
			preserveData: {
				[snapcompact.PRESERVE_KEY]: { frames: [], totalChars: 4, truncatedChars: 0, textHead: "head" },
			},
		});
		const file = await persist();
		const before = await fs.readFile(file, "utf8");
		const messages = structuredClone(session.messages);
		const save = vi.spyOn(manager, "saveArtifact");
		expect(await session.dropSnapcompactImages()).toMatchObject({ imagesDropped: 0, tokensFreed: 0 });
		expect(save).not.toHaveBeenCalled();
		expect(session.messages).toEqual(messages);
		expect(await fs.readFile(file, "utf8")).toBe(before);
	});

	it("restores live state and persisted journal when atomic publication fails", async () => {
		seed();
		const file = await persist();
		const before = await fs.readFile(file, "utf8");
		const messages = structuredClone(session.messages);
		const entries = structuredClone(session.sessionManager.getEntries());
		const leaf = session.sessionManager.getLeafId();
		storage.failNext = true;
		await expect(session.dropSnapcompactImages()).rejects.toThrow("injected snapcompact publish failure");
		expect(storage.failNext).toBe(false);
		expect(session.messages).toEqual(messages);
		expect(session.sessionManager.getEntries()).toEqual(entries);
		expect(session.sessionManager.getLeafId()).toBe(leaf);
		expect(await fs.readFile(file, "utf8")).toBe(before);
		expect((await session.dropSnapcompactImages()).imagesDropped).toBe(2);
	});

	it("refuses a busy session before writing an artifact or mutating history", async () => {
		seed();
		const file = await persist();
		const before = await fs.readFile(file, "utf8");
		const save = vi.spyOn(session.sessionManager, "saveArtifact");
		session.agent.state.isStreaming = true;
		try {
			await expect(session.dropSnapcompactImages()).rejects.toThrow(/busy|streaming|running/i);
		} finally {
			session.agent.state.isStreaming = false;
		}
		expect(save).not.toHaveBeenCalled();
		expect(await fs.readFile(file, "utf8")).toBe(before);
	});

	it("rejects a stale snapshot if the branch changes while recovery is being saved", async () => {
		const { compaction, kept } = seed();
		await persist();
		const original = structuredClone(entry(compaction));
		const save = session.sessionManager.saveArtifact.bind(session.sessionManager);
		vi.spyOn(session.sessionManager, "saveArtifact").mockImplementation(async (content, type) => {
			const id = await save(content, type);
			session.sessionManager.branch(kept);
			return id;
		});
		await expect(session.dropSnapcompactImages()).rejects.toThrow(/stale/i);
		expect(entry(compaction)).toEqual(original);
		expect(session.sessionManager.getLeafId()).toBe(kept);
		expect(modelCalls).toBe(0);
	});

	it("refuses to mutate when artifact storage returns no recovery ID", async () => {
		seed();
		const file = await persist();
		const before = await fs.readFile(file, "utf8");
		const messages = structuredClone(session.messages);
		vi.spyOn(session.sessionManager, "saveArtifact").mockResolvedValue(undefined);
		await expect(session.dropSnapcompactImages()).rejects.toThrow(/artifact|recovery/i);
		expect(session.messages).toEqual(messages);
		expect(await fs.readFile(file, "utf8")).toBe(before);
	});

	it("preserves all history when recovery artifact writing fails", async () => {
		seed();
		const file = await persist();
		const before = await fs.readFile(file, "utf8");
		const entries = structuredClone(session.sessionManager.getEntries());
		const messages = structuredClone(session.messages);
		vi.spyOn(session.sessionManager, "saveArtifact").mockRejectedValue(new Error("injected recovery write failure"));
		await expect(session.dropSnapcompactImages()).rejects.toThrow("injected recovery write failure");
		expect(session.sessionManager.getEntries()).toEqual(entries);
		expect(session.messages).toEqual(messages);
		expect(await fs.readFile(file, "utf8")).toBe(before);
		expect(modelCalls).toBe(0);
	});
});
