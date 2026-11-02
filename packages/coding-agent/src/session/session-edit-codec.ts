import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isRecord } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { parseDocument } from "yaml";
import type { CustomMessageEntry, SessionMessageEntry } from "./session-entries";

export interface MessageEditSnapshot {
	readonly entryId: string;
	readonly document: string;
	readonly extension: ".md" | ".yml";
	readonly sessionId: string;
	readonly sessionFile: string | undefined;
}

export type EditableMessageEntry = SessionMessageEntry | CustomMessageEntry;
export type EditableMessageContent = string | readonly unknown[];

export function sanitizeEditedMessage<T extends AgentMessage>(message: T): T {
	const updated = { ...message };
	if ("providerPayload" in updated) updated.providerPayload = undefined;
	if (updated.role === "assistant") {
		updated.content = updated.content
			.filter(block => block.type !== "redactedThinking")
			.map(block => {
				if (block.type === "thinking") return { ...block, thinkingSignature: undefined, itemId: undefined };
				if (block.type === "text") return { ...block, textSignature: undefined };
				if (block.type === "toolCall") return { ...block, thoughtSignature: undefined };
				return block;
			});
		updated.responseId = undefined;
	}
	return updated;
}

export class MessageEditDocumentError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "MessageEditDocumentError";
	}
}

function appendLiteral(lines: string[], key: string, value: string): void {
	if (!value.trim() || /[\r\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value)) {
		lines.push(`    ${key}: ${YAML.stringify(value).trimEnd()}`);
		return;
	}
	const trailing = value.match(/\n+$/)?.[0].length ?? 0;
	lines.push(`    ${key}: |2${trailing === 0 ? "-" : trailing === 1 ? "" : "+"}`);
	const body = trailing ? value.slice(0, -trailing) : value;
	for (const line of body.split("\n")) lines.push(`      ${line}`);
	for (let index = 1; index < trailing; index++) lines.push("      ");
}

function editableField(part: unknown): "text" | "thinking" | "arguments" | undefined {
	if (!isRecord(part)) return undefined;
	if (part.type === "text" && typeof part.text === "string") return "text";
	if (part.type === "thinking" && typeof part.thinking === "string") return "thinking";
	if (part.type === "toolCall" && isRecord(part.arguments)) return "arguments";
	return undefined;
}

export function encodeMessageEdit(
	content: EditableMessageContent,
): Pick<MessageEditSnapshot, "document" | "extension"> {
	if (typeof content === "string") return { document: content, extension: ".md" };
	const first = content[0];
	if (content.length === 1 && isRecord(first) && first.type === "text" && typeof first.text === "string") {
		return { document: first.text, extension: ".md" };
	}
	if (!content.some(part => editableField(part) !== undefined)) {
		throw new Error("This message has no editable text, thinking, or tool arguments.");
	}
	const lines = [
		"# Edit values only; keep every part, index and type. Opaque content stays in the session.",
		"version: 1",
		"parts:",
	];
	for (const [index, part] of content.entries()) {
		const field = editableField(part);
		lines.push(`  - index: ${index}`, `    type: ${field ?? "opaque"}`);
		if (field && isRecord(part)) {
			const value = part[field];
			if (field === "arguments") {
				lines.push("    arguments:");
				for (const line of YAML.stringify(value, null, 2).trimEnd().split("\n")) lines.push(`      ${line}`);
			} else {
				appendLiteral(lines, field, value as string);
			}
		}
	}
	return { document: `${lines.join("\n")}\n`, extension: ".yml" };
}

export function decodeMessageEdit(
	original: EditableMessageContent,
	extension: MessageEditSnapshot["extension"],
	editedText: string,
): EditableMessageContent {
	if (extension === ".md") {
		if (typeof original === "string") return editedText;
		return [{ ...(original[0] as Record<string, unknown>), text: editedText }];
	}
	if (typeof original === "string") throw new MessageEditDocumentError("Invalid message edit format.");
	let parsed: unknown;
	try {
		const document = parseDocument(editedText, { strict: true, uniqueKeys: true });
		const issue = document.errors[0] ?? document.warnings[0];
		if (issue) throw issue;
		parsed = document.toJS();
	} catch (error) {
		throw new MessageEditDocumentError(`Invalid message YAML: ${String(error)}`);
	}
	if (
		!isRecord(parsed) ||
		parsed.version !== 1 ||
		!Array.isArray(parsed.parts) ||
		Object.keys(parsed).some(key => key !== "version" && key !== "parts") ||
		parsed.parts.length !== original.length
	) {
		throw new MessageEditDocumentError("Keep version: 1 and every original message part.");
	}
	const parts: unknown[] = parsed.parts;
	return original.map((part, index) => {
		const edited = parts[index];
		const field = editableField(part);
		if (
			!isRecord(edited) ||
			edited.index !== index ||
			edited.type !== (field ?? "opaque") ||
			Object.keys(edited).some(key => key !== "index" && key !== "type" && key !== field)
		) {
			throw new MessageEditDocumentError(`Part ${index}: keep its index, type, and supported fields.`);
		}
		if (!field) return part;
		if (field === "arguments" ? !isRecord(edited[field]) : typeof edited[field] !== "string") {
			throw new MessageEditDocumentError(
				`Part ${index}: ${field} must be ${field === "arguments" ? "a mapping" : "text"}.`,
			);
		}
		if (field === "arguments") {
			try {
				if (!Bun.deepEquals(JSON.parse(JSON.stringify(edited[field])), edited[field]))
					throw new Error("Non-JSON value");
			} catch {
				throw new MessageEditDocumentError(
					`Part ${index}: tool arguments must contain only JSON-compatible values.`,
				);
			}
		}
		return { ...(part as Record<string, unknown>), [field]: edited[field] };
	});
}
