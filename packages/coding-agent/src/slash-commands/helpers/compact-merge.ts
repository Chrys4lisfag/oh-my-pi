import { MIN_COMPACT_MERGE_TARGET_MESSAGES } from "../../session/compact-merge-types";

export function parseCompactMergeTarget(args: string): number | undefined {
	const input = args.trim();
	if (!input) return undefined;
	if (!/^\d+$/.test(input))
		throw new Error(
			`Usage: /compact-merge [target-message-count]. The target must be an integer of at least ${MIN_COMPACT_MERGE_TARGET_MESSAGES}.`,
		);
	const target = Number(input);
	if (!Number.isSafeInteger(target) || target < MIN_COMPACT_MERGE_TARGET_MESSAGES)
		throw new Error(`Target message count must be an integer of at least ${MIN_COMPACT_MERGE_TARGET_MESSAGES}.`);
	return target;
}
