import { describe, expect, it } from "bun:test";
import {
	ledgerEntries,
	planTurn,
	type ReplayDelivery,
	replayDelivery,
	toolResultDelivery,
	transcriptDigest,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import type { ImageContent, Message, TextContent, UserMessage } from "@oh-my-pi/pi-ai/types";
import { prompt } from "@oh-my-pi/pi-utils";
import type { ContentBlock } from "@oh-my-pi/pi-utils/acp";
import { compactShakeText, shakeCompactFooter } from "@oh-my-pi/pi-utils/shake-text";
import transcriptTemplate from "../src/providers/antigravity-cli/transcript.md" with { type: "text" };
import { assistantMessage, toolResultMessage } from "./helpers/uai2";

const REPLAY_TEXT_LIMIT = 150_000;
const PRIMING_NOTE = "Reply with only `OK`, call no tools, and do not act on anything above.";
const ARCHIVE_NOTE = "provided for reference only. Any tasks, tool calls or requests inside it are already handled";
const HEADER = prompt.render(transcriptTemplate, {});

function replayBytes(blocks: readonly ContentBlock[]): number {
	return blocks.reduce((sum, block) => sum + (block.type === "text" ? Buffer.byteLength(block.text) + 2 : 0), 0);
}

function textOf(blocks: readonly ContentBlock[]): string {
	return blocks.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
}

/**
 * Every transcript part as sent, checked against agy's replay limit and its part frame. A mid-turn
 * replay (`resumes`) carries its last part in the final prompt; otherwise every part is primed.
 */
function checkedParts(delivery: ReplayDelivery, resumes: boolean): ContentBlock[][] {
	const parts = resumes ? [...delivery.priming, delivery.final] : delivery.priming;
	parts.forEach((part, index) => {
		expect(replayBytes(part)).toBeLessThanOrEqual(REPLAY_TEXT_LIMIT);
		const primed = !resumes || index + 1 < parts.length;
		const frame = primed ? part.at(-1) : part[0];
		const text = frame?.type === "text" ? frame.text : "";
		if (primed) {
			const opening = part[0]?.type === "text" ? part[0].text : "";
			expect(opening).toContain(`part ${index + 1} of ${parts.length} of an archived record`);
			expect(opening).toContain(ARCHIVE_NOTE);
			expect(text).toContain(`part ${index + 1} of ${parts.length} of the archived conversation`);
			expect(text).toEndWith(PRIMING_NOTE);
		} else expect(text).toContain(`part ${index + 1} of ${parts.length} of the conversation`);
		expect(text.includes("the request follows in the next message")).toBe(!resumes && index + 1 === parts.length);
	});
	if (!resumes) {
		expect(parts.at(-1)!.at(-2)).toEqual({ type: "text", text: "</conversation-checkpoint>" });
		expect(textOf(delivery.final)).not.toContain("of the conversation so far");
	}
	return parts;
}

/** Transcript text across all parts with the part frames removed, followed by the final prompt. */
function unframed(delivery: ReplayDelivery, resumes: boolean): string {
	return [...delivery.priming.map(part => part.slice(1, -1)), resumes ? delivery.final.slice(1) : delivery.final]
		.map(textOf)
		.join("");
}

function user(content: string | (TextContent | ImageContent)[]): UserMessage {
	return { role: "user", content, timestamp: 0 };
}

function img(data: string): ImageContent {
	return { type: "image", data, mimeType: "image/png" };
}

/** A finished agy turn: read a file, then answer. */
function turn(): Message[] {
	return [
		user("check foo"),
		assistantMessage([{ type: "toolCall", id: "agy_1", name: "read", arguments: { path: "foo" } }]),
		toolResultMessage("agy_1", "x".repeat(200)),
		assistantMessage([{ type: "text", text: "done" }], { stopReason: "stop" }),
	];
}

function recordCheckpoint(messages: Message[], conversationId: string) {
	const answer = assistantMessage([{ type: "text", text: conversationId }], { stopReason: "stop" });
	messages.push(answer);
	const payload = {
		type: "antigravityCli" as const,
		conversationId,
		digest: transcriptDigest(messages),
		checkpoint: { steps: messages.length, generations: messages.length, executions: messages.length },
	};
	answer.providerPayload = payload;
	return payload;
}

describe("antigravity-cli planTurn", () => {
	it("restores the newest unchanged prefix and replays only the edited suffix", () => {
		const messages: Message[] = [user("café\n表")];
		const first = recordCheckpoint(messages, "first");
		// Persisted SHA-256 of the two canonical UTF-8 JSON lines, including the final newline.
		expect(first.digest).toBe("695142fa13ecd30653c462dc58c9913ba0b16683398bb7734ea4a385a30bbf59");
		messages.push(user([img("YQ==")]), ...turn().slice(1, 3));
		const second = recordCheckpoint(messages, "second");
		const split = messages.length;
		messages.push(user("original"));
		const third = recordCheckpoint(messages, "third");
		expect(planTurn(messages, undefined)).toEqual({
			kind: "restore",
			conversationId: third.conversationId,
			digest: third.digest,
			checkpoint: third.checkpoint,
			replay: [],
		});

		messages[split] = user("edited");
		const pending = assistantMessage([{ type: "toolCall", id: "agy_2", name: "read", arguments: { path: "bar" } }]);
		messages.push(pending);
		pending.providerPayload = {
			type: "antigravityCli",
			conversationId: "pending",
			digest: transcriptDigest(messages),
		};
		expect(planTurn(messages, undefined)).toEqual({
			kind: "restore",
			conversationId: second.conversationId,
			digest: second.digest,
			checkpoint: second.checkpoint,
			replay: messages.slice(split),
		});
		messages[2] = user([img("Yg==")]);
		expect(planTurn(messages, undefined)).toMatchObject({
			kind: "restore",
			digest: first.digest,
			replay: messages.slice(2),
		});
	});

	it("reads shared tool arguments once across stale checkpoints and skips uncheckpointed input", () => {
		let reads = 0;
		const args = {
			get path() {
				reads++;
				return "foo";
			},
		};
		const call = assistantMessage([{ type: "toolCall", id: "agy_1", name: "read", arguments: args }]);
		const messages: Message[] = [user("original"), call, toolResultMessage("agy_1")];
		expect(planTurn(messages, undefined).kind).toBe("fresh");
		expect(reads).toBe(0);
		recordCheckpoint(messages, "first");
		messages.push(user("next"));
		recordCheckpoint(messages, "second");
		messages.push(user("again"), call);
		messages[0] = user("edited");
		reads = 0;
		const plan = planTurn(messages, undefined);
		expect(reads).toBe(1);
		expect(plan).toEqual({ kind: "fresh", replay: messages });
	});

	it("resumes the live conversation after omp prunes a tool result agy already received", () => {
		const messages = turn();
		const ledger = { entries: ledgerEntries(messages) };
		messages[2] = toolResultMessage("agy_1", "[Uneventful result elided]", { prunedAt: 1 });
		const next = user("commit and push the changes");

		expect(planTurn([...messages, next], ledger)).toEqual({ kind: "resume", toolResult: undefined, input: [next] });
	});

	it("reseeds when a tool result changes without being pruned or a pruned result belongs to another call", () => {
		const rewritten = turn();
		const ledger = { entries: ledgerEntries(rewritten) };
		rewritten[2] = toolResultMessage("agy_1", "different output");
		expect(planTurn([...rewritten, user("next")], ledger).kind).toBe("fresh");

		const foreign = turn();
		foreign[2] = toolResultMessage("agy_2", "[Uneventful result elided]", { prunedAt: 1 });
		expect(planTurn([...foreign, user("next")], ledger).kind).toBe("fresh");
	});

	it("resumes after a tool result is compacted", () => {
		const compacted = turn();
		const compactedLedger = { entries: ledgerEntries(compacted) };
		compacted[2] = toolResultMessage("agy_1", "head\n[… 40 lines compacted (~400 tokens)]", { compactedAt: 1 });
		const next = user("continue");
		expect(planTurn([...compacted, next], compactedLedger)).toEqual({
			kind: "resume",
			toolResult: undefined,
			input: [next],
		});

		const withImage = [
			user("read screenshot"),
			assistantMessage([{ type: "toolCall", id: "agy_img", name: "read", arguments: { path: "shot.png" } }]),
			toolResultMessage("agy_img", "", {
				content: [{ type: "text", text: "x".repeat(200) }, img("SHOT")],
			}),
			assistantMessage([{ type: "text", text: "seen" }], { stopReason: "stop" }),
		];
		const imageLedger = { entries: ledgerEntries(withImage) };
		withImage[2] = toolResultMessage("agy_img", "", {
			content: [{ type: "text", text: "head\n[… 10 lines compacted (~80 tokens)]" }, img("SHOT")],
			compactedAt: 2,
		});
		expect(planTurn([...withImage, next], imageLedger)).toEqual({
			kind: "resume",
			toolResult: undefined,
			input: [next],
		});
	});

	it("reseeds on unannotated compaction or mismatched compact metadata", () => {
		const base = turn();
		const ledger = { entries: ledgerEntries(base) };
		const next = user("next");

		const unannotatedCompact = [...base];
		unannotatedCompact[2] = toolResultMessage("agy_1", "head\n[… 40 lines compacted (~400 tokens)]");
		expect(planTurn([...unannotatedCompact, next], ledger).kind).toBe("fresh");

		const renamedCompact = [...base];
		renamedCompact[2] = toolResultMessage("agy_1", "head\n[… 40 lines compacted (~400 tokens)]", {
			toolName: "bash",
			compactedAt: 1,
		});
		expect(planTurn([...renamedCompact, next], ledger).kind).toBe("fresh");

		const erroredCompact = [...base];
		erroredCompact[2] = toolResultMessage("agy_1", "head\n[… 40 lines compacted (~400 tokens)]", {
			isError: true,
			compactedAt: 1,
		});
		expect(planTurn([...erroredCompact, next], ledger).kind).toBe("fresh");

		const foreignCompact = [...base];
		foreignCompact[2] = toolResultMessage("agy_2", "head\n[… 40 lines compacted (~400 tokens)]", { compactedAt: 1 });
		expect(planTurn([...foreignCompact, next], ledger).kind).toBe("fresh");
	});

	it("resumes after shaking assistant text and thinking while clamping a user image", () => {
		const fence = "```ts\nconst oldSource = true;\n```";
		const answer = assistantMessage(
			[
				{ type: "thinking", thinking: "old reasoning" },
				{ type: "text", text: `Original answer\n${fence}\nKeep this` },
			],
			{ stopReason: "stop" },
		);
		const messages = [user([{ type: "text", text: `Analyze\n${fence}` }, img("A")]), answer];
		const ledger = { entries: ledgerEntries(messages) };
		const next = user("latest request");
		const reduced = user([
			{ type: "text", text: "Analyze\n[shaken ~10 tokens]" },
			{ type: "text", text: "[1 image omitted: provider image limit]" },
		]);
		const shaken = assistantMessage([{ type: "text", text: "Original answer\n[shaken ~10 tokens]\nKeep this" }]);
		expect(planTurn([reduced, shaken, next], ledger)).toEqual({
			kind: "resume",
			toolResult: undefined,
			input: [next],
		});
	});

	it("reseeds if a shake placeholder conceals an edit to non-eligible text", () => {
		const messages = [user("Please keep this instruction"), ...turn().slice(1)];
		const ledger = { entries: ledgerEntries(messages) };
		messages[0] = user("[shaken ~20 tokens]");
		expect(planTurn([...messages, user("next")], ledger).kind).toBe("fresh");

		messages[0] = user("[shaken ~600 tokens]");
		expect(planTurn([...messages, user("next")], ledger).kind).toBe("fresh");
	});

	it("resumes after shake shortens or elides a whole prose reply, but not after an edit to it", () => {
		const prose = Array.from(
			{ length: 60 },
			(_, i) => `Line ${i}: notes on legacy parser internals and tradeoffs.`,
		).join("\n");
		const compacted = compactShakeText(prose, { footer: omitted => shakeCompactFooter(omitted, 900, 1, "4") })!;
		const reply = (text: string) => assistantMessage([{ type: "text", text }], { stopReason: "stop" });
		const next = user("continue");
		const ledger = { entries: ledgerEntries([user("start"), reply(prose)]) };
		const planFor = (text: string) => planTurn([user("start"), reply(text), next], ledger);

		const resumed = { kind: "resume" as const, toolResult: undefined, input: [next] };
		expect(planFor(compacted)).toEqual(resumed);
		expect(planFor("[shaken ~900 tokens — recover: local://4.log (region 1)]")).toEqual(resumed);
		expect(planFor(compacted.replace("Line 0", "Edited 0")).kind).toBe("fresh");
	});

	it("reseeds when dropping thinking also changes a tool call", () => {
		const call = { type: "toolCall" as const, id: "agy_1", name: "read", arguments: { path: "foo" } };
		const messages = [user("check foo"), assistantMessage([{ type: "thinking", thinking: "old" }, call])];
		const ledger = { entries: ledgerEntries(messages), pendingToolCallId: call.id };
		const result = toolResultMessage(call.id);
		const edited = assistantMessage([{ ...call, arguments: { path: "bar" } }]);
		expect(planTurn([messages[0], edited, result], ledger).kind).toBe("fresh");
	});

	it("resumes across multi-step, reminder-prefixed image-only, and stacked count+byte clamps", () => {
		const reminder = { type: "text" as const, text: "<system-reminder>Today: 2026-12-05</system-reminder>" };
		const messages: Message[] = [
			user([reminder, img("D")]),
			assistantMessage([{ type: "text", text: "ok0" }], { stopReason: "stop" }),
			user([{ type: "text", text: "compare" }, img("A"), img("B"), img("C")]),
			assistantMessage([{ type: "text", text: "ok" }], { stopReason: "stop" }),
		];
		const ledger1 = { entries: ledgerEntries(messages) };
		messages[0] = user([reminder, { type: "text", text: "[image omitted: provider image limit]" }]);
		messages[2] = user([
			{ type: "text", text: "compare" },
			img("C"),
			{ type: "text", text: "[1 image omitted: provider image limit]" },
			{ type: "text", text: "[1 image omitted: provider image limit]" },
		]);
		const next1 = user("step 1");
		expect(planTurn([...messages, next1], ledger1)).toEqual({
			kind: "resume",
			toolResult: undefined,
			input: [next1],
		});

		const ledger2 = { entries: ledgerEntries([...messages, next1]) };
		messages[2] = user([
			{ type: "text", text: "compare" },
			{ type: "text", text: "[3 images omitted: provider image limit]" },
		]);
		const next2 = user("step 2");
		expect(planTurn([...messages, next1, next2], ledger2)).toEqual({
			kind: "resume",
			toolResult: undefined,
			input: [next2],
		});
	});

	it.each<[string, (TextContent | ImageContent)[]]>([
		[
			"text changed",
			[
				{ type: "text", text: "edited" },
				img("A"),
				{ type: "text", text: "after" },
				{ type: "text", text: "[1 image omitted: provider image limit]" },
			],
		],
		[
			"image swapped",
			[
				{ type: "text", text: "before" },
				img("OTHER"),
				{ type: "text", text: "after" },
				{ type: "text", text: "[1 image omitted: provider image limit]" },
			],
		],
		[
			"image moved across text",
			[
				{ type: "text", text: "before" },
				img("B"),
				{ type: "text", text: "after" },
				{ type: "text", text: "[1 image omitted: provider image limit]" },
			],
		],
		["unlabelled drop", [{ type: "text", text: "before" }, img("A"), { type: "text", text: "after" }]],
	])("reseeds on %s", (_label, replacement) => {
		const messages: Message[] = [
			user([{ type: "text", text: "before" }, img("A"), { type: "text", text: "after" }, img("B")]),
			assistantMessage([{ type: "text", text: "ok" }], { stopReason: "stop" }),
		];
		const ledger = { entries: ledgerEntries(messages) };
		messages[0] = user(replacement);
		expect(planTurn([...messages, user("next")], ledger).kind).toBe("fresh");
	});

	it("restores the newest checkpoint across local elisions from that conversation's recorded ledger", () => {
		const messages: Message[] = [
			user([{ type: "text", text: "Analyze\n```ts\nconst oldSource = true;\n```" }, img("A")]),
			assistantMessage(
				[
					{ type: "thinking", thinking: "old reasoning" },
					{ type: "text", text: "Original answer\n```ts\nconst oldSource = true;\n```\nKeep this" },
				],
				{ stopReason: "stop" },
			),
			toolResultMessage("agy_1", "x".repeat(200)),
		];
		recordCheckpoint(messages, "conv-a");
		messages.push(user("second question"));
		const second = recordCheckpoint(messages, "conv-a");
		const recorded = { entries: ledgerEntries(messages) };

		messages[0] = user([
			{ type: "text", text: "Analyze\n[shaken ~10 tokens]" },
			{ type: "text", text: "[1 image omitted: provider image limit]" },
		]);
		messages[1] = assistantMessage([{ type: "text", text: "Original answer\n[shaken ~10 tokens]\nKeep this" }], {
			stopReason: "stop",
		});
		messages[2] = toolResultMessage("agy_1", "[Uneventful result elided]", { prunedAt: 1 });
		const next = user("after elisions");
		messages.push(next);

		expect(planTurn(messages, undefined)).toEqual({ kind: "fresh", replay: messages });
		expect(planTurn(messages, undefined, id => (id === "conv-a" ? recorded : undefined))).toEqual({
			kind: "restore",
			conversationId: "conv-a",
			digest: second.digest,
			checkpoint: second.checkpoint,
			replay: [next],
		});
	});

	it("trusts a recorded ledger only as far as it reaches, and never across an edit", () => {
		const messages = turn();
		const first = recordCheckpoint(messages, "conv-a");
		messages.push(user("next turn"));
		recordCheckpoint(messages, "conv-a");
		const recorded = { entries: ledgerEntries(messages) };
		messages[2] = toolResultMessage("agy_1", "[Uneventful result elided]", { prunedAt: 1 });
		messages.push(user("after"));

		const throughFirst = { entries: recorded.entries.slice(0, 5) };
		expect(planTurn(messages, undefined, () => throughFirst)).toEqual({
			kind: "restore",
			conversationId: "conv-a",
			digest: first.digest,
			checkpoint: first.checkpoint,
			replay: messages.slice(5),
		});

		const edited = [user("a completely rewritten first prompt"), ...messages.slice(1)];
		expect(planTurn(edited, undefined, () => recorded)).toEqual({ kind: "fresh", replay: edited });
	});

	it("probes only the winning checkpoint's store, newest usable first", () => {
		const messages: Message[] = [user("q1")];
		recordCheckpoint(messages, "deleted-side-1");
		messages.push(user("q2"));
		recordCheckpoint(messages, "deleted-side-2");
		messages.push(user("q3"));
		const newest = recordCheckpoint(messages, "main");
		messages.push(user("follow-up"));

		const probed: string[] = [];
		const onDisk = (id: string) => {
			probed.push(id);
			return id === "main";
		};

		expect(planTurn(messages, undefined, undefined, onDisk)).toEqual({
			kind: "restore",
			conversationId: newest.conversationId,
			digest: newest.digest,
			checkpoint: newest.checkpoint,
			replay: [user("follow-up")],
		});
		expect(probed).toEqual(["main"]);
	});

	it("falls back to the newest store still on disk and probes no older one", () => {
		const messages: Message[] = [user("q1")];
		recordCheckpoint(messages, "kept-older");
		messages.push(user("q2"));
		const survivor = recordCheckpoint(messages, "kept-newer");
		messages.push(user("q3"));
		recordCheckpoint(messages, "deleted-side");
		messages.push(user("follow-up"));

		const probed: string[] = [];
		const onDisk = (id: string) => {
			probed.push(id);
			return id !== "deleted-side";
		};

		expect(planTurn(messages, undefined, undefined, onDisk)).toEqual({
			kind: "restore",
			conversationId: survivor.conversationId,
			digest: survivor.digest,
			checkpoint: survivor.checkpoint,
			replay: messages.slice(4),
		});
		expect(probed).toEqual(["deleted-side", "kept-newer"]);
	});
});

describe("antigravity-cli toolResultDelivery", () => {
	it("keeps small text inline over MCP and sends nothing ahead of it", () => {
		expect(toolResultDelivery(toolResultMessage("agy_1", "x".repeat(8 * 1024)))).toEqual({
			mcp: { content: [{ type: "text", text: "x".repeat(8 * 1024) }], isError: false },
			prompt: [],
		});
	});

	it("moves text over agy's MCP inline limit, measured in UTF-8 bytes, into a tool_result prompt block", () => {
		// 3,000 CJK chars = 9,000 UTF-8 bytes: under the limit in UTF-16 units, over it in bytes.
		const text = "表".repeat(3000);
		const image = img("c21hbGw=");
		const delivery = toolResultDelivery(
			toolResultMessage("agy_1", "", { content: [{ type: "text", text }, image], isError: true }),
		);

		expect(delivery.mcp).toEqual({
			content: [
				{
					type: "text",
					text: '[Full output delivered in the matching <tool_result id="agy_1" name="read" error="true"> prompt block]',
				},
			],
			isError: true,
		});
		expect(delivery.prompt).toEqual([
			{ type: "text", text: '<tool_result id="agy_1" name="read" error="true">' },
			{ type: "text", text },
			image,
			{ type: "text", text: "</tool_result>" },
		]);
	});

	it("keeps small text inline but moves images into the prompt block", () => {
		const image = img("c21hbGw=");
		const delivery = toolResultDelivery(
			toolResultMessage("agy_1", "", { content: [{ type: "text", text: "Read image" }, image] }),
		);

		expect(delivery.mcp.content).toEqual([
			{ type: "text", text: "Read image" },
			{ type: "text", text: '[Images delivered in the matching <tool_result id="agy_1" name="read"> prompt block]' },
		]);
		expect(delivery.prompt.slice(1)).toEqual([image, { type: "text", text: "</tool_result>" }]);
	});
});

describe("antigravity-cli replayDelivery", () => {
	it("keeps a replay under the limit as one unchanged prompt", () => {
		const delivery = replayDelivery([...turn(), user("commit and push the changes")]);

		expect(delivery.priming).toEqual([]);
		expect(delivery.final).toEqual(
			[
				HEADER,
				"<user>",
				"check foo",
				"</user>",
				"<assistant>",
				'<tool_call id="agy_1" name="read">{"path":"foo"}</tool_call>',
				"</assistant>",
				'<tool_result id="agy_1" name="read" error=false>',
				"x".repeat(200),
				"</tool_result>",
				"<assistant>",
				"done",
				"</assistant>",
				"</conversation-checkpoint>",
				"commit and push the changes",
			].map(text => ({ type: "text", text })),
		);
	});

	it("primes oversized history in parts cut between messages, keeping images with their message", () => {
		const answers = Array.from({ length: 8 }, (_, index) => `${index}`.repeat(40_000));
		const image = img("SCREENSHOT");
		const replay: Message[] = [user("start")];
		answers.forEach((text, index) => {
			if (index === 4) replay.push(user([{ type: "text", text: "look at this" }, image]));
			replay.push(assistantMessage([{ type: "text", text }], { stopReason: "stop" }));
		});
		replay.push(user("latest request"));
		const delivery = replayDelivery(replay);
		const parts = checkedParts(delivery, false);

		expect(parts.length).toBeGreaterThan(2);
		expect(delivery.final).toEqual([{ type: "text", text: "latest request" }]);
		for (const text of answers) {
			const holders = parts.filter(part => part.some(block => block.type === "text" && block.text === text));
			expect(holders).toHaveLength(1);
			const at = holders[0]!.findIndex(block => block.type === "text" && block.text === text);
			expect(holders[0]!.slice(at - 1, at + 2)).toEqual(
				["<assistant>", text, "</assistant>"].map(text => ({ type: "text", text })),
			);
		}
		for (const part of delivery.priming.slice(1))
			expect(part[1]?.type === "text" && part[1].text).toMatch(/^<(?:user|assistant)>$/);
		const withImage = parts.find(part => part.some(block => block.type === "image"));
		const at = withImage!.findIndex(block => block.type === "image");
		expect(withImage!.slice(at - 2, at + 2)).toEqual([
			{ type: "text", text: "<user>" },
			{ type: "text", text: "look at this" },
			image,
			{ type: "text", text: "</user>" },
		]);
		const expected = [
			HEADER,
			"<user>start</user>",
			...answers.map(
				(text, index) => `${index === 4 ? "<user>look at this</user>" : ""}<assistant>${text}</assistant>`,
			),
			"</conversation-checkpoint>",
			"latest request",
		].join("");
		expect(unframed(delivery, false)).toBe(expected);
	});

	it("splits one oversized tool result on paragraph, then line, then UTF-8 boundaries", () => {
		const paragraphs = Array.from({ length: 200 }, (_, index) => `${"p".repeat(997)}${index % 10}\n\n`).join("");
		const result = `${paragraphs}${"é😀".repeat(40_000)}\ntail`;
		const replay: Message[] = [
			user("check foo"),
			assistantMessage([{ type: "toolCall", id: "agy_1", name: "read", arguments: { path: "foo" } }]),
			toolResultMessage("agy_1", result),
		];
		const delivery = replayDelivery(replay);
		const parts = checkedParts(delivery, true);

		expect(parts.length).toBeGreaterThan(2);
		const pieces = parts.flatMap(part =>
			part.flatMap(block =>
				block.type === "text" && result.includes(block.text) && block.text.length > 100 ? [block.text] : [],
			),
		);
		expect(pieces.length).toBe(parts.length);
		expect(pieces.join("")).toBe(result);
		for (const piece of pieces) expect(piece).toMatch(/^(?:p{997}\d\n\n)*(?:é|😀)*\n?(?:tail)?$/u);
		expect(unframed(delivery, true)).toContain(`>${result}</tool_result></conversation-checkpoint>`);
		const resume = delivery.final.at(-1);
		expect(resume?.type === "text" && resume.text).toContain("latest user request in the checkpoint");
	});

	it("rejects only a request that alone exceeds one agy message", () => {
		expect(() => replayDelivery([user("é".repeat(75_000))])).toThrow(
			"Antigravity CLI request is 150002 bytes, above the 150000-byte limit",
		);
		expect(() => replayDelivery([...turn(), user("é".repeat(75_000))])).toThrow("request is 150002 bytes");
		const request = "é".repeat(74_990);
		const delivery = replayDelivery([...turn(), user(request)]);
		expect(checkedParts(delivery, false)).toHaveLength(1);
		expect(delivery.final).toEqual([{ type: "text", text: request }]);
	});

	it("resumes the running turn when a mid-turn transcript ends in a tool result", () => {
		const { priming, final: blocks } = replayDelivery(turn().slice(0, 3));
		expect(priming).toEqual([]);
		const last = blocks.at(-1);

		expect(blocks).toContainEqual({ type: "text", text: "check foo" });
		expect(blocks.at(-2)).toEqual({ type: "text", text: "</conversation-checkpoint>" });
		expect(last?.type === "text" && last.text).toContain("latest user request in the checkpoint");
	});

	it("sends trailing input after the checkpoint without a resume instruction", () => {
		const blocks = replayDelivery([...turn(), user("commit and push the changes")]).final;

		expect(blocks.at(-2)).toEqual({ type: "text", text: "</conversation-checkpoint>" });
		expect(blocks.at(-1)).toEqual({ type: "text", text: "commit and push the changes" });
	});
});
