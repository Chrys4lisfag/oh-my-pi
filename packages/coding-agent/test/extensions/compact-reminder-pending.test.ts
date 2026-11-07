import { describe, expect, it } from "bun:test";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import compactReminderExtension, {
	CONFIG_ENTRY,
	DEFAULT_COMPACT_REMINDER_CONFIG,
	MID_REMINDER_STATE_ENTRY,
} from "../../examples/extensions/compact-reminder";

type Entry = { type: "custom"; customType: string; data: unknown };
type Message = { customType: string; content: string; display: boolean; attribution: string };
type Handler = (event: unknown, ctx: ExtensionContext) => void | Promise<void>;
type Session = { id: string; entries: Entry[]; queue: Message[]; otherPending: boolean; ctx: ExtensionContext };

function createHarness() {
	const handlers = new Map<string, Handler[]>();
	let compactionSequence = 0;
	const sent: Array<{ sessionId: string; message: Message; options: unknown }> = [];
	let current: Session;
	let sendGate: Promise<void> | undefined;
	let sendError: Error | undefined;
	let reenter: (() => void) | undefined;
	let detached = false;
	const detachedSends: Promise<void>[] = [];
	const pi = {
		on(name: string, handler: Handler) {
			const list = handlers.get(name) ?? [];
			list.push(handler);
			handlers.set(name, list);
		},
		registerCommand() {},
		appendEntry(customType: string, data: unknown) {
			current.entries.push({ type: "custom", customType, data });
		},
		sendMessage(message: Message, options: unknown) {
			const session = current;
			const error = sendError;
			sendError = undefined;
			if (error) throw error;
			sent.push({ sessionId: session.id, message, options });
			const callback = reenter;
			reenter = undefined;
			callback?.();
			const enqueue = () => {
				session.queue.push(message);
			};
			if (sendGate) {
				const task = sendGate.then(enqueue);
				if (!detached) return task;
				detachedSends.push(task);
				return;
			}
			enqueue();
		},
	} as unknown as Parameters<typeof compactReminderExtension>[0];
	compactReminderExtension(pi);
	function session(id = "a", midRemind = false): Session {
		const state = {
			id,
			entries: [
				{
					type: "custom",
					customType: CONFIG_ENTRY,
					data: {
						...DEFAULT_COMPACT_REMINDER_CONFIG,
						instructions: `Keep instructions for ${id}`,
						midRemind,
					},
				},
			],
			queue: [],
			otherPending: false,
		} as unknown as Session;
		state.ctx = {
			sessionManager: { getSessionId: () => id, getEntries: () => state.entries },
			hasPendingMessages: () => state.queue.length > 0 || state.otherPending,
			ui: { notify() {} },
		} as unknown as ExtensionContext;
		return state;
	}
	async function emit(state: Session, name: string, event: unknown = {}) {
		current = state;
		for (const handler of handlers.get(name) ?? []) await handler(event, state.ctx);
	}
	async function compact(state: Session, identity: string) {
		await emit(state, "session_compact", {
			compactionEntry: { firstKeptEntryId: identity, tokensBefore: 300_000 },
		});
	}
	async function end(state: Session, willContinue = false) {
		await emit(state, "agent_end", {
			willContinue,
			messages: [{ role: "assistant", usage: { contextTokens: 900_000 } }],
		});
	}
	async function deliver(state: Session, eventName = "message_start") {
		const message = state.queue.shift();
		if (!message) throw new Error("No queued reminder to deliver");
		await emit(state, eventName, { message });
		return message;
	}
	async function send(state: Session) {
		await compact(state, `compaction-${++compactionSequence}`);
	}
	return {
		sent,
		session,
		emit,
		compact,
		end,
		deliver,
		send,
		gate(value: Promise<void> | undefined) {
			sendGate = value;
		},
		fail(value: Error) {
			sendError = value;
		},
		reenter(callback: () => void) {
			reenter = callback;
		},
		detach() {
			detached = true;
		},
		async flush() {
			await Promise.all(detachedSends);
		},
	};
}

describe("external compact-reminder pending slot", () => {
	it("retains a slot while the void runtime bridge has not enqueued its detached send yet", async () => {
		const h = createHarness();
		const s = h.session();
		const gate = Promise.withResolvers<void>();
		h.gate(gate.promise);
		h.detach();
		await h.send(s);
		await h.send(s);
		await h.end(s);
		await h.send(s);
		await h.compact(s, "before-enqueue");
		expect(h.sent).toHaveLength(1);
		expect(s.queue).toHaveLength(0);
		gate.resolve();
		await h.flush();
		await h.end(s);
		await h.send(s);
		expect(s.queue).toHaveLength(1);
		s.queue.length = 0;
		await h.end(s);
		h.gate(undefined);
		await h.send(s);
		expect(h.sent).toHaveLength(2);
	});

	it("does not clear a newer slot when an older reminder's message_end arrives", async () => {
		const h = createHarness();
		const s = h.session();
		await h.send(s);
		const old = await h.deliver(s);
		await h.send(s);
		await h.emit(s, "message_end", { message: old });
		await h.send(s);
		expect(h.sent).toHaveLength(2);
		expect(s.queue).toHaveLength(1);
	});

	it("matches reminder delivery even if its context session changed", async () => {
		const h = createHarness();
		const a = h.session("a");
		const b = h.session("b");
		await h.send(a);
		const message = a.queue.shift();
		await h.emit(b, "message_start", { message });
		a.otherPending = true;
		await h.send(a);
		expect(h.sent).toHaveLength(2);
	});

	it("coalesces distinct committed/automatic compaction cycles before delivery", async () => {
		const h = createHarness();
		const s = h.session();
		await h.emit(s, "session_start");
		for (const identity of ["first", "second"]) {
			await h.emit(s, "auto_compaction_start", { reason: "threshold" });
			await h.compact(s, identity);
			await h.emit(s, "auto_compaction_end", {
				result: { firstKeptEntryId: identity, tokensBefore: 300_000 },
				aborted: false,
			});
			await h.end(s);
		}
		expect(h.sent).toHaveLength(1);
		expect(s.queue).toHaveLength(1);
		expect(h.sent[0]).toMatchObject({ message: { content: "[Compact reminder sent]\nKeep instructions for a" } });
		expect(s.entries[0].data).toMatchObject({ instructions: "Keep instructions for a" });
	});

	it("reserves the slot before reentrant sends and asynchronous enqueue completes", async () => {
		const h = createHarness();
		const s = h.session();
		const gate = Promise.withResolvers<void>();
		h.gate(gate.promise);
		let reentered: Promise<void> | undefined;
		h.reenter(() => {
			reentered = h.compact(s, "reentrant");
		});
		const first = h.compact(s, "first");
		await reentered;
		await h.compact(s, "delayed");
		await h.end(s);
		expect(h.sent).toHaveLength(1);
		expect(s.queue).toHaveLength(0);
		gate.resolve();
		await first;
		expect(s.queue).toHaveLength(1);
	});

	it("allows a new compaction after delivery but retains same-identity dedupe", async () => {
		const h = createHarness();
		const s = h.session();
		await h.compact(s, "first");
		const delivered = await h.deliver(s);
		await h.emit(s, "message_end", { message: delivered });
		await h.end(s);
		await h.compact(s, "first");
		expect(h.sent).toHaveLength(1);
		await h.compact(s, "second");
		expect(h.sent).toHaveLength(2);
		expect(s.queue).toHaveLength(1);
	});

	it("coalesces mid-remind with compaction and suppresses the delivered continuation", async () => {
		const h = createHarness();
		const s = h.session("a", true);
		await h.emit(s, "session_start");
		await h.end(s);
		await h.compact(s, "first");
		expect(h.sent).toHaveLength(1);
		await h.deliver(s, "message_end");
		await h.end(s, true);
		await h.end(s);
		expect(h.sent).toHaveLength(1);
		await h.end(s);
		expect(h.sent).toHaveLength(2);
	});

	it("keeps session slots and configured instructions independent across switches", async () => {
		const h = createHarness();
		const a = h.session("a");
		const b = h.session("b");
		await h.compact(a, "a-first");
		await h.emit(b, "session_switch");
		await h.compact(b, "b-first");
		await h.emit(a, "session_switch");
		await h.compact(a, "a-second");
		expect(h.sent.map(item => item.sessionId)).toEqual(["a", "b"]);
		expect(a.queue).toHaveLength(1);
		expect(b.queue[0].content).toContain("Keep instructions for b");
	});

	it("clears a synchronously failed send and allows retry of the same compaction", async () => {
		const h = createHarness();
		const s = h.session();
		h.fail(new Error("send failed"));
		await expect(h.compact(s, "first")).rejects.toThrow("send failed");
		await h.compact(s, "first");
		expect(h.sent).toHaveLength(1);
		expect(s.queue).toHaveLength(1);
	});

	it("clears asynchronously rejected sends and preserves the previous checkpoint", async () => {
		const h = createHarness();
		const s = h.session("a", true);
		await h.emit(s, "session_start");
		const gate = Promise.withResolvers<void>();
		h.gate(gate.promise);
		const sending = h.end(s);
		const rejected = sending.catch((error: unknown) => error);
		gate.reject(new Error("async send failed"));
		expect(await rejected).toMatchObject({ message: "async send failed" });
		expect(s.entries.at(-1)).toMatchObject({
			customType: MID_REMINDER_STATE_ENTRY,
			data: { sessionId: "a", lastCheckpointTokens: 0 },
		});
		h.gate(undefined);
		await h.end(s);
		expect(s.queue).toHaveLength(1);
	});

	it("recognizes cancellation on agent_end without treating it as delivery or immediately resending", async () => {
		const h = createHarness();
		const s = h.session("a", true);
		await h.compact(s, "first");
		s.queue.length = 0;
		await h.end(s);
		expect(h.sent).toHaveLength(1);
		await h.end(s);
		expect(h.sent).toHaveLength(2);
	});

	it("coalesces additional compactions but sends after cancellation or delivery", async () => {
		const h = createHarness();
		const s = h.session();
		await h.send(s);
		await h.send(s);
		expect(h.sent).toHaveLength(1);
		s.queue.length = 0;
		await h.send(s);
		expect(h.sent).toHaveLength(2);
		await h.deliver(s);
		await h.send(s);
		expect(h.sent).toHaveLength(3);
	});

	it("does not infer reminder cancellation while unrelated queued messages remain", async () => {
		const h = createHarness();
		const s = h.session();
		await h.send(s);
		s.queue.length = 0;
		s.otherPending = true;
		await h.end(s);
		await h.send(s);
		expect(h.sent).toHaveLength(1);
		s.otherPending = false;
		await h.send(s);
		expect(h.sent).toHaveLength(2);
	});

	it("does not release a still-queued reminder on unrelated delivery or shutdown", async () => {
		const h = createHarness();
		const s = h.session();
		await h.send(s);
		await h.emit(s, "message_start", { message: { role: "assistant" } });
		await h.emit(s, "session_shutdown");
		await h.emit(s, "session_start");
		await h.send(s);
		expect(h.sent).toHaveLength(1);
		s.queue.length = 0;
		await h.emit(s, "session_shutdown");
		await h.emit(s, "session_start");
		await h.send(s);
		expect(h.sent).toHaveLength(2);
	});
});
