import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { LazyFrameData } from "@oh-my-pi/snapcompact";
import { isBlobRef } from "./blob-store";

export const COMPACT_MERGE_ARCHIVE_KEY = "compactMergeArchive";

const COMPACT_MERGE_SUMMARY_CHUNK_CHARS = 512;

export interface CompactMergeArchive {
	version: 1;
	blocks: (TextContent | ImageContent)[];
	nativePrefix?: { entryId: string; messageCount: number };
}

export function isCompactMergeArchiveBlock(block: unknown): block is TextContent | ImageContent {
	if (!isRecord(block)) return false;
	if (block.type === "text") {
		return typeof block.text === "string" && Object.keys(block).every(key => key === "type" || key === "text");
	}
	return (
		block.type === "image" &&
		typeof block.data === "string" &&
		block.data.length > 0 &&
		typeof block.mimeType === "string" &&
		block.mimeType.startsWith("image/") &&
		(block.detail === undefined || ["auto", "low", "high", "original"].includes(String(block.detail))) &&
		Object.keys(block).every(key => key === "type" || key === "data" || key === "mimeType" || key === "detail")
	);
}

export function getCompactMergeArchive(preserveData: unknown): CompactMergeArchive | undefined {
	if (!isRecord(preserveData) || !Object.hasOwn(preserveData, COMPACT_MERGE_ARCHIVE_KEY)) return undefined;
	const archive = preserveData[COMPACT_MERGE_ARCHIVE_KEY];
	if (
		!isRecord(archive) ||
		archive.version !== 1 ||
		!Array.isArray(archive.blocks) ||
		archive.blocks.length === 0 ||
		!archive.blocks.every(isCompactMergeArchiveBlock)
	) {
		throw new Error("Compact merge archive contains unsupported or invalid content; no history was changed.");
	}
	if (
		archive.nativePrefix !== undefined &&
		(!isRecord(archive.nativePrefix) ||
			typeof archive.nativePrefix.entryId !== "string" ||
			archive.nativePrefix.entryId.length === 0 ||
			!Number.isSafeInteger(archive.nativePrefix.messageCount) ||
			Number(archive.nativePrefix.messageCount) < 1)
	) {
		throw new Error("Compact merge archive contains an invalid native replay anchor; no history was changed.");
	}
	return {
		version: 1,
		blocks: archive.blocks,
		nativePrefix: archive.nativePrefix as CompactMergeArchive["nativePrefix"],
	};
}

export function stripCompactMergeArchive(
	preserveData: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
	if (!preserveData || !Object.hasOwn(preserveData, COMPACT_MERGE_ARCHIVE_KEY)) return preserveData;
	const { [COMPACT_MERGE_ARCHIVE_KEY]: _archive, ...remaining } = preserveData;
	if (getCompactMergeArchive(preserveData)?.nativePrefix) {
		delete remaining.openaiRemoteCompaction;
		delete remaining.anthropicCompaction;
	}
	return Object.keys(remaining).length > 0 ? remaining : undefined;
}

export function splitCompactMergeTextBlocks(blocks: (TextContent | ImageContent)[]): (TextContent | ImageContent)[] {
	const chunks: (TextContent | ImageContent)[] = [];
	for (const block of blocks) {
		if (block.type !== "text" || block.text.length <= COMPACT_MERGE_SUMMARY_CHUNK_CHARS) {
			chunks.push(block);
			continue;
		}
		for (let start = 0; start < block.text.length;) {
			let end = Math.min(start + COMPACT_MERGE_SUMMARY_CHUNK_CHARS, block.text.length);
			const lastCodeUnit = block.text.charCodeAt(end - 1);
			if (end < block.text.length && lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) end--;
			chunks.push({ type: "text", text: block.text.slice(start, end) });
			start = end;
		}
	}
	return chunks;
}

export function compactMergeHistoryBlocks(
	preserveData: unknown,
	resolveImageData?: (data: string) => LazyFrameData | undefined,
): (TextContent | ImageContent)[] | undefined {
	const archive = getCompactMergeArchive(preserveData);
	return archive?.blocks.map(block => {
		if (block.type !== "image" || !isBlobRef(block.data) || !resolveImageData) return block;
		const data = resolveImageData(block.data)?.read();
		if (!data || isBlobRef(data)) {
			throw new Error(
				"Compact merge archive image blob is unavailable; restore the session blob before continuing.",
			);
		}
		return { ...block, data };
	});
}
