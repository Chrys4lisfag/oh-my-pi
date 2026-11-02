import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { SessionEntry, SessionMessageEntry } from "./session-entries";
import { sanitizeEditedMessage } from "./session-edit-codec";
import { sanitizeAssistantForReparentedHistory } from "./messages";

export interface MessageDeleteSnapshot {
	readonly entryId: string;
	readonly sessionId: string;
	readonly sessionFile: string | undefined;
	readonly preview: string;
	readonly description: string;
	readonly affectedEntryIds: readonly string[];
}

export interface MessageDeletePlan {
	readonly removedEntryIds: ReadonlySet<string>;
	readonly updatedMessages: ReadonlyMap<string, AssistantMessage>;
	readonly description: string;
	readonly preview: string;
}

export function planMessageDelete(entries: readonly SessionEntry[], entryId: string): MessageDeletePlan {
	const byId = new Map(entries.map(entry => [entry.id, entry]));
	const selected = byId.get(entryId);
	if (!selected || (selected.type !== "message" && selected.type !== "custom_message")) {
		throw new Error(`Entry ${entryId} is not a deletable message.`);
	}
	const removedEntryIds = new Set([entryId]);
	const updatedMessages = new Map<string, AssistantMessage>();
	const ownerOf = (result: SessionMessageEntry, callId: string): SessionMessageEntry | undefined => {
		let parentId = result.parentId;
		const seen = new Set<string>();
		while (parentId !== null) {
			if (seen.has(parentId))
				throw new Error("Cannot delete from a cyclic message branch. Repair the session first.");
			seen.add(parentId);
			const parent = byId.get(parentId);
			if (!parent)
				throw new Error(
					`Cannot resolve tool call ${callId}: missing ancestor ${parentId}. Repair the session first.`,
				);
			if (parent.type === "message" && parent.message.role === "assistant") {
				const calls = parent.message.content.filter(block => block.type === "toolCall" && block.id === callId);
				if (calls.length > 1) {
					throw new Error(
						`Tool call ${callId} is duplicated in message ${parent.id}. Repair the duplicate call IDs before deleting.`,
					);
				}
				if (calls.length === 1) return parent;
			}
			parentId = parent.parentId;
		}
		return undefined;
	};
	let ownerId: string | undefined;
	let callId: string | undefined;
	if (selected.type === "message" && selected.message.role === "assistant") {
		if (selected.message.content.some(block => block.type === "toolCall")) ownerId = selected.id;
	} else if (selected.type === "message" && selected.message.role === "toolResult") {
		callId = selected.message.toolCallId;
		const owner = ownerOf(selected, callId);
		if (owner?.message.role === "assistant") {
			ownerId = owner.id;
			const message = sanitizeEditedMessage({
				...owner.message,
				content: owner.message.content.filter(block => block.type !== "toolCall" || block.id !== callId),
			});
			if (message.stopReason === "toolUse" && !message.content.some(block => block.type === "toolCall")) {
				message.stopReason = "stop";
			}
			if (message.content.length === 0) removedEntryIds.add(owner.id);
			else updatedMessages.set(owner.id, message);
		}
	}
	if (ownerId) {
		for (const entry of entries) {
			if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
			if (callId !== undefined && entry.message.toolCallId !== callId) continue;
			if (ownerOf(entry, entry.message.toolCallId)?.id === ownerId) removedEntryIds.add(entry.id);
		}
	}
	const labelIds: string[] = [];
	for (const entry of entries) {
		if (entry.type === "label" && removedEntryIds.has(entry.targetId)) {
			labelIds.push(entry.id);
		}
	}
	for (const id of labelIds) removedEntryIds.add(id);
	const reparentedAssistantIds: string[] = [];
	for (const entry of entries) {
		if (
			entry.type !== "message" ||
			entry.message.role !== "assistant" ||
			removedEntryIds.has(entry.id) ||
			entry.parentId === null ||
			!removedEntryIds.has(entry.parentId)
		)
			continue;
		const message = sanitizeEditedMessage(
			sanitizeAssistantForReparentedHistory(updatedMessages.get(entry.id) ?? entry.message),
		);
		if (message.content.length === 0) {
			throw new Error(
				`Cannot delete this message: reparenting assistant ${entry.id} would leave only invalid provider replay content. Delete that assistant message first.`,
			);
		}
		updatedMessages.set(entry.id, message);
		reparentedAssistantIds.push(entry.id);
	}
	for (const entry of entries) {
		if (entry.type === "compaction") {
			for (const id of [entry.firstKeptEntryId, entry.providerReplayThroughEntryId]) {
				if (id && (removedEntryIds.has(id) || updatedMessages.has(id))) {
					throw new Error(
						`Cannot delete this message: compaction ${entry.id} references ${id}. Fork into a new session before that compaction and retry there.`,
					);
				}
			}
		}
		if (entry.type === "branch_summary" && removedEntryIds.has(entry.fromId)) {
			throw new Error(
				`Cannot delete this message: branch summary ${entry.id} references ${entry.fromId}. Fork into a new session on the message's branch without that summary and retry there.`,
			);
		}
	}
	const linkedIds = [...removedEntryIds].filter(id => id !== entryId && !labelIds.includes(id));
	const description = [`Permanently delete selected message ${entryId}.`];
	const linkedResultIds = linkedIds.filter(id => {
		const entry = byId.get(id);
		return entry?.type === "message" && entry.message.role === "toolResult";
	});
	if (linkedResultIds.length)
		description.push(
			`Also delete ${linkedResultIds.length} linked tool-result message(s): ${linkedResultIds.join(", ")}.`,
		);
	if (ownerId && ownerId !== entryId && removedEntryIds.has(ownerId))
		description.push(`Also delete now-empty assistant message ${ownerId} after removing its tool call ${callId}.`);
	if (ownerId && callId !== undefined && updatedMessages.has(ownerId))
		description.push(
			`Remove tool call ${callId} from assistant message ${ownerId} and clear its provider replay metadata.`,
		);
	if (reparentedAssistantIds.length)
		description.push(
			`Clear provider replay metadata and replay-only blocks from ${reparentedAssistantIds.length} reparented assistant message(s): ${reparentedAssistantIds.join(", ")}.`,
		);
	if (labelIds.length)
		description.push(`Remove ${labelIds.length} associated label/bookmark record(s): ${labelIds.join(", ")}.`);
	description.push("All other messages and branches are retained. This cannot be undone.");
	const content =
		selected.type === "custom_message"
			? selected.content
			: "content" in selected.message
				? selected.message.content
				: "";
	const preview = (
		typeof content === "string"
			? content
			: content
					.filter(block => block.type === "text")
					.map(block => block.text)
					.join("\n")
	).slice(0, 240);
	return { removedEntryIds, updatedMessages, description: description.join("\n"), preview };
}
