/** Maps omp's per-step transcript onto one stateful agy turn. */
import { prompt, stableStringifyJson } from "@oh-my-pi/pi-utils";
import type { ContentBlock } from "@oh-my-pi/pi-utils/acp";
import { matchesShakenText } from "@oh-my-pi/pi-utils/shake-text";
import { PROVIDER_IMAGE_OMISSION_TEXT, parseProviderImageOmission } from "../../images/shared";
import type {
	AntigravityCliCheckpoint,
	AntigravityCliPayload,
	DeveloperMessage,
	ImageContent,
	Message,
	ToolResultMessage,
	UserContentBlock,
	UserMessage,
} from "../../types";
import { flattenFallbackMediaBlocks } from "../vision-guard";
import type { McpContent, McpToolOutput } from "./mcp-bridge";
import lateToolResultTemplate from "./late-tool-result.md" with { type: "text" };
import resumeTurnTemplate from "./resume-turn.md" with { type: "text" };
import systemInstructionsPartTemplate from "./system-instructions-part.md" with { type: "text" };
import systemInstructionsTemplate from "./system-instructions.md" with { type: "text" };
import toolResultBlockTemplate from "./tool-result-block.md" with { type: "text" };
import toolResultReferenceTemplate from "./tool-result-reference.md" with { type: "text" };
import transcriptPartTemplate from "./transcript-part.md" with { type: "text" };
import transcriptTemplate from "./transcript.md" with { type: "text" };

type LedgerPart = { type: "text"; text: string } | { type: "thinking" | "image" | "toolCall"; value: string };

// agy 1.5.25 has truncated replay at 152,227 characters. Budget bytes and leave room for framing.
const REPLAY_TEXT_LIMIT = 150_000;

/** agy truncates the text of one user step (prompt blocks plus its own wrapping) to this many UTF-8 bytes. */
export const AGY_STEP_BYTES = 192_000;
/** Room left for agy's `<USER_REQUEST>` and `<ADDITIONAL_METADATA>` wrapping. */
const STEP_MARGIN_BYTES = 16_000;
export const STEP_BUDGET_BYTES = AGY_STEP_BYTES - STEP_MARGIN_BYTES;

/** UTF-8 budgets for the text one agy user message can carry. */
export interface StepLimits {
	/** A whole prompt: host instructions plus the request. */
	step: number;
	/** A replayed transcript with its trailing input. */
	replay: number;
}

/** Budgets under agy's own cap on a user step. */
export const STOCK_STEP_LIMITS: StepLimits = { step: STEP_BUDGET_BYTES, replay: REPLAY_TEXT_LIMIT };
/** Budgets once `liftStepCap` removed that cap: agy and Google's API take 1.5 MB in one message. */
export const LIFTED_STEP_LIMITS: StepLimits = { step: 1_500_000 - STEP_MARGIN_BYTES, replay: 1_400_000 };

/** Host system instructions split to fit agy's user-step limit. */
export interface InstructionsDelivery {
	/** Leading parts, each sent as its own prompt that agy only acknowledges. */
	priming: ContentBlock[][];
	/** Blocks that precede the user input in the final prompt; empty when every part was primed. */
	final: ContentBlock[];
}

/** A conversation replay split to fit agy's replay limit. */
export interface ReplayDelivery {
	/** Leading transcript parts, each sent as its own prompt that agy only acknowledges. */
	priming: ContentBlock[][];
	/** The last transcript part followed by the resume note or the trailing input. */
	final: ContentBlock[];
}

/** What the live conversation received for one transcript message. */
export interface LedgerEntry {
	digest: string;
	role: Message["role"];
	parts?: LedgerPart[];
	/** Agy's native turn identity also survives local elision of the message's content. */
	turnDigest?: string;
	/** Tool results may be pruned locally while agy keeps the original. */
	toolResult?: { id: string; name: string; isError: boolean };
}
/** The leading transcript represented by the live conversation, one entry per message. */
export interface Ledger {
	entries: LedgerEntry[];
	pendingToolCallId?: string;
	/** Owning omp session id recorded when the ledger was written; only that session may resume in place. */
	ownerSessionId?: string;
}

/** New user-side input for agy. */
export type InputMessage = UserMessage | DeveloperMessage;

export type TurnPlan =
	| { kind: "resume"; toolResult?: ToolResultMessage; input: InputMessage[] }
	| {
			kind: "restore";
			conversationId: string;
			digest: string;
			checkpoint: AntigravityCliCheckpoint;
			/** Digest of the host instructions the checkpointed conversation holds; undefined when unrecorded. */
			instructions?: string;
			replay: Message[];
	  }
	| { kind: "fresh"; replay: Message[] };

/**
 * Reuse only a visible prefix the live conversation holds; otherwise fork a recorded turn end or reseed.
 * `recordedLedger` looks up a conversation's ledger, which still vouches for a checkpoint after local elisions
 * changed the visible messages its digest covers.
 * `hasConversation` skips checkpoints whose conversation store is no longer available on disk; it is asked
 * newest candidate first and only until one store answers, so older conversations are never probed needlessly.
 */
export function planTurn(
	messages: readonly Message[],
	ledger: Ledger | undefined,
	recordedLedger?: (conversationId: string) => Ledger | undefined,
	hasConversation?: (conversationId: string) => boolean,
): TurnPlan {
	if (
		ledger &&
		messages.length > ledger.entries.length &&
		ledger.entries.every((entry, index) => holds(entry, messages[index]!))
	) {
		const tail = messages.slice(ledger.entries.length);
		const first = tail[0];
		const toolResult =
			ledger.pendingToolCallId !== undefined &&
			first?.role === "toolResult" &&
			first.toolCallId === ledger.pendingToolCallId
				? first
				: undefined;
		const input = toolResult ? tail.slice(1) : tail;
		if ((ledger.pendingToolCallId === undefined || toolResult) && input.every(isInputMessage)) {
			return { kind: "resume", toolResult, input };
		}
	}

	// Hash only through the last checkpoint. Finalize copies so later prefixes retain the earlier bytes.
	let hash: Bun.CryptoHasher | undefined;
	let hashed = 0;
	const candidates: { payload: AntigravityCliPayload; checkpoint: AntigravityCliCheckpoint; replayStart: number }[] =
		[];
	const prefixes = new Map<string, LedgerPrefix>();
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (message?.role !== "assistant") continue;
		const payload = message.providerPayload;
		if (payload?.type !== "antigravityCli" || !payload.checkpoint) continue;
		hash ??= new Bun.CryptoHasher("sha256");
		while (hashed <= index) updateTranscriptHash(hash, messages[hashed++]!);
		if (hash.copy().digest("hex") !== payload.digest) {
			let prefix = prefixes.get(payload.conversationId);
			if (!prefix) {
				prefix = { entries: recordedLedger?.(payload.conversationId)?.entries ?? [], held: 0 };
				prefixes.set(payload.conversationId, prefix);
			}
			if (prefix.entries[index]?.turnDigest !== payload.digest || !holdsThrough(prefix, messages, index)) continue;
		}
		candidates.push({ payload, checkpoint: payload.checkpoint, replayStart: hashed });
	}
	// Store availability is probed from the newest transcript-valid checkpoint backwards and stops at the
	// first store still on disk, so a usable newest checkpoint never lists account directories for every
	// older conversation.
	for (let index = candidates.length - 1; index >= 0; index--) {
		const { payload, checkpoint, replayStart } = candidates[index]!;
		if (hasConversation && !hasConversation(payload.conversationId)) continue;
		return {
			kind: "restore",
			conversationId: payload.conversationId,
			digest: payload.digest,
			checkpoint,
			instructions: payload.instructions,
			replay: messages.slice(replayStart),
		};
	}
	return { kind: "fresh", replay: [...messages] };
}

function updateTranscriptHash(hash: Bun.SHA256 | Bun.CryptoHasher, message: Message): void {
	hash.update(stableStringifyJson(messageContent(message)));
	hash.update("\n");
}

/** The agy conversation the newest Antigravity CLI step ran in. */
export function latestConversationId(messages: readonly Message[]): string | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role === "assistant" && message.providerPayload?.type === "antigravityCli") {
			return message.providerPayload.conversationId;
		}
	}
	return undefined;
}

/** Fingerprint model-visible ordered content, excluding timestamps, usage and presentation metadata. */
export function transcriptDigest(messages: readonly Message[]): string {
	const hash = new Bun.SHA256();
	for (const message of messages) updateTranscriptHash(hash, message);
	return hash.digest("hex");
}

/** Fingerprint of host system instructions; the empty text's digest means none were delivered. */
export function instructionsDigest(system: string): string {
	return new Bun.SHA256().update(system).digest("hex");
}

/**
 * Host system instructions for the top of a user prompt. Text that does not fit one agy step
 * alongside `followingBytes` of prompt text is split on paragraph (else line) boundaries into
 * numbered parts; the last part travels with the request, earlier ones are primed separately.
 */
export function systemInstructionsDelivery(
	system: string,
	replaces: boolean,
	followingBytes: number,
	limits: StepLimits = STOCK_STEP_LIMITS,
): InstructionsDelivery {
	const whole = wrapInstructions(system, { replaces });
	if (byteLength(whole) + followingBytes <= limits.step)
		return { priming: [], final: [{ type: "text", text: whole }] };
	const overhead = byteLength(primingText("", { replaces: true, part: 9_999, parts: 9_999, last: false }));
	const capacity = limits.step - overhead;
	const units = instructionUnits(system, capacity);
	// Fill from the end so the request carries the largest part that still fits beside it.
	const reversed: string[] = [];
	let current: string[] = [];
	let size = 0;
	let limit = Math.max(0, capacity - followingBytes);
	for (let index = units.length - 1; index >= 0; index--) {
		const unit = units[index]!;
		const bytes = byteLength(unit);
		if (size + bytes > limit) {
			reversed.push(current.reverse().join(""));
			current = [];
			size = 0;
			limit = capacity;
		}
		current.push(unit);
		size += bytes;
	}
	reversed.push(current.reverse().join(""));
	const [last = "", ...earlier] = reversed;
	const primed = earlier.reverse();
	const parts = primed.length + (last ? 1 : 0);
	return {
		priming: primed.map((text, index) => [
			{
				type: "text",
				text: primingText(text, {
					replaces: replaces && index === 0,
					part: index + 1,
					parts,
					last: index + 1 === parts,
				}),
			},
		]),
		final: last ? [{ type: "text", text: wrapInstructions(last, { replaces: false, part: parts, parts }) }] : [],
	};
}

/**
 * Host system instructions primed whole ahead of a replayed history: every part, split on
 * paragraph (else line) boundaries, is its own acknowledged turn, the last announcing the history.
 */
export function instructionsPriming(
	system: string,
	replaces: boolean,
	limits: StepLimits = STOCK_STEP_LIMITS,
): ContentBlock[][] {
	const overhead = Math.max(
		...[false, true].map(last =>
			byteLength(primingText("", { replaces: true, part: 9_999, parts: 9_999, last, history: true })),
		),
	);
	const capacity = limits.step - overhead;
	const texts: string[] = [];
	let current = "";
	let size = 0;
	for (const unit of instructionUnits(system, capacity)) {
		const bytes = byteLength(unit);
		if (current && size + bytes > capacity) {
			texts.push(current);
			current = "";
			size = 0;
		}
		current += unit;
		size += bytes;
	}
	texts.push(current);
	return texts.map((text, index) => [
		{
			type: "text",
			text: primingText(text, {
				replaces: replaces && index === 0,
				part: index + 1,
				parts: texts.length,
				last: index + 1 === texts.length,
				history: true,
			}),
		},
	]);
}

/** UTF-8 size of the text agy receives from these prompt blocks. */
export function promptTextBytes(blocks: readonly ContentBlock[]): number {
	let bytes = 0;
	for (const block of blocks) if (block.type === "text") bytes += byteLength(block.text);
	return bytes;
}

type InstructionsPart = {
	replaces: boolean;
	part?: number;
	parts?: number;
};

function wrapInstructions(text: string, part: InstructionsPart): string {
	const opening = prompt.render(systemInstructionsTemplate, part);
	return `${opening}\n${text.replace(/\n+$/, "")}\n</system_instructions>\n\n`;
}

function primingText(
	text: string,
	part: InstructionsPart & { part: number; parts: number; last: boolean; history?: boolean },
): string {
	return wrapInstructions(text, part) + prompt.render(systemInstructionsPartTemplate, part);
}

function instructionUnits(text: string, capacity: number): string[] {
	return boundaryUnits(text, capacity, () => {
		throw new Error(
			`Antigravity CLI cannot deliver the system prompt: one of its lines exceeds agy's ${AGY_STEP_BYTES}-byte user message limit`,
		);
	});
}

/**
 * Paragraphs, with any paragraph larger than `capacity` split into lines and any line larger
 * than that split by `oversizedLine`; joined they equal `text`.
 */
function boundaryUnits(text: string, capacity: number, oversizedLine: (line: string) => string[]): string[] {
	const units: string[] = [];
	for (const paragraph of text.split(/(?<=\n\n)/)) {
		if (byteLength(paragraph) <= capacity) {
			units.push(paragraph);
			continue;
		}
		for (const line of paragraph.split(/(?<=\n)/)) {
			if (byteLength(line) <= capacity) units.push(line);
			else units.push(...oversizedLine(line));
		}
	}
	return units;
}

/** Consecutive slices of at most `capacity` UTF-8 bytes that never split a code point. */
function byteChunks(text: string, capacity: number): string[] {
	const chunks: string[] = [];
	let start = 0;
	let bytes = 0;
	for (let index = 0; index < text.length;) {
		const code = text.codePointAt(index)!;
		const width = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
		if (bytes + width > capacity) {
			chunks.push(text.slice(start, index));
			start = index;
			bytes = 0;
		}
		bytes += width;
		index += code > 0xffff ? 2 : 1;
	}
	chunks.push(text.slice(start));
	return chunks;
}

function byteLength(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

/** Replay text size as agy counts it: UTF-8 bytes plus a separator per text block. */
function replayTextBytes(blocks: readonly ContentBlock[]): number {
	let bytes = 0;
	for (const block of blocks) if (block.type === "text") bytes += byteLength(block.text) + 2;
	return bytes;
}

/** Record `messages` as the transcript the live conversation now holds. */
export function ledgerEntries(messages: readonly Message[]): LedgerEntry[] {
	return messages.map(message => ({
		digest: transcriptDigest([message]),
		role: message.role,
		parts:
			message.role !== "toolResult" || message.content.some(part => part.type === "image")
				? ledgerParts(message)
				: undefined,
		turnDigest:
			message.role === "assistant" && message.providerPayload?.type === "antigravityCli"
				? message.providerPayload.digest
				: undefined,
		toolResult:
			message.role === "toolResult"
				? { id: message.toolCallId, name: message.toolName, isError: message.isError }
				: undefined,
	}));
}

/** Local elisions keep the live conversation intact only when agy still holds the retained content. */
function holds(entry: LedgerEntry, message: Message): boolean {
	if (entry.role !== message.role) return false;
	if (message.role === "toolResult") {
		const result = entry.toolResult;
		if (!result || message.toolCallId !== result.id) return false;
		if (message.prunedAt !== undefined) return true;
		if (message.toolName !== result.name || message.isError !== result.isError) return false;
		if (message.compactedAt !== undefined) return true;
	}
	if (entry.digest === transcriptDigest([message])) return true;
	if (!entry.parts) return false;
	const parts = ledgerParts(message);
	const allowTextElision = message.role !== "toolResult";
	if (matchesParts(parts, entry.parts, { allowTextElision }) === 0) return true;
	if (!entry.parts.some(part => part.type === "image")) return false;

	const prior = imageOmissions(entry.parts);
	const current = imageOmissions(parts);
	const dropped = matchesParts(current.parts, prior.parts, { allowTextElision, allowImageOmission: true });
	if (dropped === undefined || dropped === 0) return false;
	if (current.omitted === "all") return !current.parts.some(part => part.type === "image");
	return typeof prior.omitted === "number" && current.omitted === prior.omitted + dropped;
}

/** A recorded ledger and how many of its leading entries the visible messages are known to match. */
interface LedgerPrefix {
	readonly entries: readonly LedgerEntry[];
	held: number;
}

/** Whether the entries through `end` match, checking only those no earlier checkpoint reached. */
function holdsThrough(prefix: LedgerPrefix, messages: readonly Message[], end: number): boolean {
	while (prefix.held <= end && holds(prefix.entries[prefix.held]!, messages[prefix.held]!)) prefix.held++;
	return prefix.held > end;
}

/**
 * Replay earlier turns as labelled history, then send trailing input directly. A replay without
 * trailing input was rebuilt mid-turn (e.g. by compaction), so it asks agy to resume that turn.
 * History larger than agy's replay limit is cut into numbered parts in transcript order, primed
 * as acknowledged turns. Trailing input then follows alone as a plain request, so agy does not
 * read it as more history; a mid-turn replay sends its last part with the resume note instead.
 * Rejects only trailing input that cannot fit one agy message.
 */
export function replayDelivery(replay: readonly Message[], limits: StepLimits = STOCK_STEP_LIMITS): ReplayDelivery {
	const limit = limits.replay;
	let split = replay.length;
	while (split > 0 && isInputMessage(replay[split - 1]!)) split--;
	const groups = split > 0 ? transcriptGroups(replay.slice(0, split)) : [];
	const history = groups.flat();
	const tail: ContentBlock[] = [];
	if (split > 0 && split === replay.length) tail.push({ type: "text", text: prompt.render(resumeTurnTemplate, {}) });
	for (const message of replay.slice(split)) {
		if (isInputMessage(message)) tail.push(...inputBlocks(message));
	}
	if (replayTextBytes(history) + replayTextBytes(tail) <= limit) return { priming: [], final: [...history, ...tail] };
	const note = (
		part: number,
		parts: number,
		frame: { position?: "opening"; last?: boolean; complete?: boolean; final?: boolean } = {},
	) => prompt.render(transcriptPartTemplate, { part, parts, ...frame });
	// A primed part carries the archive frame on both sides: opening note, history, closing note.
	const primed = (
		chunk: ContentBlock[],
		part: number,
		parts: number,
		closing: { last?: boolean; complete?: boolean },
	) => [
		{ type: "text" as const, text: note(part, parts, { position: "opening" }) },
		...chunk,
		{ type: "text" as const, text: note(part, parts, closing) },
	];
	const capacity =
		limit -
		byteLength(note(9_999, 9_999, { position: "opening" })) -
		Math.max(...[{}, { last: true }, { complete: true }].map(frame => byteLength(note(9_999, 9_999, frame)))) -
		4;
	if (split < replay.length) {
		const bytes = replayTextBytes(tail);
		if (bytes > limit) {
			throw new Error(
				`Antigravity CLI request is ${bytes} bytes, above the ${limit}-byte limit of one agy message. Shorten the request; the prompt was not sent.`,
			);
		}
		const chunks = replayChunks(groups, capacity, capacity);
		return {
			priming: chunks.map((chunk, index) =>
				primed(chunk, index + 1, chunks.length, { complete: index + 1 === chunks.length }),
			),
			final: tail,
		};
	}
	// The resume note is small, so the closing checkpoint tag always fits beside it.
	const finalCapacity = limit - (byteLength(note(9_999, 9_999, { final: true })) + 2) - replayTextBytes(tail);
	const chunks = replayChunks(groups, capacity, finalCapacity);
	const parts = chunks.length;
	return {
		priming: chunks
			.slice(0, -1)
			.map((chunk, index) => primed(chunk, index + 1, parts, { last: index + 2 === parts })),
		final: [{ type: "text", text: note(parts, parts, { final: true }) }, ...chunks.at(-1)!, ...tail],
	};
}

/** Blocks that stay in one part; pieces of one split text block rejoin when they share a part. */
type ReplayUnit = { blocks: ContentBlock[]; piece?: { origin: number; text: string } };

/**
 * Cut transcript groups into consecutive chunks whose replay text fits `capacity`, the last one
 * `finalCapacity`. A group (one labelled message) stays whole unless it alone exceeds `capacity`;
 * then its text blocks are split on paragraph, then line, then byte boundaries. Images keep
 * their position among their message's blocks.
 */
function replayChunks(groups: readonly ContentBlock[][], capacity: number, finalCapacity: number): ContentBlock[][] {
	const units: ReplayUnit[] = [];
	let origin = 0;
	for (const group of groups) {
		if (replayTextBytes(group) <= capacity) {
			units.push({ blocks: group });
			continue;
		}
		for (const block of group) {
			origin++;
			if (block.type !== "text" || byteLength(block.text) + 2 <= capacity) units.push({ blocks: [block] });
			else
				for (const text of boundaryUnits(block.text, capacity - 2, line => byteChunks(line, capacity - 2)))
					units.push({ blocks: [{ type: "text", text }], piece: { origin, text } });
		}
	}
	// Fill from the end so the request carries the largest last part that fits beside it. Every unit
	// fits an empty chunk, and the first one (the closing tag) fits the last chunk.
	const chunks: ReplayUnit[][] = [];
	let chunk: ReplayUnit[] = [];
	let size = 0;
	let limit = finalCapacity;
	for (let index = units.length - 1; index >= 0; index--) {
		const unit = units[index]!;
		const next = chunk.at(-1);
		const joined = unit.piece && next?.piece?.origin === unit.piece.origin ? next.piece.text : undefined;
		const bytes = replayTextBytes(unit.blocks) - (joined === undefined ? 0 : 2);
		if (size + bytes > limit) {
			chunks.push(chunk);
			chunk = [];
			size = 0;
			limit = capacity;
			index++;
			continue;
		}
		if (joined !== undefined && unit.piece) {
			const text = unit.piece.text + joined;
			chunk[chunk.length - 1] = { blocks: [{ type: "text", text }], piece: { origin: unit.piece.origin, text } };
		} else chunk.push(unit);
		size += bytes;
	}
	chunks.push(chunk);
	return chunks.reverse().map(units => units.reverse().flatMap(unit => unit.blocks));
}

/** Checkpoint header, one group per labelled message, then the closing tag. */
function transcriptGroups(messages: readonly Message[]): ContentBlock[][] {
	const groups: ContentBlock[][] = [[{ type: "text", text: prompt.render(transcriptTemplate, {}) }]];
	for (const message of messages) {
		const blocks: ContentBlock[] = [];
		groups.push(blocks);
		const tag = message.role === "toolResult" ? "tool_result" : message.role;
		const attrs =
			message.role === "toolResult"
				? ` id=${JSON.stringify(message.toolCallId)} name=${JSON.stringify(message.toolName)} error=${message.isError}`
				: "";
		blocks.push({ type: "text", text: `<${tag}${attrs}>` });
		if (typeof message.content === "string") blocks.push({ type: "text", text: message.content });
		else
			for (const part of message.content) {
				switch (part.type) {
					case "text":
						blocks.push({ type: "text", text: part.text });
						break;
					case "image":
						blocks.push({ type: "image", data: part.data, mimeType: part.mimeType });
						break;
					case "thinking":
						blocks.push({ type: "text", text: `<thinking>${part.thinking}</thinking>` });
						break;
					case "toolCall":
						blocks.push({
							type: "text",
							text: `<tool_call id=${JSON.stringify(part.id)} name=${JSON.stringify(part.name)}>${stableStringifyJson(part.arguments)}</tool_call>`,
						});
						break;
				}
			}
		blocks.push({ type: "text", text: `</${tag}>` });
	}
	groups.push([{ type: "text", text: "</conversation-checkpoint>" }]);
	return groups;
}

/** Supply the actual delayed result only after agy's old prompt has confirmed cancellation. */
export function lateToolResultPrompt(result: ToolResultMessage): ContentBlock[] {
	return [
		{
			type: "text",
			text: prompt.render(lateToolResultTemplate, {
				toolName: result.toolName,
				toolCallId: result.toolCallId,
				isError: result.isError,
			}),
		},
		...contentBlocks(result.content),
		{ type: "text", text: "</tool_result>" },
	];
}

/**
 * Largest UTF-8 text payload a tool result sends inline in its MCP reply. agy offloads MCP results
 * over 10,240 bytes to a file; the margin covers its per-part framing.
 */
const MCP_INLINE_TEXT_BYTES = 8 * 1024;

/** How one tool result reaches agy: the MCP reply plus ACP prompt blocks sent ahead of it. */
export interface ToolResultDelivery {
	mcp: McpToolOutput;
	prompt: ContentBlock[];
}

/**
 * Split a tool result between its MCP reply and ACP prompt blocks. agy offloads MCP images and
 * oversized MCP text to files the tool-less bridge agent cannot open, so that content travels
 * as a `<tool_result>` prompt block and the MCP reply points at it.
 */
export function toolResultDelivery(result: ToolResultMessage): ToolResultDelivery {
	const texts: McpContent[] = [];
	const images: ImageContent[] = [];
	let textBytes = 0;
	for (const part of flattenFallbackMediaBlocks(result.content)) {
		if (part.type === "image") {
			images.push(part);
		} else {
			texts.push({ type: "text", text: part.text });
			textBytes += Buffer.byteLength(part.text, "utf8");
		}
	}
	const whole = textBytes > MCP_INLINE_TEXT_BYTES;
	if (!whole && images.length === 0) return { mcp: { content: texts, isError: result.isError }, prompt: [] };
	const attrs = { toolCallId: result.toolCallId, toolName: result.toolName, isError: result.isError };
	const reference: McpContent = {
		type: "text",
		text: prompt.render(toolResultReferenceTemplate, { ...attrs, whole }),
	};
	return {
		mcp: { content: whole ? [reference] : [...texts, reference], isError: result.isError },
		prompt: [
			{ type: "text", text: prompt.render(toolResultBlockTemplate, attrs) },
			...contentBlocks(whole ? result.content : images),
			{ type: "text", text: "</tool_result>" },
		],
	};
}

/** ACP input preserves text/image ordering and the complete image bytes. */
export function inputBlocks(message: InputMessage): ContentBlock[] {
	return contentBlocks(message.content);
}

/** Whether a transcript message can be sent directly as ACP user input. */
export function isInputMessage(message: Message): message is InputMessage {
	return message.role === "user" || message.role === "developer";
}

function contentBlocks(content: string | readonly UserContentBlock[]): ContentBlock[] {
	if (typeof content === "string") return [{ type: "text", text: content }];
	return flattenFallbackMediaBlocks(content).map(part =>
		part.type === "text"
			? { type: "text", text: part.text }
			: { type: "image", data: part.data, mimeType: part.mimeType },
	);
}

function messageContent(message: Message): unknown {
	const content =
		typeof message.content === "string"
			? [{ type: "text", text: message.content }]
			: message.content.flatMap((part): unknown[] => {
					switch (part.type) {
						case "text":
							return [{ type: part.type, text: part.text }];
						case "image":
							return [{ type: part.type, data: part.data, mimeType: part.mimeType }];
						case "thinking":
							return [{ type: part.type, thinking: part.thinking }];
						case "toolCall":
							return [{ type: part.type, id: part.id, name: part.name, arguments: part.arguments }];
						// Opaque blocks from other providers are not sent to agy.
						default:
							return [];
					}
				});
	return message.role === "toolResult"
		? {
				role: message.role,
				toolCallId: message.toolCallId,
				toolName: message.toolName,
				isError: message.isError,
				content,
			}
		: { role: message.role, content };
}

function ledgerParts(message: Message): LedgerPart[] {
	if (typeof message.content === "string") return [{ type: "text", text: message.content }];
	const parts: LedgerPart[] = [];
	for (const part of message.content) {
		switch (part.type) {
			case "text":
				parts.push({ type: "text", text: part.text });
				break;
			case "thinking":
				parts.push({ type: "thinking", value: part.thinking });
				break;
			case "image":
				parts.push({
					type: "image",
					value: new Bun.SHA256().update(part.mimeType).update("\n").update(part.data).digest("hex"),
				});
				break;
			case "toolCall":
				parts.push({
					type: "toolCall",
					value: stableStringifyJson({ id: part.id, name: part.name, arguments: part.arguments }),
				});
				break;
		}
	}
	return parts;
}

function imageOmissions(parts: LedgerPart[]): { parts: LedgerPart[]; omitted: number | "all" } {
	let start = 0;
	let end = parts.length;
	const last = parts[end - 1];
	if (
		last?.type === "text" &&
		last.text === PROVIDER_IMAGE_OMISSION_TEXT &&
		!parts.some(part => part.type === "image")
	) {
		return { parts: parts.slice(0, -1), omitted: "all" };
	}
	let omitted = 0;
	while (end > start) {
		const tail = parts[end - 1]!;
		const count = tail.type === "text" ? parseProviderImageOmission(tail.text) : undefined;
		if (count === undefined) break;
		omitted += count;
		end--;
	}
	while (start < end) {
		const head = parts[start]!;
		const count = head.type === "text" ? parseProviderImageOmission(head.text) : undefined;
		if (count === undefined) break;
		omitted += count;
		start++;
	}
	return { parts: start === 0 && end === parts.length ? parts : parts.slice(start, end), omitted };
}

/** Match retained parts in order; an image may disappear only when accompanied by a clamp marker. */
function matchesParts(
	candidate: readonly LedgerPart[],
	original: readonly LedgerPart[],
	{ allowTextElision, allowImageOmission }: { allowTextElision: boolean; allowImageOmission?: boolean },
): number | undefined {
	const dropThinking = !candidate.some(part => part.type === "thinking");
	let cursor = 0;
	let dropped = 0;
	for (const prior of original) {
		const current = candidate[cursor];
		if (prior.type === "text") {
			if (current?.type !== "text") return undefined;
			if (current.text !== prior.text && (!allowTextElision || !matchesShakenText(prior.text, current.text))) {
				return undefined;
			}
		} else if (current?.type !== prior.type || current.value !== prior.value) {
			if (prior.type === "thinking" && dropThinking) continue;
			if (prior.type !== "image" || !allowImageOmission) return undefined;
			dropped++;
			continue;
		}
		cursor++;
	}
	return cursor === candidate.length ? dropped : undefined;
}
