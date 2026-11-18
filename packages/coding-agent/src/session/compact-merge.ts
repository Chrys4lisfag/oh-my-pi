import { type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	AGGRESSIVE_SHAKE_CONFIG,
	applyShakeRegions,
	collectShakeRegions,
	getAnthropicCompactionPayload,
	escapeSummaryBoundaryTags,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { ImageContent, Message, TextContent } from "@oh-my-pi/pi-ai";
import { getOpenAIResponsesHistoryItems } from "@oh-my-pi/pi-ai/utils";
import { isRecord, spillUrl } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import archivePreamble from "../prompts/system/compact-merge-archive.md" with { type: "text" };
import { CONTEXT_NOTES_ENTRY_TYPE } from "./context-notes";
import { compactMergeHistoryBlocks, getCompactMergeArchive, isCompactMergeArchiveBlock } from "./compact-merge-archive";
import { type CompactMergeResult, resolveCompactMergeTarget } from "./compact-merge-types";
import { convertToLlm, createCompactionSummaryMessage } from "./messages";
import {
	buildSessionContext,
	getOpenAiRemoteCompactionPayload,
	type BuildSessionContextOptions,
} from "./session-context";
import type { SessionEntry } from "./session-entries";

export interface CompactMergePlan {
	result: CompactMergeResult;
	summary?: string;
	preserveData?: Record<string, unknown>;
	firstKeptEntryId?: string;
}

/** Includes the system message and a next-user-message reservation; providers may coalesce blocks. */
export function countCompactMergeMessages(messages: AgentMessage[], systemMessageCount = 1): number {
	let count = Math.max(0, systemMessageCount) + 1;
	for (const message of convertToLlm(messages)) {
		const blocks = typeof message.content === "string" ? 1 : Math.max(1, message.content.length);
		const native =
			message.role !== "toolResult" && message.providerPayload?.type === "openaiResponsesHistory"
				? (getOpenAIResponsesHistoryItems(message.providerPayload, message.providerPayload.provider ?? "")
						?.length ?? 0)
				: 0;
		count += Math.max(blocks + (message.role === "assistant" ? 1 : message.role === "toolResult" ? 2 : 0), native);
	}
	return count;
}

function contextMessages(entries: SessionEntry[]): AgentMessage[] {
	const projected = entries.map((entry, index) => ({ ...entry, parentId: entries[index - 1]?.id ?? null }));
	return buildSessionContext(projected, projected.at(-1)?.id ?? null).messages;
}

function containsUnsupportedMedia(message: AgentMessage): boolean {
	if (message.role === "toolResult") {
		if (message.providerMetadata?.type === "computer") return true;
		if (
			isRecord(message.details) &&
			Array.isArray(message.details.images) &&
			message.details.images.some(image => isRecord(image) && image.type === "image")
		)
			return true;
	}
	return convertToLlm([message]).some(
		converted =>
			Array.isArray(converted.content) &&
			converted.content.some(
				block =>
					(block.type !== "text" &&
						block.type !== "image" &&
						block.type !== "thinking" &&
						block.type !== "redactedThinking" &&
						block.type !== "toolCall") ||
					(block.type === "image" && !isCompactMergeArchiveBlock(block)) ||
					(block.type === "toolCall" && block.providerMetadata !== undefined),
			),
	);
}

function isUserTurn(entry: SessionEntry): boolean {
	return (
		(entry.type === "message" && entry.message.role === "user") ||
		(entry.type === "custom_message" && entry.attribution === "user")
	);
}

export function escapeArchiveText(text: string): string {
	return escapeSummaryBoundaryTags(text).replace(/<\s*\/?\s*summary\s*>/gi, tag => `&lt;${tag.slice(1)}`);
}

const serializeOptions: snapcompact.SerializeOptions = {
	includeThinking: false,
	dimToolResults: false,
	toolResultMaxChars: Number.MAX_SAFE_INTEGER,
	toolArgMaxChars: Number.MAX_SAFE_INTEGER,
	toolCallMaxChars: Number.MAX_SAFE_INTEGER,
};

function serializeArchiveBlocks(messages: Message[]): (TextContent | ImageContent)[] {
	const blocks: (TextContent | ImageContent)[] = [];
	const pending: string[] = [];
	const flushText = () => {
		if (pending.length === 0) return;
		blocks.push({ type: "text", text: escapeArchiveText(pending.join("\n\n")) });
		pending.length = 0;
	};
	for (const [index, message] of messages.entries()) {
		if (typeof message.content === "string" || !message.content.some(block => block.type === "image")) {
			pending.push(snapcompact.serializeConversation([message], serializeOptions));
			continue;
		}
		const scope =
			message.role === "toolResult" ? `toolResult ${message.toolName} call ${message.toolCallId}` : message.role;
		pending.push(`[Historical message ${index + 1}: ${scope}]`);
		for (const block of message.content) {
			if (block.type === "image") {
				flushText();
				blocks.push(block);
			} else {
				pending.push(
					snapcompact.serializeConversation([{ ...message, content: [block] } as Message], serializeOptions),
				);
			}
		}
	}
	flushText();
	return blocks;
}

export function planCompactMerge(options: {
	branch: SessionEntry[];
	tokenizer: Tokenizer;
	targetMessages?: number;
	detectedLimit?: number;
	artifactId?: string;
	contextWindow?: number;
	systemTokens?: number;
	systemMessageCount?: number;
	resolveFrameData?: BuildSessionContextOptions["resolveFrameData"];
}): CompactMergePlan {
	const { branch, tokenizer } = options;
	const targetMessages = resolveCompactMergeTarget(options.targetMessages, options.detectedLimit);
	const originalMessages = buildSessionContext(branch, branch.at(-1)?.id ?? null, undefined, {
		resolveFrameData: options.resolveFrameData,
	}).messages;
	const tokensBefore = tokenizer.countMessages(originalMessages) + (options.systemTokens ?? 0);
	const beforeMessages = countCompactMergeMessages(originalMessages, options.systemMessageCount);
	const result: CompactMergeResult = {
		beforeMessages,
		afterMessages: beforeMessages,
		targetMessages,
		detectedLimit: options.detectedLimit,
		mergedMessages: 0,
		toolResultsShaken: 0,
		assistantBlocksShaken: 0,
		thinkingBlocksShaken: 0,
		tokensBefore,
		tokensAfter: tokensBefore,
		changed: false,
		countKind: "conservative",
	};
	const resetIndex = branch.findLastIndex(entry => entry.type === "reset_boundary");
	const compactIndex = branch.findLastIndex(entry => entry.type === "compaction");
	const previous = compactIndex > resetIndex ? branch[compactIndex] : undefined;
	const previousArchive = previous?.type === "compaction" ? getCompactMergeArchive(previous.preserveData) : undefined;
	const nativePayload =
		previous?.type === "compaction" &&
		(getOpenAiRemoteCompactionPayload(previous) ?? getAnthropicCompactionPayload(previous.preserveData));
	let nativePrefix = previousArchive?.nativePrefix;
	let nativeMessages: AgentMessage[] = [];
	let active: SessionEntry[];
	if (previous?.type === "compaction") {
		const replayThrough = branch.findIndex(entry => entry.id === previous.providerReplayThroughEntryId);
		const kept =
			nativePayload && !nativePrefix && getOpenAiRemoteCompactionPayload(previous)
				? replayThrough >= 0 && replayThrough < compactIndex
					? replayThrough + 1
					: compactIndex
				: previous.firstKeptEntryId === "" && replayThrough >= 0 && replayThrough < compactIndex
					? replayThrough + 1
					: branch.findIndex(entry => entry.id === previous.firstKeptEntryId);
		active = [
			...(kept >= 0 && kept < compactIndex ? branch.slice(kept, compactIndex) : []),
			...branch.slice(compactIndex + 1),
		];
	} else {
		active = branch.slice(resetIndex + 1);
	}
	active = active.filter(entry => entry.type !== "compaction" && entry.type !== "reset_boundary");
	if (nativePayload && !nativePrefix && previous?.type === "compaction") {
		const firstUser = active.findIndex(isUserTurn);
		const protectedEntries = firstUser >= 0 ? firstUser : active.length;
		const protectedEntry = active[protectedEntries - 1];
		const prefixEntryId =
			protectedEntry && branch.indexOf(protectedEntry) > compactIndex ? protectedEntry.id : previous.id;
		active = active.slice(protectedEntries);
		const messageCount =
			originalMessages.filter(
				message => message.role !== "custom" || message.customType !== CONTEXT_NOTES_ENTRY_TYPE,
			).length - contextMessages(active).length;
		nativePrefix = { entryId: prefixEntryId, messageCount };
	}
	if (nativePrefix) {
		const anchorIndex = branch.findIndex(entry => entry.id === nativePrefix.entryId);
		if (anchorIndex < 0 || (anchorIndex >= compactIndex && previousArchive?.nativePrefix)) {
			throw new Error("Compact merge native replay anchor is unavailable; no history was changed.");
		}
		const anchored = branch.slice(0, anchorIndex + 1);
		nativeMessages = buildSessionContext(anchored, nativePrefix.entryId, undefined, {
			resolveFrameData: options.resolveFrameData,
		})
			.messages.filter(message => message.role !== "custom" || message.customType !== CONTEXT_NOTES_ENTRY_TYPE)
			.slice(0, nativePrefix.messageCount);
	}
	const nativeMessageCost = countCompactMergeMessages(nativeMessages, 0) - 1;
	const turns = active.flatMap((entry, index) => (isUserTurn(entry) ? [index] : []));
	if (turns.length === 0) {
		if (beforeMessages > targetMessages)
			throw new Error(
				"Compact merge cannot find a complete user-turn boundary. Start a new session or use /compact.",
			);
		return { result };
	}
	const prefixImageCounts = [0];
	for (const entry of active) {
		const converted = convertToLlm(contextMessages([entry]));
		const images = converted.reduce(
			(count, message) =>
				count +
				(Array.isArray(message.content) ? message.content.filter(block => block.type === "image").length : 0),
			0,
		);
		prefixImageCounts.push(prefixImageCounts[prefixImageCounts.length - 1] + images);
	}
	const archiveMessageCost = (end: number): number => {
		const imageCount = prefixImageCounts[end];
		if (nativePrefix)
			return nativeMessageCost + 2 + (previousArchive?.blocks.length ?? 0) + (end > 0 ? 2 * imageCount + 1 : 0);
		if (previousArchive) return 1 + previousArchive.blocks.length + (end > 0 ? 2 * imageCount + 1 : 0);
		return imageCount > 0 ? 2 + 2 * imageCount + (previous ? 1 : 0) : 1;
	};
	let cut = turns[turns.length - 1];
	for (
		let index = turns.length - 2;
		index >= 0 && tokenizer.countMessages(contextMessages(active.slice(cut))) < AGGRESSIVE_SHAKE_CONFIG.protectTokens;
		index--
	) {
		const candidate = turns[index];
		if (
			candidate === 0 ||
			countCompactMergeMessages(contextMessages(active.slice(candidate)), options.systemMessageCount) +
				archiveMessageCost(candidate) >
				targetMessages
		)
			break;
		cut = candidate;
	}
	let unsupportedMedia = false;
	for (let index = 0; index < cut; index++) {
		const entry = active[index];
		const messages = entry.type === "message" ? [entry.message] : contextMessages([entry]);
		if (!messages.some(containsUnsupportedMedia)) continue;
		unsupportedMedia = true;
		cut = turns.findLast(start => start <= index) ?? 0;
		break;
	}
	const tail = active.slice(cut);
	const tailMessages = contextMessages(tail);
	const afterMessages = countCompactMergeMessages(tailMessages, options.systemMessageCount) + archiveMessageCost(cut);
	if (cut === 0) {
		if (beforeMessages > targetMessages)
			throw new Error(
				unsupportedMedia
					? "Compact merge cannot archive unsupported opaque media in older history. Use /compact with a compatible provider or start a new session; no history was changed."
					: "Compact merge cannot archive a complete older turn: no earlier user-turn boundary exists. Use /compact or start a new session; no history was changed.",
			);
		return { result };
	}
	if (afterMessages > targetMessages) {
		throw new Error(
			`Compact merge cannot fit the protected recent turns/media: at least ${afterMessages} estimated messages including archive/system/next turn, target ${targetMessages}. Increase the target or start a new session; no history was changed.`,
		);
	}
	const prefix = structuredClone(active.slice(0, cut));
	const calls = new Map<string, number>();
	const results = new Map<string, number>();
	for (const [index, entry] of active.entries()) {
		if (entry.type !== "message") continue;
		if (entry.message.role === "assistant") {
			for (const block of entry.message.content) {
				if (block.type !== "toolCall") continue;
				if (calls.has(block.id))
					throw new Error("Compact merge found duplicate tool-call IDs. Repair the tool history before retrying.");
				calls.set(block.id, index);
			}
		} else if (entry.message.role === "toolResult") {
			if (results.has(entry.message.toolCallId))
				throw new Error("Compact merge found duplicate tool-result IDs. Repair the tool history before retrying.");
			results.set(entry.message.toolCallId, index);
		}
	}
	for (const [id, index] of calls) {
		const paired = results.get(id);
		if (paired !== undefined && index < cut !== paired < cut) {
			throw new Error(
				"Compact merge cannot split an incomplete tool-call/result group. Finish or repair the tool turn before retrying.",
			);
		}
	}
	for (const id of results.keys()) {
		if (!calls.has(id))
			throw new Error(
				"Compact merge found an unpaired tool result. Repair the history or use /compact before retrying.",
			);
	}
	let previousText = "";
	let previousBlocks: (TextContent | ImageContent)[] | undefined;
	if (previous?.type === "compaction") {
		previousBlocks = getCompactMergeArchive(previous.preserveData)?.blocks;
		const archive = snapcompact.getPreservedArchive(previous.preserveData);
		if (!previousBlocks && !nativePrefix && archive) {
			if (archive.frames.length > 0 && !archive.text) {
				throw new Error(
					"Compact merge cannot recover the complete Snapcompact image archive from text edges. Restore its source text or use a vision-capable /compact; no history was changed.",
				);
			}
			previousText = snapcompact.archiveSourceText(archive) ?? previous.summary;
		} else if (!previousBlocks && !nativePrefix) {
			previousText = previous.summary;
		}
	}
	const recovery = options.artifactId ? spillUrl(options.artifactId) : "the original session journal";
	const regions = collectShakeRegions(prefix, tokenizer, { ...AGGRESSIVE_SHAKE_CONFIG, protectTokens: 0 }).filter(
		region =>
			region.kind === "toolResult" || (region.entry.type === "message" && region.entry.message.role === "assistant"),
	);
	applyShakeRegions(
		regions.map(region => {
			const replacement = `[Archived ${region.kind === "toolResult" ? "tool output" : "assistant block"}; recovery: ${recovery}; entry ${region.entry.id}]`;
			return { region, replacement, replacementTokens: tokenizer.countTokens(replacement) };
		}),
	);
	for (const region of regions) {
		if (region.kind === "toolResult") result.toolResultsShaken++;
		else result.assistantBlocksShaken++;
	}
	for (const entry of prefix) {
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const content = entry.message.content.filter(
			block => block.type !== "thinking" && block.type !== "redactedThinking",
		);
		result.thinkingBlocksShaken += entry.message.content.length - content.length;
		entry.message.content = content;
	}
	const serializedMessages = convertToLlm(contextMessages(prefix)).map(message => {
		if (message.role === "developer") {
			const content =
				typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
			return {
				role: "user" as const,
				content: [{ type: "text" as const, text: "[Historical developer context]" }, ...content],
				timestamp: message.timestamp,
			};
		}
		return message.role === "toolResult" && message.useless ? { ...message, useless: false } : message;
	});
	const hasImages = serializedMessages.some(
		message => Array.isArray(message.content) && message.content.some(block => block.type === "image"),
	);
	const lead = `${archivePreamble.trim()}\n\nRecovery: ${recovery}`;
	let summary: string;
	let preserveData: Record<string, unknown> | undefined;
	if (previousBlocks || hasImages || nativePrefix) {
		const blocks: (TextContent | ImageContent)[] = [
			...(previousBlocks ??
				(previousText ? [{ type: "text" as const, text: escapeArchiveText(previousText) }] : [])),
			...serializeArchiveBlocks(serializedMessages),
		];
		preserveData = {
			...(nativePrefix && previous?.type === "compaction" ? previous.preserveData : {}),
			compactMergeArchive: { version: 1, blocks, ...(nativePrefix ? { nativePrefix } : {}) },
		};
		summary = lead;
	} else {
		const serialized = snapcompact.serializeConversation(serializedMessages, serializeOptions);
		summary = `${lead}\n\n${escapeArchiveText([previousText, serialized].filter(Boolean).join("\n\n"))}`;
	}
	const archiveMessage = createCompactionSummaryMessage(summary, tokensBefore, new Date(0).toISOString(), {
		blocks: compactMergeHistoryBlocks(preserveData, options.resolveFrameData),
		archiveKind: preserveData ? "messages" : undefined,
	});
	const projectedMessages = [...nativeMessages, archiveMessage, ...tailMessages];
	const packedMessages = countCompactMergeMessages(projectedMessages, options.systemMessageCount);
	if (packedMessages > targetMessages) {
		throw new Error(
			`Compact merge cannot fit the protected recent turns/media and preserved archive images: at least ${packedMessages} estimated messages, target ${targetMessages}. Increase the target or start a new session; no history was changed.`,
		);
	}
	const tokensAfter = tokenizer.countMessages(convertToLlm(projectedMessages)) + (options.systemTokens ?? 0);
	if (options.contextWindow && tokensAfter >= options.contextWindow) {
		throw new Error(
			`Compact merge would still require approximately ${tokensAfter} tokens, above the ${options.contextWindow}-token context window. Use /compact to summarize instead; no history was changed.`,
		);
	}
	result.afterMessages = packedMessages;
	result.tokensAfter = tokensAfter;
	result.mergedMessages = contextMessages(prefix).length;
	result.changed = true;
	result.artifactId = options.artifactId;
	return { result, summary, preserveData, firstKeptEntryId: tail[0].id };
}
