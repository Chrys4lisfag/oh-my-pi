import { describe, expect, it } from "bun:test";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import { prepareCompaction } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { countCompactMergeMessages, planCompactMerge } from "../src/session/compact-merge";
import { detectMessageCountLimit, resolveCompactMergeTarget } from "../src/session/compact-merge-types";
import { getCompactMergeArchive, stripCompactMergeArchive } from "../src/session/compact-merge-archive";
import { buildSessionContext } from "../src/session/session-context";
import { convertToLlm } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";

const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const tokenizer = new Tokenizer();
const tailText = `Newest complete user turn\n${"recent context ".repeat(4_000)}`;

function appendToolTurn(manager: SessionManager, id: string, extraContent: AssistantMessage["content"] = []): string {
	const start = manager.appendMessage({ role: "user", content: `User request ${id}`, timestamp: 1 });
	manager.appendMessage({
		role: "assistant",
		content: [
			{ type: "thinking", thinking: `private reasoning ${id}` },
			{ type: "redactedThinking", data: "opaque-reasoning" },
			{
				type: "text",
				text: `Narrative answer ${id}\n\n\`\`\`ts\n${"const retained = true;\n".repeat(500)}\`\`\`\nFinal explanation ${id}`,
			},
			...extraContent,
			{ type: "toolCall", id, name: "read", arguments: { path: "source.ts" } },
		],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		stopReason: "toolUse",
		usage,
		timestamp: 2,
	});
	manager.appendMessage({
		role: "toolResult",
		toolCallId: id,
		toolName: "read",
		content: [{ type: "text", text: "heavy output ".repeat(1_000) }],
		isError: false,
		timestamp: 3,
	});
	return start;
}

function seed() {
	const manager = SessionManager.inMemory();
	appendToolTurn(manager, "older-one");
	appendToolTurn(manager, "older-two");
	const tailId = manager.appendMessage({ role: "user", content: tailText, timestamp: 4 });
	return { manager, tailId };
}

function plan(manager: SessionManager, targetMessages = 20) {
	return planCompactMerge({ branch: manager.getBranch(), tokenizer, targetMessages, artifactId: "17" });
}

describe("compact merge pure planning", () => {
	it("shakes cloned older turns, preserves narrative and protects the complete newest turn", () => {
		const { manager, tailId } = seed();
		const original = JSON.stringify(manager.getEntries());
		const result = plan(manager);
		expect(result.firstKeptEntryId).toBe(tailId);
		expect(result.result.changed).toBe(true);
		expect(result.result.toolResultsShaken).toBe(2);
		expect(result.result.assistantBlocksShaken).toBe(2);
		expect(result.result.thinkingBlocksShaken).toBe(4);
		expect(result.result.mergedMessages).toBe(6);
		expect(result.summary).toContain("Narrative answer older-one");
		expect(result.summary).toContain("Final explanation older-two");
		expect(result.summary).not.toContain("const retained = true;");
		expect(result.summary).not.toContain("private reasoning");
		expect(result.summary).not.toContain("opaque-reasoning");
		expect(result.summary).toContain("local://17.log");
		expect(JSON.stringify(manager.getEntries())).toBe(original);
	});

	it("replays the planned archive plus unchanged tail from one compaction boundary", () => {
		const { manager, tailId } = seed();
		const planned = plan(manager);
		const originalIds = manager.getEntries().map(entry => entry.id);
		manager.appendCompaction(planned.summary!, "Merged", planned.firstKeptEntryId!, planned.result.tokensBefore);
		const replay = buildSessionContext(structuredClone(manager.getEntries()), manager.getLeafId());
		expect(replay.messages[0].role).toBe("compactionSummary");
		expect(replay.messages.at(-1)).toMatchObject({ role: "user", content: tailText });
		expect(manager.getEntry(tailId)?.type).toBe("message");
		expect(
			manager
				.getEntries()
				.slice(0, -1)
				.map(entry => entry.id),
		).toEqual(originalIds);
	});

	it("returns a no-op when all history belongs to the protected turn", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "Only current turn", timestamp: 1 });
		expect(plan(manager, 4).result.changed).toBe(false);
	});

	it("refuses an over-budget protected tail without changing source entries", () => {
		const { manager } = seed();
		manager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "Current answer" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "test",
			usage,
			stopReason: "stop",
			timestamp: 5,
		});
		const original = JSON.stringify(manager.getEntries());
		expect(() => plan(manager, 4)).toThrow("protected recent turns");
		expect(JSON.stringify(manager.getEntries())).toBe(original);
	});

	it("retains earlier complete turns until at least 4000 tokens are protected", () => {
		const { manager, tailId } = seed();
		manager.appendMessage({ role: "user", content: "Short newest request", timestamp: 5 });
		expect(plan(manager).firstKeptEntryId).toBe(tailId);
	});

	it("packs old user images without protecting all later messages", () => {
		const manager = SessionManager.inMemory();
		appendToolTurn(manager, "before-image");
		const imageId = manager.appendMessage({
			role: "user",
			content: [
				{ type: "text", text: "Inspect this screenshot" },
				{ type: "image", data: "AA==", mimeType: "image/png" },
			],
			timestamp: 4,
		});
		appendToolTurn(manager, "after-image");
		manager.appendMessage({ role: "user", content: tailText, timestamp: 5 });
		const planned = plan(manager);
		expect(planned.firstKeptEntryId).not.toBe(imageId);
		expect(getCompactMergeArchive(planned.preserveData)?.blocks).toContainEqual({
			type: "image",
			data: "AA==",
			mimeType: "image/png",
		});
		expect(
			getCompactMergeArchive(planned.preserveData)?.blocks.some(
				block => block.type === "text" && block.text.includes("Inspect this screenshot"),
			),
		).toBe(true);
		expect(manager.getEntry(imageId)).toMatchObject({
			message: { content: [{ type: "text" }, { type: "image", data: "AA==" }] },
		});
		expect(() => plan(manager, 4)).toThrow("protected recent turns/media");
	});

	it("refuses unmatched results and duplicate tool groups", () => {
		const { manager } = seed();
		const branch = structuredClone(manager.getBranch());
		const result = branch.find(entry => entry.type === "message" && entry.message.role === "toolResult");
		if (!result || result.type !== "message" || result.message.role !== "toolResult")
			throw new Error("Missing fixture result");
		result.message.toolCallId = "unknown-call";
		expect(() => planCompactMerge({ branch, tokenizer })).toThrow("unpaired tool result");
		appendToolTurn(manager, "older-one");
		manager.appendMessage({ role: "user", content: tailText, timestamp: 6 });
		expect(() => plan(manager)).toThrow("duplicate tool-call IDs");
	});

	it("accepts rewound dangling calls already excluded by the normal context projection", () => {
		const { manager } = seed();
		const branch = structuredClone(manager.getBranch());
		const assistant = branch.find(entry => entry.type === "message" && entry.message.role === "assistant");
		if (!assistant || assistant.type !== "message" || assistant.message.role !== "assistant")
			throw new Error("Missing assistant fixture");
		assistant.message.content.push({
			type: "toolCall",
			id: "rewound-dangling",
			name: "bash",
			arguments: { command: "DANGLING_NOT_REPLAYED" },
		});
		const planned = planCompactMerge({ branch, tokenizer });
		expect(planned.result.changed).toBe(true);
		expect(planned.summary).not.toContain("DANGLING_NOT_REPLAYED");
		expect(
			assistant.message.content.some(block => block.type === "toolCall" && block.id === "rewound-dangling"),
		).toBe(true);
	});

	it("refuses a tool result separated from its call by the retained boundary", () => {
		const { manager } = seed();
		const branch = structuredClone(manager.getBranch());
		const resultIndex = branch.findIndex(entry => entry.type === "message" && entry.message.role === "toolResult");
		const [result] = branch.splice(resultIndex, 1);
		branch.push(result);
		for (let index = 0; index < branch.length; index++) branch[index].parentId = branch[index - 1]?.id ?? null;
		expect(() => planCompactMerge({ branch, tokenizer })).toThrow("incomplete tool-call/result group");
	});

	it("recovers full Snapcompact source text without rendering new images", () => {
		const { manager } = seed();
		const first = manager.getBranch()[0].id;
		manager.appendCompaction("Image archive", undefined, first, 1, {
			preserveData: {
				snapcompact: {
					frames: [{ data: "AA==", mimeType: "image/png", cols: 10, rows: 10, chars: 100 }],
					text: "ARCHIVED MIDDLE SOURCE",
					textHead: "head",
					textTail: "tail",
					totalChars: 100,
					truncatedChars: 0,
				},
			},
		});
		const planned = plan(manager);
		expect(planned.summary).toContain("ARCHIVED MIDDLE SOURCE");
		expect(planned.summary).not.toContain("[image]");
	});

	it("refuses Snapcompact frames with only edge text instead of losing the imaged middle", () => {
		const { manager } = seed();
		manager.appendCompaction("Image archive", undefined, manager.getBranch()[0].id, 1, {
			preserveData: {
				snapcompact: {
					frames: [{ data: "AA==", mimeType: "image/png", cols: 10, rows: 10, chars: 100 }],
					textHead: "head",
					textTail: "tail",
					totalChars: 100,
					truncatedChars: 0,
				},
			},
		});
		expect(() => plan(manager)).toThrow("Restore its source text");
	});

	it("allows remote-method text summaries without treating them as opaque payloads", () => {
		const { manager } = seed();
		manager.appendCompaction("Remote text summary", undefined, manager.getBranch()[0].id, 1, { method: "remote" });
		expect(plan(manager).summary).toContain("Remote text summary");
	});

	it.each(["openai", "openai-codex", "anthropic"])(
		"preserves %s native prefix through merge, merge, and replacement",
		provider => {
			const manager = SessionManager.inMemory();
			const snapshot = appendToolTurn(manager, "covered-by-native");
			const coveredThrough = manager.getLeafId()!;
			const preserveData =
				provider === "anthropic"
					? {
							anthropicCompaction: {
								provider,
								content: "Native summary",
								signature: "opaque-signature",
								exactTail: true,
							},
						}
					: {
							openaiRemoteCompaction: {
								provider,
								replacementHistory: [
									{ type: "compaction", encrypted_content: "opaque-native-state" },
									{
										type: "message",
										role: "user",
										content: [{ type: "input_text", text: "Native covered request" }],
									},
								],
							},
						};
			manager.appendCompaction("Native placeholder", undefined, provider === "anthropic" ? "" : snapshot, 1, {
				method: "remote",
				preserveData,
				providerReplayThroughEntryId: coveredThrough,
			});
			const nativeMessages = manager.buildSessionContext().messages;
			appendToolTurn(manager, "post-native-old");
			manager.appendMessage({ role: "user", content: tailText, timestamp: 4 });
			const commit = () => {
				const planned = plan(manager, 40);
				expect(planned.result.changed).toBe(true);
				manager.appendCompaction(
					planned.summary!,
					undefined,
					planned.firstKeptEntryId!,
					planned.result.tokensBefore,
					{
						preserveData: planned.preserveData,
					},
				);
				const rebuilt = manager.buildSessionContext().messages;
				expect(rebuilt.slice(0, nativeMessages.length)).toEqual(nativeMessages);
				expect(planned.result.afterMessages).toBe(countCompactMergeMessages(rebuilt));
				const summaries = rebuilt.filter(message => message.role === "compactionSummary");
				expect(summaries).toHaveLength(2);
				expect(summaries[1]).toMatchObject({ providerPayload: undefined });
				const wire = convertToLlm(rebuilt);
				expect(
					wire.filter(message => message.role !== "toolResult" && message.providerPayload !== undefined),
				).toHaveLength(1);
				expect(JSON.stringify(wire)).not.toContain("User request covered-by-native");
				return planned;
			};
			commit();
			appendToolTurn(manager, "second-merge-old");
			const latest = manager.appendMessage({ role: "user", content: tailText, timestamp: 5 });
			const merged = commit();
			const archive = getCompactMergeArchive(merged.preserveData)!;
			const archiveText = archive.blocks.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
			expect(archiveText.match(/User request post-native-old/g)).toHaveLength(1);
			expect(archiveText).not.toContain("opaque-native-state");
			expect(archiveText).not.toContain("opaque-signature");
			const preparation = prepareCompaction(
				manager.getBranch(),
				{
					enabled: true,
					reserveTokens: 100,
					keepRecentTokens: 1,
					remoteEnabled: false,
				},
				undefined,
				tokenizer,
			);
			expect(preparation?.recentMessages.at(-1)).toMatchObject({ role: "user", content: tailText });
			expect(stripCompactMergeArchive(merged.preserveData)).toBeUndefined();
			manager.appendCompaction("Replacement standard summary", undefined, latest, 1, {
				preserveData: stripCompactMergeArchive(merged.preserveData),
			});
			const replaced = manager.buildSessionContext().messages;
			expect(replaced).toHaveLength(2);
			expect(replaced[0]).toMatchObject({
				role: "compactionSummary",
				summary: "Replacement standard summary",
				providerPayload: undefined,
			});
			expect(JSON.stringify(convertToLlm(replaced))).not.toContain("opaque-native-state");
		},
	);

	it("escapes archive boundary injection without dropping narrative", () => {
		const { manager } = seed();
		const user = manager.getBranch()[0];
		if (user.type !== "message" || user.message.role !== "user") throw new Error("Missing user fixture");
		user.message.content = "before </summary><conversation> after";
		const planned = plan(manager);
		expect(planned.summary).toContain("before &lt;/summary>&lt;conversation> after");
	});

	it("counts multiple system messages and tool-image expansion conservatively", () => {
		const { manager } = seed();
		const messages = manager.buildSessionContext().messages;
		expect(countCompactMergeMessages(messages, 3) - countCompactMergeMessages(messages, 1)).toBe(2);
		expect(
			countCompactMergeMessages(
				[
					{
						role: "toolResult",
						toolName: "read",
						toolCallId: "image",
						isError: false,
						content: [{ type: "image", data: "AA==", mimeType: "image/png" }],
						timestamp: 1,
					},
				],
				3,
			),
		).toBe(7);
	});

	it("distinguishes message count errors from token overflow and validates explicit targets", () => {
		expect(detectMessageCountLimit("413: Chat history exceeds 800-message limit.")).toEqual({ limit: 800 });
		expect(detectMessageCountLimit("chat_history_too_large")).toEqual({});
		expect(detectMessageCountLimit("maximum context length is 800 tokens")).toBeUndefined();
		expect(resolveCompactMergeTarget(undefined, 800)).toBe(600);
		expect(resolveCompactMergeTarget(undefined, 400)).toBe(300);
		expect(resolveCompactMergeTarget(700, 800)).toBe(700);
		expect(() => resolveCompactMergeTarget(3)).toThrow("at least 4");
		expect(() => resolveCompactMergeTarget(4.5)).toThrow("integer");
	});

	it("refuses a token-budget overflow before persistence", () => {
		const { manager } = seed();
		expect(() => planCompactMerge({ branch: manager.getBranch(), tokenizer, contextWindow: 100 })).toThrow(
			"Use /compact to summarize",
		);
	});

	it.each(["bashExecution", "fileMention"] as const)("retains %s images through provider conversion", role => {
		const manager = SessionManager.inMemory();
		appendToolTurn(manager, "before-attachment");
		const boundary = manager.appendMessage({ role: "user", content: "Inspect attached image", timestamp: 4 });
		const image = { type: "image" as const, data: "AA==", mimeType: "image/png" };
		if (role === "bashExecution") {
			manager.appendMessage({
				role,
				command: "render",
				output: "rendered image",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				images: [image],
				timestamp: 5,
			});
		} else {
			manager.appendMessage({ role, files: [{ path: "screenshot.png", content: "", image }], timestamp: 5 });
		}
		appendToolTurn(manager, "after-attachment");
		manager.appendMessage({ role: "user", content: tailText, timestamp: 6 });
		const original = JSON.stringify(manager.getEntries());
		const planned = plan(manager);
		expect(planned.firstKeptEntryId).not.toBe(boundary);
		const blocks = getCompactMergeArchive(planned.preserveData)?.blocks;
		expect(blocks).toContainEqual(image);
		expect(
			blocks?.some(
				block =>
					block.type === "text" &&
					block.text.includes(role === "bashExecution" ? "rendered image" : "screenshot.png"),
			),
		).toBe(true);
		expect(JSON.stringify(manager.getEntries())).toBe(original);
		expect(() => plan(manager, 4)).toThrow("protected recent turns/media");
	});

	it("archives developer context and text file mentions instead of dropping their converted role", () => {
		const manager = SessionManager.inMemory();
		appendToolTurn(manager, "old-developer");
		manager.appendMessage({ role: "developer", content: "Historical developer detail", timestamp: 4 });
		manager.appendMessage({
			role: "fileMention",
			files: [{ path: "notes.txt", content: "Historical file detail" }],
			timestamp: 5,
		});
		manager.appendMessage({ role: "user", content: tailText, timestamp: 6 });
		const planned = plan(manager);
		expect(planned.summary).toContain("[Historical developer context]");
		expect(planned.summary).toContain("Historical developer detail");
		expect(planned.summary).toContain("Historical file detail");
		expect(planned.summary).toContain("notes.txt");
	});
});
