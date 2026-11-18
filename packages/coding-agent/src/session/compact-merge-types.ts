import { spillUrl } from "@oh-my-pi/pi-utils";
export const DEFAULT_COMPACT_MERGE_TARGET_MESSAGES = 600;
export const MIN_COMPACT_MERGE_TARGET_MESSAGES = 4;

export interface CompactMergeResult {
	beforeMessages: number;
	afterMessages: number;
	targetMessages: number;
	detectedLimit?: number;
	mergedMessages: number;
	toolResultsShaken: number;
	assistantBlocksShaken: number;
	thinkingBlocksShaken: number;
	tokensBefore: number;
	tokensAfter: number;
	artifactId?: string;
	changed: boolean;
	countKind: "conservative" | "wire";
}

export function detectMessageCountLimit(error: string | undefined): { limit?: number } | undefined {
	if (!error) return undefined;
	const match = /\b(\d+)-message limit\b/i.exec(error);
	if (match) {
		const limit = Number(match[1]);
		if (Number.isSafeInteger(limit) && limit > 0) return { limit };
	}
	return /\bchat_history_too_large\b/i.test(error) ? {} : undefined;
}

export function resolveCompactMergeTarget(target: number | undefined, detectedLimit?: number): number {
	if (target !== undefined) {
		if (!Number.isSafeInteger(target) || target < MIN_COMPACT_MERGE_TARGET_MESSAGES) {
			throw new Error(`Compact merge target must be an integer of at least ${MIN_COMPACT_MERGE_TARGET_MESSAGES}.`);
		}
		return target;
	}
	return detectedLimit === undefined
		? DEFAULT_COMPACT_MERGE_TARGET_MESSAGES
		: Math.max(
				MIN_COMPACT_MERGE_TARGET_MESSAGES,
				Math.min(DEFAULT_COMPACT_MERGE_TARGET_MESSAGES, Math.floor(detectedLimit * 0.75)),
			);
}

export function formatCompactMergeResult(result: CompactMergeResult): string {
	const counts = result.countKind === "wire" ? "wire messages" : "estimated messages (conservative bound)";
	if (!result.changed)
		return `Compact merge: no eligible older turns; ${result.beforeMessages} ${counts}, target ${result.targetMessages}.`;
	return `Compact merge: ${result.beforeMessages} → ${result.afterMessages} ${counts} (target ${result.targetMessages}); ${result.mergedMessages} messages archived; ${result.toolResultsShaken} tool results, ${result.assistantBlocksShaken} assistant blocks, ${result.thinkingBlocksShaken} thinking blocks shaken. Estimated tokens: ${result.tokensBefore} → ${result.tokensAfter}.${result.artifactId ? ` Recovery: ${spillUrl(result.artifactId)}.` : ""}`;
}
