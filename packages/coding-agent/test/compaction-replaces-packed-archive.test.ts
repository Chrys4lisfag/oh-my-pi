import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compaction from "@oh-my-pi/pi-agent-core/compaction";
import type { Context, ImageContent } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { AgentSession } from "../src/session/agent-session";
import type { AuthStorage } from "../src/session/auth-storage";
import {
	compactMergeHistoryBlocks,
	getCompactMergeArchive,
	splitCompactMergeTextBlocks,
	stripCompactMergeArchive,
} from "../src/session/compact-merge-archive";
import { convertToLlm } from "../src/session/messages";
import type { CompactionEntry } from "../src/session/session-entries";
import { closeSessionIndex } from "../src/session/session-index";
import { SessionManager } from "../src/session/session-manager";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

const archivedText = "PACKED_ONLY_SENTINEL: preserve the deployment decision from the original history.";
const replacementText = "NEW_SUMMARY_SENTINEL: deployment decision summarized.";
const imageData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6Y9sAAAAASUVORK5CYII=";

function latestCompaction(manager: SessionManager): CompactionEntry {
	const entry = manager.getBranch().findLast(entry => entry.type === "compaction");
	if (entry?.type !== "compaction") throw new Error("Expected compaction entry");
	return entry;
}

describe("replacement compaction retires packed archives", () => {
	let directory: string;
	let previous: SettingsTestState;
	let auth: AuthStorage;
	let session: AgentSession;
	let manager: SessionManager;
	let original: CompactionEntry;
	let originalSnapshot: CompactionEntry;
	let modelContexts: Context[];

	beforeEach(async () => {
		previous = beginSettingsTest();
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-replace-packed-archive-"));
		setAgentDir(directory);
		auth = createInMemoryAuthStorage();
		auth.keys.setRuntime("openai", "test-key");
		modelContexts = [];
		manager = SessionManager.create(directory, path.join(directory, "sessions"));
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

	async function seed(options?: {
		native?: Record<string, unknown>;
		hook?: "carried" | "fresh" | "native";
		archiveText?: string;
		contextWindow?: number;
		remote?: boolean;
	}) {
		const kept = manager.appendMessage({ role: "user", content: "Retained request", timestamp: 1 });
		manager.appendCompaction("Packed archive lead only", undefined, kept, 10000, {
			details: { kind: "compact-merge" },
			preserveData: {
				compactMergeArchive: {
					version: 1,
					blocks: [
						{ type: "text", text: options?.archiveText ?? archivedText },
						{ type: "image", data: imageData, mimeType: "image/png" },
					],
				},
				retainedExtensionState: { task: "deployment" },
				...options?.native,
			},
		});
		for (let i = 0; i < 30; i++) {
			manager.appendMessage({ role: "user", content: `Follow-up request ${i}`, timestamp: 2 + i * 2 });
			manager.appendMessage(createAssistantMessage(`Follow-up answer ${i}`));
		}
		manager.appendMessage({ role: "user", content: "Latest request", timestamp: 100 });
		const bundled = getBundledModel("openai", options?.native || options?.remote ? "gpt-5" : "gpt-4.1")!;
		const model = options?.contextWindow ? { ...bundled, contextWindow: options.contextWindow } : bundled;
		const registry = new ModelRegistry(auth, path.join(directory, "models.yml"));
		vi.spyOn(registry, "getAvailable").mockReturnValue([model]);
		vi.spyOn(registry, "getApiKey").mockResolvedValue("test-key");
		const extensionRunner = options?.hook
			? {
					hasHandlers: (type: string) => type === "session_before_compact",
					emit: async (event: { type: string; preparation?: compaction.CompactionPreparation }) => {
						if (event.type !== "session_before_compact" || !event.preparation) return undefined;
						return {
							compaction: {
								summary: replacementText,
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
								preserveData:
									options.hook === "native"
										? {
												...event.preparation.previousPreserveData,
												anthropicCompaction: {
													provider: "anthropic",
													content: "Fresh hook native summary",
													signature: "fresh-hook-signature",
												},
											}
										: options.hook === "carried"
											? { ...event.preparation.previousPreserveData }
											: {
													compactMergeArchive: {
														version: 1,
														blocks: [{ type: "text", text: "Fresh explicit hook archive" }],
													},
												},
							},
						};
					},
					emitBeforeAgentStart: async () => undefined,
				}
			: undefined;
		session = new AgentSession({
			agent: new Agent({
				initialState: {
					model,
					systemPrompt: ["Test"],
					tools: [],
					messages: manager.buildSessionContext().messages,
				},
			}),
			sideStreamFn: (_model, context) => {
				modelContexts.push(structuredClone(context));
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "done", reason: "stop", message: createAssistantMessage(replacementText) });
				});
				return stream;
			},
			sessionManager: manager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"compaction.keepRecentTokens": 1,
				"compaction.methodOrder": [options?.native || options?.remote ? "remote" : "soft"],
			}),
			modelRegistry: registry,
			extensionRunner: extensionRunner as never,
		});
		await manager.ensureOnDisk();
		await manager.flush();
		original = latestCompaction(manager);
		originalSnapshot = structuredClone(original);
	}

	it("feeds packed text to the real soft summarizer, commits only its new summary, and reopens cleanly", async () => {
		await seed();
		const result = await session.compact();
		expect(modelContexts.length).toBeGreaterThan(0);
		expect(JSON.stringify(modelContexts)).toContain(archivedText);
		expect(result.summary).toContain(replacementText);
		const entry = latestCompaction(manager);
		expect(entry.id).not.toBe(original.id);
		expect(entry.method).toBe("soft");
		expect(entry.preserveData).toEqual({ retainedExtensionState: { task: "deployment" } });
		expect(original).toEqual(originalSnapshot);
		expect(original.method).toBeUndefined();
		expect(getCompactMergeArchive(original.preserveData)).toBeDefined();
		const messages = convertToLlm(manager.buildSessionContext().messages);
		expect(JSON.stringify(messages)).toContain(replacementText);
		expect(JSON.stringify(messages)).not.toContain(archivedText);
		expect(session.messages.find(message => message.role === "compactionSummary")).toMatchObject({
			summary: expect.stringContaining(replacementText),
		});
		await manager.flush();
		const reopened = await SessionManager.open(session.sessionFile!);
		try {
			expect(latestCompaction(reopened).preserveData?.compactMergeArchive).toBeUndefined();
			expect(reopened.getEntry(original.id)).toEqual(originalSnapshot);
			expect(convertToLlm(reopened.buildSessionContext().messages)).toEqual(messages);
		} finally {
			await reopened.close();
		}
	});

	it("summarizes packed post-native history immediately after merging without retaining stale replay", async () => {
		await seed();
		const snapshot = manager.getLeafId()!;
		manager.appendCompaction("Native readable summary", undefined, "", 10000, {
			method: "remote",
			providerReplayThroughEntryId: snapshot,
			preserveData: {
				anthropicCompaction: {
					provider: "anthropic",
					content: "Native readable summary",
					signature: "opaque-native-test",
					exactTail: true,
				},
			},
		});
		for (let index = 0; index < 20; index++) {
			manager.appendMessage({
				role: "user",
				content: "POST_NATIVE_PACKED_SENTINEL " + index,
				timestamp: 1000 + index,
			});
			manager.appendMessage(createAssistantMessage("Post-native answer " + index));
		}
		manager.appendMessage({
			role: "user",
			content: "LATEST_NATIVE_TAIL " + "recent context ".repeat(4000),
			timestamp: 2000,
		});
		session.agent.replaceMessages(manager.buildSessionContext().messages);
		expect((await session.compactMerge(20)).changed).toBe(true);
		const packed = latestCompaction(manager);
		expect(getCompactMergeArchive(packed.preserveData)?.nativePrefix).toBeDefined();
		await session.compact();
		const input = JSON.stringify(modelContexts);
		expect(input).toContain("POST_NATIVE_PACKED_SENTINEL");
		expect(input).toContain("Native readable summary");
		const rebuilt = JSON.stringify(convertToLlm(manager.buildSessionContext().messages));
		expect(rebuilt).toContain(replacementText);
		expect(rebuilt).toContain("LATEST_NATIVE_TAIL");
		expect(rebuilt).not.toContain("POST_NATIVE_PACKED_SENTINEL");
		expect(rebuilt).not.toContain("opaque-native-test");
		expect(latestCompaction(manager).preserveData?.compactMergeArchive).toBeUndefined();
	});

	it("folds a packed archive beyond the summarizer window without dropping its beginning or end", async () => {
		const archiveText = `ARCHIVE_BEGIN_SENTINEL ${"historical deployment detail ".repeat(4000)} ARCHIVE_END_SENTINEL`;
		await seed({ archiveText, contextWindow: 8192 });
		await session.compact();
		expect(modelContexts.length).toBeGreaterThan(2);
		const requests = JSON.stringify(modelContexts);
		expect(requests).toContain("ARCHIVE_BEGIN_SENTINEL");
		expect(requests).toContain("ARCHIVE_END_SENTINEL");
		expect(latestCompaction(manager).preserveData?.compactMergeArchive).toBeUndefined();
		expect(original).toEqual(originalSnapshot);
	});

	it("splits text losslessly at safe UTF-16 boundaries without reordering images", () => {
		const text = `${"a".repeat(511)}${String.fromCodePoint(0x1f600)}${"b".repeat(600)}`;
		const image: ImageContent = { type: "image", data: imageData, mimeType: "image/png" };
		const chunks = splitCompactMergeTextBlocks([
			{ type: "text", text },
			image,
			{ type: "text", text: "after image" },
		]);
		const imageIndex = chunks.indexOf(image);
		expect(imageIndex).toBeGreaterThan(1);
		expect(
			chunks
				.slice(0, imageIndex)
				.map(block => (block.type === "text" ? block.text : ""))
				.join(""),
		).toBe(text);
		for (const block of chunks.slice(0, imageIndex)) {
			if (block.type !== "text") throw new Error("Expected ordered text chunks");
			expect(block.text.length).toBeLessThanOrEqual(512);
			expect(block.text.isWellFormed()).toBe(true);
		}
		expect(chunks[imageIndex + 1]).toEqual({ type: "text", text: "after image" });
	});

	it("keeps large packed remote input in one ordered message rather than thousands of chunks", async () => {
		const archiveText = archivedText.repeat(500);
		await seed({ remote: true, archiveText });
		const compact = vi.spyOn(compaction, "compact").mockImplementation(async preparation => {
			const archives = preparation.messagesToSummarize.filter(message => message.role === "compactionSummary");
			expect(archives).toHaveLength(1);
			expect(archives[0]).toMatchObject({
				blocks: [
					{ type: "text", text: archiveText },
					{ type: "image", data: imageData, mimeType: "image/png" },
				],
			});
			return {
				summary: replacementText,
				shortSummary: undefined,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: undefined,
				preserveData: preparation.previousPreserveData,
			};
		});
		await session.compact();
		expect(compact).toHaveBeenCalled();
		expect(latestCompaction(manager).preserveData?.compactMergeArchive).toBeUndefined();
	});

	it("retains native input and replacement payload without replaying a stale packed archive twice", async () => {
		const native = {
			openaiRemoteCompaction: {
				provider: "openai",
				replacementHistory: [{ type: "compaction", encrypted_content: "old-native" }],
			},
		};
		await seed({ native });
		const replacement = {
			provider: "openai",
			replacementHistory: [{ type: "compaction", encrypted_content: "new-native" }],
		};
		vi.spyOn(compaction, "compact").mockImplementation(async preparation => {
			expect(preparation.previousPreserveData).toEqual({
				retainedExtensionState: { task: "deployment" },
				...native,
			});
			expect(JSON.stringify(preparation.messagesToSummarize)).not.toContain(archivedText);
			return {
				summary: replacementText,
				shortSummary: undefined,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: undefined,
				preserveData: { ...preparation.previousPreserveData, openaiRemoteCompaction: replacement },
			};
		});
		await session.compact();
		expect(latestCompaction(manager).preserveData).toEqual({
			retainedExtensionState: { task: "deployment" },
			openaiRemoteCompaction: replacement,
		});
		expect(original).toEqual(originalSnapshot);
	});

	it.each(["carried", "fresh"] as const)("distinguishes %s extension archives from inherited metadata", async hook => {
		await seed({ hook });
		await session.compact();
		const archive = getCompactMergeArchive(latestCompaction(manager).preserveData);
		if (hook === "carried") {
			expect(archive).toBeUndefined();
			expect(latestCompaction(manager).preserveData?.retainedExtensionState).toEqual({ task: "deployment" });
		} else {
			expect(archive?.blocks).toEqual([{ type: "text", text: "Fresh explicit hook archive" }]);
		}
		expect(original).toEqual(originalSnapshot);
	});

	it("retains a fresh hook native payload while dropping its carried anchored archive", async () => {
		await seed({ hook: "native" });
		original.preserveData = {
			...original.preserveData,
			compactMergeArchive: {
				...getCompactMergeArchive(original.preserveData)!,
				nativePrefix: { entryId: original.firstKeptEntryId, messageCount: 1 },
			},
			anthropicCompaction: { provider: "anthropic", content: "Old native summary", signature: "old-signature" },
		};
		await session.compact();
		const saved = latestCompaction(manager);
		expect(saved.preserveData?.compactMergeArchive).toBeUndefined();
		expect(saved.preserveData?.anthropicCompaction).toEqual({
			provider: "anthropic",
			content: "Fresh hook native summary",
			signature: "fresh-hook-signature",
		});
		expect(JSON.stringify(convertToLlm(manager.buildSessionContext().messages))).toContain("fresh-hook-signature");
	});

	it("keeps fresh compact-merge archives and their images, including after reopen", async () => {
		await seed();
		expect((await session.compactMerge(20)).changed).toBe(true);
		const entry = latestCompaction(manager);
		expect(getCompactMergeArchive(entry.preserveData)).toBeDefined();
		const blocks = compactMergeHistoryBlocks(entry.preserveData, data => manager.resolveImageDataForContext(data));
		expect(blocks?.filter(block => block.type === "image")).toEqual([
			{ type: "image", data: imageData, mimeType: "image/png" },
		]);
		expect(JSON.stringify(blocks)).toContain(archivedText);
		await manager.flush();
		const reopened = await SessionManager.open(session.sessionFile!);
		try {
			expect(
				compactMergeHistoryBlocks(latestCompaction(reopened).preserveData, data =>
					reopened.resolveImageDataForContext(data),
				),
			).toEqual(blocks);
		} finally {
			await reopened.close();
		}
	});

	it("strips only the packed archive without mutating native, snapcompact, or extension data", () => {
		const preserveData = {
			compactMergeArchive: { version: 1, blocks: [{ type: "text", text: archivedText }] },
			openaiRemoteCompaction: { provider: "openai", replacementHistory: [] },
			anthropicCompaction: { content: "native", signature: "signature" },
			snapcompact: { version: 1, frames: [] },
			extension: { retained: true },
		};
		const { compactMergeArchive: archive, ...remaining } = preserveData;
		expect(stripCompactMergeArchive(preserveData)).toEqual(remaining);
		expect(preserveData.compactMergeArchive).toBe(archive);
		expect(stripCompactMergeArchive(remaining)).toBe(remaining);
		expect(stripCompactMergeArchive({ compactMergeArchive: archive })).toBeUndefined();
		expect(stripCompactMergeArchive(undefined)).toBeUndefined();
	});
});
