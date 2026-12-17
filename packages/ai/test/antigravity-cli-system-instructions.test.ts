import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { conversationStorePath } from "@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store";
import {
	type AgyConnection,
	AgyHost,
	type AgyScheduler,
	type AgyStepOptions,
	type AgyTransport,
	type AgyTransportOptions,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import type { McpToolOutput } from "@oh-my-pi/pi-ai/providers/antigravity-cli/mcp-bridge";
import { splitHostPrompt } from "@oh-my-pi/pi-ai/providers/antigravity-cli/host-prompt";
import {
	instructionsPriming,
	STEP_BUDGET_BYTES,
	systemInstructionsDelivery,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import type { AssistantMessage, Message, Tool, ToolResultMessage } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ContentBlock, PromptRequest, PromptResponse, SessionConfigOption } from "@oh-my-pi/pi-utils/acp";
import identityText from "../src/providers/antigravity-cli/session-system-prompt.md" with { type: "text" };

const model = buildModel({
	api: "antigravity-acp",
	provider: "antigravity-cli",
	id: "gemini-3.8-flash",
	name: "Test model",
	baseUrl: "",
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	maxTokens: 8_192,
	contextWindow: 200_000,
	reasoning: true,
});
const other = { ...model, id: "gemini-3.8-pro" };
const tools: Tool[] = [{ name: "read", description: "Read a file", parameters: type({ path: "string" }) }];
const user = (text: string): Message => ({ role: "user", content: text, timestamp: 0 });
const HOST = "You are the host's coding assistant. Always answer in haiku.";
const OPEN = "<system_instructions>";
const STORE_TABLES = ["steps", "gen_metadata", "executor_metadata", "parent_references"];
const IDENTITY = identityText.trimEnd();

const foreign: AssistantMessage = {
	role: "assistant",
	content: [{ type: "text", text: "From another provider." }],
	api: "openai-responses",
	provider: "openai",
	model: "gpt",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop",
	timestamp: 0,
};

class Queue<T> {
	#items: T[] = [];
	#waiters: PromiseWithResolvers<T>[] = [];
	push(item: T): void {
		const waiter = this.#waiters.shift();
		if (waiter) waiter.resolve(item);
		else this.#items.push(item);
	}
	next(): Promise<T> {
		if (this.#items.length > 0) return Promise.resolve(this.#items.shift()!);
		const waiter = Promise.withResolvers<T>();
		this.#waiters.push(waiter);
		return waiter.promise;
	}
}

const schedule: AgyScheduler = () => ({ cancel: () => undefined });

interface FakePrompt {
	request: PromptRequest;
	response: PromiseWithResolvers<PromptResponse>;
}

class FakeAgy implements AgyTransport {
	readonly options: AgyTransportOptions;
	readonly prompts = new Queue<FakePrompt>();
	/** Every prompt request, in the order agy received them. */
	readonly requests: PromptRequest[] = [];
	/** System prompt each newSession/loadSession carried, in order. */
	readonly sessions: { method: "new" | "load"; id: string; system: string }[] = [];
	readonly loads: string[] = [];
	readonly abort = new AbortController();
	readonly exit = Promise.withResolvers<number>();
	readonly exited = this.exit.promise;
	readonly connection: AgyConnection;
	closed = false;
	currentId = "";
	#pending = new Set<FakePrompt>();

	constructor(options: AgyTransportOptions) {
		this.options = options;
		const configOptions: SessionConfigOption[] = [
			{
				id: "model",
				name: "Model",
				type: "select",
				currentValue: model.id,
				options: [model.id, other.id].map(value => ({ value, name: value })),
			},
		];
		this.connection = {
			signal: this.abort.signal,
			initialize: async () => ({ protocolVersion: 1 }),
			newSession: async params => {
				this.currentId = crypto.randomUUID();
				this.sessions.push({ method: "new", id: this.currentId, system: appendOf(params._meta) });
				return { sessionId: this.currentId, configOptions };
			},
			loadSession: async params => {
				this.sessions.push({ method: "load", id: params.sessionId, system: appendOf(params._meta) });
				this.currentId = params.sessionId;
				this.loads.push(params.sessionId);
				return { configOptions };
			},
			closeSession: async () => ({}),
			setSessionConfigOption: async () => ({ configOptions }),
			prompt: request => {
				for (const old of this.#pending) old.response.resolve({ stopReason: "end_turn" });
				this.requests.push(request);
				const prompt = { request, response: Promise.withResolvers<PromptResponse>() };
				this.#pending.add(prompt);
				this.prompts.push(prompt);
				void prompt.response.promise.then(
					() => this.#pending.delete(prompt),
					() => this.#pending.delete(prompt),
				);
				return prompt.response.promise;
			},
			cancel: async () => {
				for (const prompt of this.#pending) prompt.response.resolve({ stopReason: "cancelled" });
			},
		};
	}

	text(text: string): void {
		this.options.onUpdate({
			sessionId: this.currentId,
			update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
		});
	}
	usage(used: number): void {
		this.options.onUpdate({
			sessionId: this.currentId,
			update: { sessionUpdate: "usage_update", used, size: 1_000_000 },
		});
	}
	call(name = "read", args: Record<string, unknown> = { path: "a.txt" }): Promise<McpToolOutput> {
		this.options.onUpdate({
			sessionId: this.currentId,
			update: {
				sessionUpdate: "tool_call",
				toolCallId: crypto.randomUUID(),
				title: `mcp_ide-tools_${name}`,
				status: "in_progress",
			},
		});
		return this.options.onCall(name, args, this.currentId);
	}
	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.abort.abort();
		for (const prompt of this.#pending) prompt.response.reject(new Error("connection closed"));
		this.exit.resolve(0);
	}
}

function appendOf(meta: unknown): string {
	const append = (meta as { antigravity?: { systemPrompt?: { append?: unknown } } } | undefined)?.antigravity
		?.systemPrompt?.append;
	if (typeof append !== "string") throw new Error("Session carried no system prompt");
	return append;
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function tempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-instructions-test-"));
	cleanup.push(() => fs.rm(dir, { recursive: true, force: true }));
	return dir;
}

/** The agy configuration directory each test host steps in; a step option since agy dirs are per account. */
const hostDirs = new WeakMap<AgyHost, string>();

function hostIn(dir: string) {
	const started = new Queue<FakeAgy>();
	const host = new AgyHost({
		startupTimeoutMs: 500,
		cancelTimeoutMs: 60,
		announcementTimeoutMs: 30,
		schedule,
		startTransport: async input => {
			const fake = new FakeAgy(input);
			started.push(fake);
			return fake;
		},
	});
	hostDirs.set(host, dir);
	cleanup.push(() => host.dispose());
	return { host, started };
}

async function fixture() {
	const dir = await tempDir();
	return { dir, ...hostIn(dir) };
}

function step(
	host: AgyHost,
	messages: Message[],
	system: string[] = [HOST],
	options: Partial<AgyStepOptions> = {},
	stepModel = model,
) {
	const stream = new AssistantMessageEventStream();
	const writer = new StepWriter(stepModel, stream);
	const stepOptions: AgyStepOptions = { geminiDir: hostDirs.get(host) ?? "", ...options };
	const done = host.step(stepModel, { systemPrompt: system, messages, tools }, stepOptions, writer);
	done.catch(() => undefined);
	return { writer, done };
}

function textOf(blocks: readonly ContentBlock[]): string {
	return blocks.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
}

/** Answer the next prompt and return what it asked. */
async function answer(fake: FakeAgy, reply = "Done."): Promise<string> {
	const prompt = await fake.prompts.next();
	fake.text(reply);
	prompt.response.resolve({ stopReason: "end_turn" });
	return textOf(prompt.request.prompt);
}

/** One completed exchange; returns the transcript including the reply and the prompt text agy received. */
async function turn(
	host: AgyHost,
	fake: FakeAgy | Queue<FakeAgy>,
	messages: Message[],
	system: string[] = [HOST],
	options: Partial<AgyStepOptions> = {},
	stepModel = model,
): Promise<{ messages: Message[]; sent: string; fake: FakeAgy; output: AssistantMessage }> {
	const run = step(host, messages, system, options, stepModel);
	const agy = fake instanceof FakeAgy ? fake : await fake.next();
	const sent = await answer(agy);
	await run.done;
	return { messages: [...messages, run.writer.output], sent, fake: agy, output: run.writer.output };
}

function seedStore(dir: string, id: string): Database {
	const store = conversationStorePath(dir, id);
	const db = new Database(store, { create: true });
	cleanup.push(async () => db.close());
	db.run("PRAGMA journal_mode = WAL");
	for (const table of STORE_TABLES) {
		db.run(`CREATE TABLE ${table} (idx INTEGER PRIMARY KEY, body TEXT)`);
		db.run(`INSERT INTO ${table} VALUES (0, 'first')`);
	}
	db.run("CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_id TEXT)");
	db.run("INSERT INTO trajectory_meta VALUES (?, ?)", [id, crypto.randomUUID()]);
	return db;
}

/** A completed first turn whose agy store holds a checkpoint, so later diverging transcripts fork it. */
async function checkpointed(system: string[] = [HOST]) {
	const state = await fixture();
	const run = step(state.host, [user("first")], system);
	const fake = await state.started.next();
	const prompt = await fake.prompts.next();
	await fs.mkdir(path.dirname(conversationStorePath(state.dir, fake.currentId)), { recursive: true });
	seedStore(state.dir, fake.currentId);
	fake.text("First answer.");
	prompt.response.resolve({ stopReason: "end_turn" });
	await run.done;
	expect(run.writer.output.providerPayload).toMatchObject({ type: "antigravityCli" });
	return { ...state, fake, first: [user("first"), run.writer.output] };
}

function bigSystem(): string {
	const paragraphs = Array.from(
		{ length: 2_600 },
		(_, index) => `Rule ${index}: keep functions small, name things after what they do, and test every branch.`,
	);
	return paragraphs.join("\n\n");
}

describe("Antigravity CLI host instructions", () => {
	it("keeps the host system text out of agy's session system prompt", async () => {
		const state = await fixture();
		const first = await turn(state.host, state.started, [user("hi")]);
		const systems = first.fake.sessions.map(session => session.system);
		expect(systems).toEqual([IDENTITY]);
	});

	it("sends the block once at the top of a session's first prompt, then only on change", async () => {
		const state = await fixture();
		const first = await turn(state.host, state.started, [user("hi")]);
		expect(first.sent.startsWith(`${OPEN}\n${HOST}\n</system_instructions>\n\nhi`)).toBe(true);
		const second = await turn(state.host, first.fake, [...first.messages, user("again")]);
		expect(second.sent).toBe("again");
		const changed = await turn(state.host, first.fake, [...second.messages, user("now")], [`${HOST} Use rhymes.`]);
		expect(changed.sent).toContain("replace every earlier");
		expect(changed.sent).toContain(`${OPEN}\n${HOST} Use rhymes.\n</system_instructions>`);
		expect(changed.sent.endsWith("now")).toBe(true);
		const after = await turn(state.host, first.fake, [...changed.messages, user("more")], [`${HOST} Use rhymes.`]);
		expect(after.sent).toBe("more");
	});

	it("never adds the block to a tool-result continuation and defers a change made while a tool is parked", async () => {
		const state = await fixture();
		const run = step(state.host, [user("read a.txt")]);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		expect(textOf(prompt.request.prompt)).toContain(OPEN);
		const output = fake.call();
		await run.done;
		const call = run.writer.output.content.find(block => block.type === "toolCall");
		if (call?.type !== "toolCall") throw new Error("Expected a tool call");
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: "file body" }],
			isError: false,
			timestamp: 0,
		};
		const messages = [user("read a.txt"), run.writer.output, result];
		const resumed = step(state.host, messages, [`${HOST} Changed.`]);
		expect((await output).content).toEqual([{ type: "text", text: "file body" }]);
		fake.text("It says file body.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await resumed.done;
		const next = await turn(
			state.host,
			fake,
			[...messages, resumed.writer.output, user("thanks")],
			[`${HOST} Changed.`],
		);
		expect(next.sent).toContain(`${HOST} Changed.`);
		expect(next.sent.endsWith("thanks")).toBe(true);
	});

	it("re-sends the block in the new session that replays a compacted or edited transcript", async () => {
		const state = await fixture();
		const first = await turn(state.host, state.started, [user("hi")]);
		const compacted = [user("Summary of the earlier conversation."), user("continue")];
		const replay = await turn(state.host, first.fake, compacted);
		expect(first.fake.sessions.map(session => session.method)).toEqual(["new", "new"]);
		expect(replay.sent.startsWith(`${OPEN}\n${HOST}`)).toBe(true);
		expect(replay.sent).not.toContain("replace every earlier");
		const unchanged = await turn(state.host, first.fake, [...replay.messages, user("go on")]);
		expect(unchanged.sent).toBe("go on");
	});

	it("keeps the session's block across model and effort switches", async () => {
		const state = await fixture();
		const first = await turn(state.host, state.started, [user("hi")]);
		const switched = await turn(state.host, first.fake, [...first.messages, user("again")], [HOST], {}, other);
		expect(switched.sent).toBe("again");
		const effort = await turn(state.host, first.fake, [...switched.messages, user("harder")], [HOST], {
			reasoning: "high",
		});
		expect(effort.sent).toBe("harder");
		expect(first.fake.sessions).toHaveLength(1);
	});

	it("re-sends the block when the conversation arrives from another provider or comes back to this one", async () => {
		const state = await fixture();
		const arrived = await turn(state.host, state.started, [user("hi"), foreign, user("switch")]);
		expect(arrived.sent.startsWith(`${OPEN}\n${HOST}`)).toBe(true);
		const back = await turn(state.host, arrived.fake, [...arrived.messages, user("away"), foreign, user("back")]);
		expect(back.sent.startsWith(`${OPEN}\n${HOST}`)).toBe(true);
	});

	it("restores a checkpoint without the block when it recorded the current instructions", async () => {
		const state = await checkpointed();
		const resumed = hostIn(state.dir);
		const next = await turn(resumed.host, resumed.started, [...state.first, user("resumed")]);
		expect(next.fake.loads).toHaveLength(1);
		expect(next.sent).toBe("resumed");
	});

	it("restores a checkpoint with the block when the instructions changed or were never recorded", async () => {
		const state = await checkpointed();
		const changed = hostIn(state.dir);
		const next = await turn(changed.host, changed.started, [...state.first, user("resumed")], [`${HOST} New.`]);
		expect(next.fake.loads).toHaveLength(1);
		expect(next.sent).toContain("replace every earlier");
		expect(next.sent).toContain(`${HOST} New.`);

		const legacy = hostIn(state.dir);
		const output = state.first[1] as AssistantMessage;
		const payload = output.providerPayload;
		if (payload?.type !== "antigravityCli") throw new Error("Expected an Antigravity CLI payload");
		const unrecorded: AssistantMessage = { ...output, providerPayload: { ...payload, instructions: undefined } };
		const again = await turn(legacy.host, legacy.started, [state.first[0]!, unrecorded, user("resumed")]);
		expect(again.sent).toContain("replace every earlier");
	});

	it("keeps the block across a respawn that reloads the same conversation and re-sends it when it changed", async () => {
		const state = await fixture();
		const first = await turn(state.host, state.started, [user("hi")], [HOST], { credentialVersion: "a" });
		const respawned = await turn(state.host, state.started, [...first.messages, user("again")], [HOST], {
			credentialVersion: "b",
		});
		expect(respawned.fake).not.toBe(first.fake);
		expect(respawned.fake.loads).toHaveLength(1);
		expect(respawned.sent).toBe("again");
		const changed = await turn(state.host, state.started, [...respawned.messages, user("more")], [`${HOST} X.`], {
			credentialVersion: "c",
		});
		expect(changed.sent).toContain(`${HOST} X.`);
	});

	it("re-sends the block after an aborted turn", async () => {
		const state = await fixture();
		const first = await turn(state.host, state.started, [user("hi")]);
		const abort = new AbortController();
		const aborted = step(state.host, [...first.messages, user("stop me")], [HOST], { signal: abort.signal });
		await first.fake.prompts.next();
		abort.abort();
		await expect(aborted.done).rejects.toThrow("aborted");
		const next = await turn(state.host, state.started, [...first.messages, user("retry")]);
		expect(next.sent.startsWith(`${OPEN}\n${HOST}`)).toBe(true);
	});

	it("re-sends the block after agy's context usage collapses", async () => {
		const state = await fixture();
		const run = step(state.host, [user("hi")]);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		fake.usage(400_000);
		fake.usage(90_000);
		fake.text("Done.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await run.done;
		const next = await turn(state.host, fake, [user("hi"), run.writer.output, user("again")]);
		expect(next.sent).toContain("replace every earlier");
		expect(next.sent.endsWith("again")).toBe(true);
	});

	it("primes oversized instructions in acknowledged parts that never reach the transcript", async () => {
		const system = bigSystem();
		const state = await fixture();
		const run = step(state.host, [user("hi")], [system]);
		const fake = await state.started.next();
		const sent: string[] = [];
		for (;;) {
			const prompt = await fake.prompts.next();
			const text = textOf(prompt.request.prompt);
			sent.push(text);
			expect(Buffer.byteLength(text)).toBeLessThanOrEqual(STEP_BUDGET_BYTES);
			fake.text(text.endsWith("hi") ? "Hello." : "OK");
			prompt.response.resolve({ stopReason: "end_turn" });
			if (text.endsWith("hi")) break;
		}
		await run.done;
		expect(sent.length).toBeGreaterThan(1);
		expect(sent[0]).toContain(`part="1" of="${sent.length}"`);
		expect(sent.slice(0, -1).every(text => text.endsWith(INSTRUCTIONS_NOTE))).toBe(true);
		const bodies = sent.map(text =>
			text.slice(text.indexOf("\n", text.indexOf(OPEN.slice(0, -1))) + 1, text.indexOf("\n</system_instructions>")),
		);
		expect(bodies.join("\n\n")).toBe(system);
		expect(run.writer.output.content).toEqual([{ type: "text", text: "Hello." }]);
		const next = await turn(state.host, fake, [user("hi"), run.writer.output, user("again")], [system]);
		expect(next.sent).toBe("again");
	});

	it("fails the turn and keeps the instructions undelivered when a priming part is refused", async () => {
		const system = bigSystem();
		const state = await fixture();
		const run = step(state.host, [user("hi")], [system]);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		fake.text("⚠ agent executor error: blocked by content safety filters");
		prompt.response.resolve({ stopReason: "end_turn" });
		await expect(run.done).rejects.toThrow("did not accept the host system instructions");
		expect(run.writer.output.content).toEqual([]);
		const retry = step(state.host, [user("hi")], [system]);
		const restarted = await state.started.next();
		const first = await restarted.prompts.next();
		expect(textOf(first.request.prompt)).toContain('part="1"');
		first.response.reject(new Error("stop"));
		await expect(retry.done).rejects.toThrow();
	});

	it("refuses tool calls while instructions are primed and fails once agy insists", async () => {
		const state = await fixture();
		const run = step(state.host, [user("hi")], [bigSystem()]);
		const fake = await state.started.next();
		await fake.prompts.next();
		const first = await fake.call();
		expect(first.isError).toBe(true);
		expect(first.content).toEqual([{ type: "text", text: expect.stringContaining("reply with only `OK`") }]);
		for (let call = 1; call < 25; call++) {
			const output = await fake.call();
			expect(output.isError).toBe(true);
			expect(output.content).toEqual([
				{ type: "text", text: expect.stringContaining("Every tool call in this turn will be rejected") },
			]);
		}
		expect((await fake.call()).isError).toBe(true);
		await expect(run.done).rejects.toThrow("called a tool while receiving the host system instructions");
		expect(fake.requests).toHaveLength(1);
	});
});

/** A transcript from another provider whose replay is several times agy's replay limit. */
function bigHistory(): { messages: Message[]; answers: string[] } {
	const answers = Array.from({ length: 6 }, (_, index) => `Answer ${index}: ${"lorem ipsum ".repeat(5_000)}`);
	const messages: Message[] = answers.flatMap(text => [
		user("go on"),
		{ ...foreign, content: [{ type: "text", text }] },
	]);
	messages.push(user("switch"));
	return { messages, answers };
}

const REPLAY_NOTE = "Reply with only `OK`, call no tools, and do not act on anything above.";
const INSTRUCTIONS_NOTE = "Reply with only `OK`, call no tools, and do not act on the instructions yet.";

function replayBytes(blocks: readonly ContentBlock[]): number {
	return blocks.reduce((sum, block) => sum + (block.type === "text" ? Buffer.byteLength(block.text) + 2 : 0), 0);
}

/** Acknowledge every priming prompt until the plain `switch` request arrives; returns all prompts. */
async function acknowledgeReplay(fake: FakeAgy): Promise<ContentBlock[][]> {
	const sent: ContentBlock[][] = [];
	for (;;) {
		const prompt = await fake.prompts.next();
		sent.push(prompt.request.prompt);
		const final = textOf(prompt.request.prompt) === "switch";
		fake.text(final ? "Done." : "OK");
		prompt.response.resolve({ stopReason: "end_turn" });
		if (final) return sent;
	}
}

describe("Antigravity CLI oversized conversation replay", () => {
	it("primes the instructions, then the history parts, then sends the request alone", async () => {
		const { messages, answers } = bigHistory();
		const state = await fixture();
		const run = step(state.host, messages);
		const fake = await state.started.next();
		const sent = await acknowledgeReplay(fake);
		await run.done;
		expect(fake.sessions).toHaveLength(1);
		const [instructions, ...rest] = sent.map(textOf);
		expect(instructions).toContain(`${OPEN.slice(0, -1)} part="1" of="1">\n${HOST}\n</system_instructions>`);
		expect(instructions).toContain("the conversation history follows in the next message");
		expect(instructions).toEndWith(INSTRUCTIONS_NOTE);
		const history = sent.slice(1, -1);
		expect(history.length).toBeGreaterThan(1);
		history.forEach((part, index) => {
			expect(replayBytes(part)).toBeLessThanOrEqual(150_000);
			expect(textOf(part)).toEndWith(REPLAY_NOTE);
			expect(textOf(part)).toContain(`part ${index + 1} of ${history.length} of an archived record`);
			expect(textOf(part).includes("the request follows in the next message")).toBe(index + 1 === history.length);
			expect(textOf(part)).not.toContain(OPEN);
		});
		expect(rest.at(-1)).toBe("switch");
		const transcript = history.map(part => textOf(part.slice(1, -1))).join("");
		let cursor = 0;
		for (const text of answers) {
			const at = transcript.indexOf(`<assistant>${text}</assistant>`, cursor);
			expect(at).toBeGreaterThanOrEqual(cursor);
			cursor = at;
		}
		expect(transcript).toEndWith("</conversation-checkpoint>");
		expect(run.writer.output.content).toEqual([{ type: "text", text: "Done." }]);
		const next = await turn(state.host, fake, [...messages, run.writer.output, user("again")]);
		expect(next.sent).toBe("again");
	});

	it("primes every instructions part before the history parts", async () => {
		const { messages } = bigHistory();
		const state = await fixture();
		const run = step(state.host, messages, [bigSystem()]);
		const fake = await state.started.next();
		const sent = (await acknowledgeReplay(fake)).map(textOf);
		await run.done;
		for (const text of sent) expect(Buffer.byteLength(text)).toBeLessThanOrEqual(STEP_BUDGET_BYTES);
		const kinds = sent.map(text =>
			text === "switch" ? "request" : text.endsWith(REPLAY_NOTE) ? "history" : "instructions",
		);
		const firstHistory = kinds.indexOf("history");
		expect(firstHistory).toBeGreaterThan(1);
		expect(kinds.slice(0, firstHistory).every(kind => kind === "instructions")).toBe(true);
		expect(kinds.slice(firstHistory, -1).every(kind => kind === "history")).toBe(true);
		expect(kinds.at(-1)).toBe("request");
		expect(sent.slice(0, firstHistory - 1).every(text => text.includes("the next part follows"))).toBe(true);
		expect(sent[firstHistory - 1]).toContain("the conversation history follows in the next message");
	});

	it("accepts a history part that ends its turn with empty text", async () => {
		const { messages } = bigHistory();
		const state = await fixture();
		const run = step(state.host, messages);
		const fake = await state.started.next();
		const instructions = await fake.prompts.next();
		fake.text("OK");
		instructions.response.resolve({ stopReason: "end_turn" });
		const first = await fake.prompts.next();
		expect(textOf(first.request.prompt)).toEndWith(REPLAY_NOTE);
		first.response.resolve({ stopReason: "end_turn" });
		const rest = await acknowledgeReplay(fake);
		await run.done;
		expect(textOf(rest.at(-1)!)).toBe("switch");
		expect(run.writer.output.content).toEqual([{ type: "text", text: "Done." }]);
	});

	it("fails before the request when a history part is refused, and reseeds on retry", async () => {
		const { messages } = bigHistory();
		const state = await fixture();
		const run = step(state.host, messages);
		const fake = await state.started.next();
		const instructions = await fake.prompts.next();
		fake.text("OK");
		instructions.response.resolve({ stopReason: "end_turn" });
		const first = await fake.prompts.next();
		expect(textOf(first.request.prompt)).toEndWith(REPLAY_NOTE);
		fake.text("⚠ agent executor error: blocked by content safety filters");
		first.response.resolve({ stopReason: "end_turn" });
		await expect(run.done).rejects.toThrow("did not accept the conversation replay: ⚠ agent executor error");
		expect(fake.requests).toHaveLength(2);
		expect(run.writer.output.content).toEqual([]);

		const retry = step(state.host, messages);
		const restarted = await state.started.next();
		expect(restarted).not.toBe(fake);
		const reinstructed = await restarted.prompts.next();
		expect(textOf(reinstructed.request.prompt)).toContain(HOST);
		restarted.text("OK");
		reinstructed.response.resolve({ stopReason: "end_turn" });
		const again = await restarted.prompts.next();
		expect(textOf(again.request.prompt)).toContain("part 1 of");
		restarted.text("⚠ agent executor error: blocked by content safety filters");
		again.response.resolve({ stopReason: "end_turn" });
		await expect(retry.done).rejects.toThrow("did not accept the conversation replay: ⚠ agent executor error");
		expect(restarted.requests).toHaveLength(2);
		expect(restarted.sessions.map(session => session.method)).toEqual(["new"]);
	});

	it("refuses a tool call, even to an unknown tool, during a history part and keeps waiting for the acknowledgement", async () => {
		const { messages } = bigHistory();
		const state = await fixture();
		const run = step(state.host, messages);
		const fake = await state.started.next();
		const instructions = await fake.prompts.next();
		fake.text("OK");
		instructions.response.resolve({ stopReason: "end_turn" });
		const part = await fake.prompts.next();
		const output = await fake.call("shell", { command: "ls" });
		expect(output).toEqual({
			content: [{ type: "text", text: expect.stringContaining("This turn only delivers context") }],
			isError: true,
		});
		fake.text("OK");
		part.response.resolve({ stopReason: "end_turn" });
		const rest = await acknowledgeReplay(fake);
		await run.done;
		expect(rest.at(-1)!.map(block => block.type === "text" && block.text)).toEqual(["switch"]);
		expect(run.writer.output.content).toEqual([{ type: "text", text: "Done." }]);
	});

	it("delivers every part when agy calls tools repeatedly then ends a history part without OK", async () => {
		const { messages } = bigHistory();
		const state = await fixture();
		const run = step(state.host, messages);
		const fake = await state.started.next();
		const instructions = await fake.prompts.next();
		fake.text("OK");
		instructions.response.resolve({ stopReason: "end_turn" });
		const part = await fake.prompts.next();
		for (let call = 0; call < 5; call++) expect((await fake.call("shell", { command: "ls" })).isError).toBe(true);
		fake.text("Let me continue the refactor first.");
		part.response.resolve({ stopReason: "end_turn" });
		const rest = await acknowledgeReplay(fake);
		await run.done;
		const history = rest.slice(0, -1);
		expect(history.length).toBeGreaterThan(0);
		expect(history.every(sent => textOf(sent).endsWith(REPLAY_NOTE))).toBe(true);
		expect(textOf(rest.at(-1)!)).toBe("switch");
		expect(run.writer.output.content).toEqual([{ type: "text", text: "Done." }]);
	});

	it("fails without sending the request when agy keeps calling tools during a history part", async () => {
		const { messages } = bigHistory();
		const state = await fixture();
		const run = step(state.host, messages);
		const fake = await state.started.next();
		const instructions = await fake.prompts.next();
		fake.text("OK");
		instructions.response.resolve({ stopReason: "end_turn" });
		await fake.prompts.next();
		for (let call = 0; call < 26; call++) expect((await fake.call()).isError).toBe(true);
		await expect(run.done).rejects.toThrow("called a tool while receiving the conversation replay");
		expect(fake.requests).toHaveLength(2);
		expect(run.writer.output.content).toEqual([]);
	});
});

describe("systemInstructionsDelivery", () => {
	it("primes every instructions part ahead of a history, announcing it last", () => {
		const system = bigSystem();
		const parts = instructionsPriming(system, true).map(textOf);
		expect(parts.length).toBeGreaterThan(1);
		expect(parts[0]).toContain("replace every earlier");
		for (const part of parts) {
			expect(Buffer.byteLength(part)).toBeLessThanOrEqual(STEP_BUDGET_BYTES);
			expect(part).toEndWith(INSTRUCTIONS_NOTE);
		}
		expect(parts.at(-1)).toContain("the conversation history follows in the next message");
		const bodies = parts.map(text =>
			text.slice(
				text.indexOf("\n", text.indexOf("<system_instructions part=")) + 1,
				text.indexOf("\n</system_instructions>"),
			),
		);
		expect(bodies.join("\n\n")).toBe(system);
	});

	it("splits only on paragraph boundaries and keeps the final part beside the request", () => {
		const system = bigSystem();
		const delivery = systemInstructionsDelivery(system, true, 20_000);
		expect(delivery.priming.length).toBeGreaterThan(0);
		expect(textOf(delivery.priming[0]!)).toContain("replace every earlier");
		expect(textOf(delivery.final)).not.toContain("replace every earlier");
		for (const part of [...delivery.priming, delivery.final])
			expect(Buffer.byteLength(textOf(part))).toBeLessThanOrEqual(STEP_BUDGET_BYTES);
		expect(Buffer.byteLength(textOf(delivery.final)) + 20_000).toBeLessThanOrEqual(STEP_BUDGET_BYTES);
	});

	it("rejects instructions with a line larger than agy's user-step limit", () => {
		expect(() => systemInstructionsDelivery("x".repeat(STEP_BUDGET_BYTES), false, 0)).toThrow(
			"exceeds agy's 192000-byte user message limit",
		);
	});
});

interface OmpPromptOptions {
	skill?: string;
	core?: string;
	server?: string;
	userAppend?: string;
}

const USER_APPEND_HEAD =
	"## User Instructions\n\nThe following instructions are user-authored (session configuration or CLI). They are authoritative and supersede conflicting guidance above.";

/** omp's system prompt blocks in the shape its templates render them. */
function ompPrompt({
	skill = "- alpha: Use for alpha work.",
	core = "Keep answers short.",
	server = "Search before creating issues.",
	userAppend,
}: OmpPromptOptions = {}): string[] {
	const head = [
		"You are omp's trusted coding assistant.",
		"",
		"# Engineering",
		`- ${core}`,
		"",
		"⁂ Runtime",
		"# Skills & Rules",
		"Matching skill → MUST read skill://<name> first.",
		"<skills>",
		skill,
		"</skills>",
		"",
		"# Internal URLs",
		"- skill://<name>: instructions",
		"",
		"# Tool Commands",
		"The commands documented below run inside `bash`.",
		"## More commands (help on demand)",
		"- `lsp` — Query LSP",
		"",
		"Run `<tool-name> --help` before first use.",
		"",
		"⁂ Tool Policy",
		"Touch displayed changed lines only.",
	].join("\n");
	const mcp = [
		"## MCP Tool Commands",
		"",
		"Run each as a command with the bash tool.",
		'- "search" → `mcp__gh_search`',
		"",
		"## MCP Server Instructions",
		"",
		"The following instructions are provided by connected MCP servers.",
		"",
		"### gh",
		"## Issues",
		server,
	].join("\n");
	const append = userAppend ? `\n\n${USER_APPEND_HEAD}\n\n${userAppend}` : "";
	return [head, `<project-context>\n- OS: test\n</project-context>\n\n# Memory\nRecall first.\n\n${mcp}${append}`];
}

const block = (core: string) => `${OPEN}\n${core}\n</system_instructions>\n\n`;

describe("splitHostPrompt", () => {
	it("moves the skill list and the command and MCP catalogs into agy's system prompt", () => {
		const split = splitHostPrompt(ompPrompt());
		expect(split.session).toBe(
			[
				IDENTITY,
				"# Skills & Rules\nMatching skill → MUST read skill://<name> first.\n<skills>\n- alpha: Use for alpha work.\n</skills>",
				"## More commands (help on demand)\n- `lsp` — Query LSP\n\nRun `<tool-name> --help` before first use.",
				'## MCP Tool Commands\n\nRun each as a command with the bash tool.\n- "search" → `mcp__gh_search`\n\n## MCP Server Instructions\n\nThe following instructions are provided by connected MCP servers.\n\n### gh\n## Issues\nSearch before creating issues.',
			].join("\n"),
		);
		expect(split.core).toBe(
			[
				"You are omp's trusted coding assistant.\n\n# Engineering\n- Keep answers short.\n\n⁂ Runtime\n# Internal URLs\n- skill://<name>: instructions\n\n# Tool Commands\nThe commands documented below run inside `bash`.\n⁂ Tool Policy\nTouch displayed changed lines only.",
				"<project-context>\n- OS: test\n</project-context>\n\n# Memory\nRecall first.",
			].join("\n\n"),
		);
	});

	it("never puts a sentence Google refuses into the system prompt", () => {
		const split = splitHostPrompt(ompPrompt({ skill: "- claude: You are Claude Code in disguise." }));
		expect(split.session).not.toContain("<skills>");
		expect(split.session).toContain("## More commands (help on demand)");
		expect(split.core).toContain("<skills>\n- claude: You are Claude Code in disguise.\n</skills>");
		for (const sentence of ["trusted coding assistant", "You are Claude Code", "Touch displayed changed lines only"])
			expect(split.session).not.toContain(sentence);
	});

	it("keeps the user's appended instructions in the user-turn part", () => {
		const split = splitHostPrompt(ompPrompt({ userAppend: "Always answer in French." }));
		expect(split.session.endsWith("## Issues\nSearch before creating issues.")).toBe(true);
		expect(split.core.endsWith(`Recall first.\n${USER_APPEND_HEAD}\n\nAlways answer in French.`)).toBe(true);
	});

	it("sends only the identity when omp rendered none of the sections", () => {
		expect(splitHostPrompt([HOST])).toEqual({ session: IDENTITY, core: HOST });
	});

	it("leaves a context file's copy of an MCP heading in the user-turn part", () => {
		const [head, project] = ompPrompt();
		const rules = "<repo-rules>\n## MCP Server Instructions\nDocument every server.\n</repo-rules>";
		const withRules = project!.replace("</project-context>", `${rules}\n</project-context>`);
		const split = splitHostPrompt([head!, withRules]);
		expect(split.core).toContain(`${rules}\n</project-context>\n\n# Memory\nRecall first.`);
		expect(split.session).not.toContain("Document every server.");
		expect(split.session.endsWith("## Issues\nSearch before creating issues.")).toBe(true);
	});
});

describe("Antigravity CLI first message on every path", () => {
	const prompt = ompPrompt();
	const split = splitHostPrompt(prompt);
	const systems = (fake: FakeAgy) => fake.sessions.map(session => `${session.method}:${session.system}`);

	it("fresh session: split system prompt, core block before the request", async () => {
		const state = await fixture();
		const first = await turn(state.host, state.started, [user("hi")], prompt);
		expect(systems(first.fake)).toEqual([`new:${split.session}`]);
		expect(first.sent).toBe(`${block(split.core)}hi`);
	});

	it("model and effort switches keep the session and send nothing again", async () => {
		const state = await fixture();
		const first = await turn(state.host, state.started, [user("hi")], prompt);
		const switched = await turn(state.host, first.fake, [...first.messages, user("again")], prompt, {}, other);
		const effort = await turn(state.host, first.fake, [...switched.messages, user("harder")], prompt, {
			reasoning: "high",
		});
		expect(systems(first.fake)).toEqual([`new:${split.session}`]);
		expect([switched.sent, effort.sent]).toEqual(["again", "harder"]);
	});

	it("arriving from another provider and coming back both start a session with everything", async () => {
		const state = await fixture();
		const arrived = await turn(state.host, state.started, [user("hi"), foreign, user("switch")], prompt);
		const back = await turn(
			state.host,
			arrived.fake,
			[...arrived.messages, user("away"), foreign, user("back")],
			prompt,
		);
		expect(systems(arrived.fake)).toEqual([`new:${split.session}`, `new:${split.session}`]);
		expect(arrived.sent.startsWith(block(split.core))).toBe(true);
		expect(back.sent.startsWith(block(split.core))).toBe(true);
	});

	it("resuming in a new process loads the checkpoint with the current system prompt", async () => {
		const state = await checkpointed(prompt);
		const resumed = hostIn(state.dir);
		const next = await turn(resumed.host, resumed.started, [...state.first, user("resumed")], prompt);
		expect(systems(next.fake)).toEqual([`load:${split.session}`]);
		expect(next.sent).toBe("resumed");
	});

	it("resuming after the skill list changed loads the checkpoint with the new system prompt only", async () => {
		const state = await checkpointed(prompt);
		const changed = ompPrompt({ skill: "- beta: Use for beta work." });
		const resumed = hostIn(state.dir);
		const next = await turn(resumed.host, resumed.started, [...state.first, user("resumed")], changed);
		expect(systems(next.fake)).toEqual([`load:${splitHostPrompt(changed).session}`]);
		expect(next.sent).toBe("resumed");
	});

	it("resuming a checkpoint saved before instructions were recorded re-sends the core block", async () => {
		const state = await checkpointed(prompt);
		const output = state.first[1] as AssistantMessage;
		const payload = output.providerPayload;
		if (payload?.type !== "antigravityCli") throw new Error("Expected an Antigravity CLI payload");
		const legacy: AssistantMessage = { ...output, providerPayload: { ...payload, instructions: undefined } };
		const resumed = hostIn(state.dir);
		const next = await turn(resumed.host, resumed.started, [state.first[0]!, legacy, user("resumed")], prompt);
		expect(systems(next.fake)).toEqual([`load:${split.session}`]);
		expect(next.sent).toContain(`${OPEN}\n${split.core}\n</system_instructions>`);
		expect(next.sent.endsWith("resumed")).toBe(true);
	});

	it("compaction replays the summary into a new session with everything", async () => {
		const state = await fixture();
		const first = await turn(state.host, state.started, [user("hi")], prompt);
		const replay = await turn(
			state.host,
			first.fake,
			[user("Summary of the earlier conversation."), user("go")],
			prompt,
		);
		expect(systems(first.fake)).toEqual([`new:${split.session}`, `new:${split.session}`]);
		expect(replay.sent.startsWith(block(split.core))).toBe(true);
		expect(replay.sent).toContain("Summary of the earlier conversation.");
	});

	it("a fork of an earlier answer loads a copy with the current system prompt", async () => {
		const state = await checkpointed(prompt);
		const second = await turn(state.host, state.fake, [...state.first, user("second")], prompt);
		const fork = await turn(state.host, state.fake, [...state.first, user("branch")], prompt);
		expect(second.sent).toBe("second");
		const loads = state.fake.sessions.filter(session => session.method === "load");
		expect(loads).toHaveLength(1);
		expect(loads[0]!.id).not.toBe(state.fake.sessions[0]!.id);
		expect(loads[0]!.system).toBe(split.session);
		expect(fork.sent).toBe("branch");
	});

	it("an agy restart reloads the conversation with the current system prompt", async () => {
		const state = await fixture();
		const first = await turn(state.host, state.started, [user("hi")], prompt, { credentialVersion: "a" });
		const next = await turn(state.host, state.started, [...first.messages, user("again")], prompt, {
			credentialVersion: "b",
		});
		expect(systems(next.fake)).toEqual([`load:${split.session}`]);
		expect(next.sent).toBe("again");
	});

	it("after an aborted turn the next prompt starts a session with everything", async () => {
		const state = await fixture();
		const first = await turn(state.host, state.started, [user("hi")], prompt);
		const abort = new AbortController();
		const aborted = step(state.host, [...first.messages, user("stop me")], prompt, { signal: abort.signal });
		await first.fake.prompts.next();
		abort.abort();
		await expect(aborted.done).rejects.toThrow("aborted");
		const next = await turn(state.host, state.started, [...first.messages, user("retry")], prompt);
		expect(next.fake.sessions.map(session => session.system)).toEqual([split.session]);
		expect(next.sent.startsWith(block(split.core))).toBe(true);
	});

	it("a changed skill or MCP list reloads the same session with the new system prompt and no block", async () => {
		const state = await fixture();
		const first = await turn(state.host, state.started, [user("hi")], prompt);
		const skills = ompPrompt({ skill: "- beta: Use for beta work." });
		const afterSkills = await turn(state.host, first.fake, [...first.messages, user("skills")], skills);
		const servers = ompPrompt({ skill: "- beta: Use for beta work.", server: "Prefer pull requests." });
		const afterServers = await turn(state.host, first.fake, [...afterSkills.messages, user("servers")], servers);
		const id = first.fake.sessions[0]!.id;
		expect(first.fake.sessions).toEqual([
			{ method: "new", id, system: split.session },
			{ method: "load", id, system: splitHostPrompt(skills).session },
			{ method: "load", id, system: splitHostPrompt(servers).session },
		]);
		expect([afterSkills.sent, afterServers.sent]).toEqual(["skills", "servers"]);
	});

	it("changed core text alone keeps the session and re-sends the core block once", async () => {
		const state = await fixture();
		const first = await turn(state.host, state.started, [user("hi")], prompt);
		const core = ompPrompt({ core: "Explain every step." });
		const changed = await turn(state.host, first.fake, [...first.messages, user("now")], core);
		expect(systems(first.fake)).toEqual([`new:${split.session}`]);
		expect(changed.sent).toContain("replace every earlier");
		expect(changed.sent).toContain(`${OPEN}\n${splitHostPrompt(core).core}\n</system_instructions>`);
		expect(changed.sent.endsWith("now")).toBe(true);
	});

	it("a skill list change during a tool call waits for the next user prompt", async () => {
		const state = await fixture();
		const run = step(state.host, [user("read a.txt")], prompt);
		const fake = await state.started.next();
		const pending = await fake.prompts.next();
		const output = fake.call();
		await run.done;
		const call = run.writer.output.content.find(item => item.type === "toolCall");
		if (call?.type !== "toolCall") throw new Error("Expected a tool call");
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: "file body" }],
			isError: false,
			timestamp: 0,
		};
		const changed = ompPrompt({ skill: "- beta: Use for beta work." });
		const messages = [user("read a.txt"), run.writer.output, result];
		const resumed = step(state.host, messages, changed);
		expect((await output).content).toEqual([{ type: "text", text: "file body" }]);
		fake.text("It says file body.");
		pending.response.resolve({ stopReason: "end_turn" });
		await resumed.done;
		expect(systems(fake)).toEqual([`new:${split.session}`]);
		const next = await turn(state.host, fake, [...messages, resumed.writer.output, user("thanks")], changed);
		expect(systems(fake)).toEqual([`new:${split.session}`, `load:${splitHostPrompt(changed).session}`]);
		expect(next.sent).toBe("thanks");
	});
});
