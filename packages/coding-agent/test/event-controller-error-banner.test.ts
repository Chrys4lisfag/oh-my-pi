import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { AssistantView } from "@oh-my-pi/pi-coding-agent/modes/types";
import { PREVIEW_LIMITS, TRUNCATE_LENGTHS } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { workingLabel, workingMessage, type WorkingSpec } from "../src/ui/dock/working";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { assistant, emit, thinkingTracker, useEventControllerEnv } from "./helpers/t-coding-agen-1";
import { blockText, transcriptText } from "./helpers/transcript-text";

/** The key the event controller files a retry-superseded reply under (its private `messagePersistenceKey`). */
function persistenceKey(view: AssistantView): string {
	const message = view.message.peek();
	if (!message) throw new Error("Expected an assistant message on the view");
	return [
		"assistant",
		message.timestamp,
		message.provider,
		message.model,
		message.responseId ?? "",
		message.stopReason,
	].join(":");
}

useEventControllerEnv();
afterEach(() => {
	vi.restoreAllMocks();
	setSystemTime();
});

function createFixture(streamingMessage?: AssistantMessage) {
	const sessionState = { isStreaming: false };
	const ctx = createInteractiveModeContext(
		Object.assign(thinkingTracker(), {
			streamingMessage,
			session: {
				get isStreaming() {
					return sessionState.isStreaming;
				},
			},
		}),
	);
	// The streaming reply the turn ends on.
	const streaming = ctx.presentAssistant();
	if (streamingMessage) ctx.streaming = streaming;
	return {
		controller: new EventController(ctx),
		ctx,
		sessionState,
		streaming,
		setErrorPinned: vi.spyOn(streaming.errorPinned, "set"),
		showPinnedError: vi.spyOn(ctx, "showPinnedError"),
		clearPinnedError: vi.spyOn(ctx, "clearPinnedError"),
		showError: vi.spyOn(ctx, "showError"),
	};
}

/** A fixture whose streaming turn just ended on `message`. */
async function endedOn(message: AssistantMessage) {
	const fixture = createFixture(message);
	await emit(fixture.controller, "message_end", { message });
	return fixture;
}

function errorReply(errorMessage: string, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return assistant("draft", { stopReason: "error", errorMessage, ...overrides });
}

function transientError(errorMessage: string): AssistantMessage {
	return errorReply(errorMessage, { errorId: AIError.create(AIError.Flag.Transient) });
}

function emptyOutputError(): AssistantMessage {
	return errorReply("Gemini API returned a thought-only response without final output", {
		content: [{ type: "thinking", thinking: "Reasoning finished without final output." }],
		errorId: AIError.create(AIError.Flag.Transient, AIError.Flag.EmptyResponse),
	});
}

describe("EventController error banner", () => {
	it("bounds and sanitizes multiline provider errors in fallback warnings", async () => {
		const { controller, ctx } = createFixture();
		const showWarning = vi.spyOn(ctx, "showWarning");
		const reason = `Request failed: \u001b[31m503 unavailable\u001b[0m\n${"<html>error</html>\n".repeat(1000)}`;
		await emit(controller, "retry_fallback_applied", {
			from: "source/model",
			to: "target/model",
			role: "default",
			reason,
		});
		const warning = showWarning.mock.calls[0][0];
		expect(warning).toContain("source/model -> target/model");
		const lines = warning.split("\n");
		expect(lines).toHaveLength(2);
		expect(lines[1]).toContain("503 unavailable");
		expect(lines[1]).not.toContain("\u001b");
		expect(Bun.stringWidth(lines[1])).toBeLessThanOrEqual(TRUNCATE_LENGTHS.LINE * PREVIEW_LIMITS.COLLAPSED_LINES);
	});

	it("pins a terminal provider error, hiding the inline copy until the next turn starts", async () => {
		const errorMessage = "Output blocked by content filtering policy";
		const { controller, showPinnedError, clearPinnedError, setErrorPinned } = await endedOn(errorReply(errorMessage));

		expect(showPinnedError).toHaveBeenCalledTimes(1);
		const banner = String(showPinnedError.mock.calls[0][0]);
		expect(banner).toContain("anthropic/claude-sonnet-4-5");
		expect(banner).toContain(errorMessage);
		expect(setErrorPinned).toHaveBeenCalledWith(true);
		setErrorPinned.mockClear();

		await emit(controller, "agent_start");
		expect(clearPinnedError).toHaveBeenCalledTimes(1);
		expect(setErrorPinned).toHaveBeenCalledWith(false);
	});

	it.each([
		["a normal stop", assistant("draft")],
		["an aborted turn", assistant("draft", { stopReason: "aborted", errorMessage: "Operation aborted" })],
	])("does not pin a banner for %s", async (_name, message) => {
		const { showPinnedError } = await endedOn(message);
		expect(showPinnedError).not.toHaveBeenCalled();
	});

	it("shows the same Beijing-time quota reset in the banner and retry row", async () => {
		setSystemTime(new Date("2026-01-05T00:00:00Z"));
		const errorMessage = "Usage limit reached. Your limit will reset at 2026-01-05 09:00:00";
		const message = errorReply(errorMessage, { provider: "zai", errorId: AIError.create(AIError.Flag.UsageLimit) });
		const { controller, ctx, showPinnedError } = await endedOn(message);
		const label = "Zai account usage limit reached; resets in 1h";
		expect(showPinnedError).toHaveBeenCalledWith(label);
		await emit(controller, "auto_retry_start", {
			attempt: 1,
			maxAttempts: 3,
			delayMs: 3_600_000,
			errorMessage,
			errorId: message.errorId,
		});
		const now = Date.now();
		expect(ctx.showWorking).toHaveBeenCalledWith(
			"retry",
			expect.objectContaining({
				variant: expect.objectContaining({ reason: "Zai account usage limit reached", resetAt: now + 3_600_000 }),
			}),
		);
		const showWorking = ctx.showWorking as unknown as { mock: { calls: [string, WorkingSpec][] } };
		const spec = showWorking.mock.calls.at(-1)![1];
		expect(workingLabel(spec, now)).toBe(`Retrying · attempt 1 of 3 · ${label}`);
	});

	it("suppresses a recoverable empty-output error while session continuation starts", async () => {
		const { controller, showPinnedError, setErrorPinned } = await endedOn(emptyOutputError());

		expect(setErrorPinned).toHaveBeenCalledWith(true);
		expect(showPinnedError).not.toHaveBeenCalled();
		setErrorPinned.mockClear();

		await emit(controller, "agent_start");
		expect(setErrorPinned).not.toHaveBeenCalled();
	});

	it("keeps a terminal empty-output error pinned without adding a duplicate failure banner", async () => {
		const message = emptyOutputError();
		const { controller, showPinnedError, clearPinnedError, showError } = await endedOn(message);
		expect(showPinnedError).not.toHaveBeenCalled();

		const finalError = "Assistant returned no final output after retry cap; try switching models";
		message.errorId = AIError.create();
		message.errorMessage = finalError;
		clearPinnedError.mockClear();
		await emit(controller, "auto_retry_end", { success: false, attempt: 3, finalError });

		expect(clearPinnedError).not.toHaveBeenCalled();
		expect(showError).not.toHaveBeenCalled();
		const banner = String(showPinnedError.mock.calls.at(-1)![0]);
		expect(banner).toContain(`${message.provider}/${message.model}`);
		expect(banner).toContain(finalError);
	});

	it("preserves distinct providers sharing a model across retry hops and annotations", async () => {
		const { controller, ctx, showPinnedError } = createFixture();
		const failures = ["provider-a", "provider-b", "provider-c"].map((provider, index) =>
			errorReply(`${provider} rejected request`, {
				provider,
				model: "shared-model",
				content: [],
				timestamp: 1000 + index,
			}),
		);
		const views: AssistantView[] = [];
		const assertVisible = (count: number) => {
			const transcript = transcriptText(ctx.shell, 200);
			for (const message of failures.slice(0, count)) {
				expect(transcript).toContain(`${message.provider}/${message.model}`);
				expect(transcript).toContain(message.errorMessage!);
			}
		};
		await controller.handleEvent({ type: "agent_start" });
		for (const [index, message] of failures.entries()) {
			await controller.handleEvent({
				type: "message_start",
				message: { ...message, stopReason: "stop", errorMessage: undefined },
			});
			const view = ctx.streaming;
			if (!view) throw new Error("Expected a streaming assistant view");
			views.push(view);
			await controller.handleEvent({ type: "message_end", message });
			const banner = String(showPinnedError.mock.calls.at(-1)![0]);
			expect(banner).toContain(`${message.provider}/${message.model}`);
			expect(banner).toContain(message.errorMessage!);
			if (index < failures.length - 1) {
				await controller.handleEvent({
					type: "auto_retry_start",
					attempt: index + 1,
					maxAttempts: 2,
					delayMs: 0,
					errorMessage: message.errorMessage!,
				});
				await controller.handleEvent({ type: "agent_start" });
				assertVisible(index + 1);
			}
		}
		await controller.handleEvent({
			type: "auto_retry_end",
			success: false,
			attempt: 2,
			finalError: failures[2].errorMessage,
			retryErrors: views.slice(0, 2).map((view, index) => ({
				entryId: `retry-${index}`,
				note: "switched provider; retried",
				persistenceKey: persistenceKey(view),
				retryRecovery: {
					kind: "auto-retry",
					status: index === 0 ? "recovered" : "superseded",
					attempt: index + 1,
					recoveredAt: "2026-10-22T00:00:00.000Z",
					recovery: "model",
					note: "switched provider; retried",
				},
			})),
		});
		assertVisible(2);
		const banner = String(showPinnedError.mock.calls.at(-1)![0]);
		expect(banner).toContain("provider-c/shared-model");
		expect(banner).toContain(failures[2].errorMessage!);
	});

	it("pins the retry failure when the spent budget rewrites the turn's error", async () => {
		const message = transientError("500 upstream overloaded");
		const { controller, showPinnedError, showError } = await endedOn(message);
		showPinnedError.mockClear();
		message.errorMessage = "Retry budget exhausted after 2 retries: 500 upstream overloaded";

		await emit(controller, "auto_retry_end", { success: false, attempt: 2, finalError: "500 upstream overloaded" });

		expect(showError).not.toHaveBeenCalled();
		const banner = String(showPinnedError.mock.calls.at(-1)![0]);
		expect(banner).toContain("Retry failed after 2 attempts");
		expect(banner).toContain(`${message.provider}/${message.model}`);
		expect(banner).toContain("500 upstream overloaded");
	});

	it("pins no banner in Tern over a reply's own error card, only over a reply that made tool calls", async () => {
		/** Whether ending a native turn on `message`, then failing its retries when `retried`, pins a banner. */
		const pins = async (message: AssistantMessage, retried = false) => {
			const { controller, ctx, showPinnedError, showError } = createFixture(message);
			vi.spyOn(ctx.shell, "native").mockReturnValue(true);
			await emit(controller, "message_end", { message });
			if (retried) {
				await emit(controller, "auto_retry_end", { success: false, attempt: 3, finalError: message.errorMessage });
				expect(showError).not.toHaveBeenCalled();
			}
			return showPinnedError.mock.calls.length > 0;
		};
		const toolCall = { type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.ts" } } as const;

		expect(await pins(errorReply("Refusal (reasoning_extraction)"))).toBe(false);
		expect(await pins(transientError("Service unavailable"), true)).toBe(false);
		expect(await pins(errorReply("Refusal (reasoning_extraction)", { content: [toolCall] }))).toBe(true);
	});

	it("keeps retry-attempt context when a terminal provider error is pinned", async () => {
		const errorMessage = "Service unavailable";
		const message = transientError(errorMessage);
		const { controller, showPinnedError, showError } = await endedOn(message);
		showPinnedError.mockClear();

		await emit(controller, "auto_retry_end", { success: false, attempt: 3, finalError: "Service unavailable" });

		expect(showError).not.toHaveBeenCalled();
		const banner = String(showPinnedError.mock.calls.at(-1)![0]);
		expect(banner).toContain(`${message.provider}/${message.model}`);
		expect(banner).toContain(errorMessage);
		expect(banner).toContain("3 attempts");
	});

	it("surfaces a local continuation failure instead of the stale pinned provider error", async () => {
		const providerError = "Service unavailable";
		const message = transientError(providerError);
		const { controller, showPinnedError, clearPinnedError, showError, setErrorPinned } = await endedOn(message);
		await emit(controller, "auto_retry_start", {
			attempt: 1,
			maxAttempts: 2,
			delayMs: 0,
			errorMessage: providerError,
			errorId: message.errorId,
		});
		expect(clearPinnedError).toHaveBeenCalled();
		showPinnedError.mockClear();
		setErrorPinned.mockClear();

		const finalError = `Retry continuation failed locally: local hook failed. Original error: ${providerError}`;
		await emit(controller, "auto_retry_end", { success: false, attempt: 1, finalError });

		expect(showPinnedError).not.toHaveBeenCalled();
		expect(setErrorPinned).toHaveBeenCalledWith(false);
		const failure = showError.mock.calls.at(-1)![0];
		expect(failure).toContain(`${message.provider}/${message.model}`);
		expect(failure).toContain(finalError);
		expect(failure).toContain("1 attempts");
	});

	it("shows a failed retry banner when no terminal assistant error exists", async () => {
		const { controller, showError } = createFixture();
		const finalError = "Assistant returned empty stop after retry cap";

		await emit(controller, "auto_retry_end", { success: false, attempt: 3, finalError });

		const failure = showError.mock.calls.at(-1)![0];
		expect(failure).toContain("3 attempts");
		expect(failure).toContain(finalError);
	});

	it("keeps a recovered attempt's error out of the banner and transcript", async () => {
		const errorMessage = "The socket connection was closed unexpectedly before the response completed";
		const message = transientError(errorMessage);
		message.content = [{ type: "thinking", thinking: "Partial reasoning" }];
		const { controller, ctx, clearPinnedError, setErrorPinned, streaming } = await endedOn(message);
		clearPinnedError.mockClear();
		setErrorPinned.mockClear();

		// The retry row counts its delay down from the wall clock; hold it still so the row shows the whole delay.
		setSystemTime(Date.now());
		await emit(controller, "auto_retry_start", {
			attempt: 1,
			maxAttempts: 3,
			delayMs: 500,
			errorMessage,
			errorId: message.errorId,
		});

		expect(clearPinnedError).toHaveBeenCalledTimes(1);
		expect(ctx.working).toBe("retry");
		const showWorking = ctx.showWorking as unknown as { mock: { calls: [string, WorkingSpec][] } };
		const spec = showWorking.mock.calls.at(-1)![1];
		expect(workingMessage(spec, spec.startedAt, key => key)).toContain(
			"Retrying (1/3) in 500ms · The socket connection was closed",
		);

		await emit(controller, "agent_start");
		expect(setErrorPinned).not.toHaveBeenCalledWith(false);

		const retryRecovery = {
			kind: "auto-retry",
			status: "recovered",
			attempt: 1,
			recovery: "plain",
			note: "error; retried",
		} as const;
		await emit(controller, "auto_retry_end", {
			success: true,
			attempt: 1,
			retryErrors: [
				{ entryId: "entry", persistenceKey: "test-persistence-key", note: "error; retried", retryRecovery },
			],
		});

		expect(streaming.message.peek()?.retryRecovery as unknown).toEqual(retryRecovery);
		const transcript = blockText(streaming.block);
		expect(transcript).not.toContain(errorMessage);
		expect(transcript).toContain("error; retried");
	});

	it("initializes a new provider error from the active expanded mode", async () => {
		const errorMessage = Array.from({ length: 30 }, (_, i) => `provider error detail line ${i}`).join("\n");
		const { controller, ctx } = createFixture();
		ctx.toolOutputExpanded = true;

		await emit(controller, "message_start", { message: assistant() });
		const view = ctx.streaming!;
		view.message.set(errorReply(errorMessage, { content: [] }));

		const rendered = blockText(view.block);
		expect(rendered).toContain("provider error detail line 29");
		expect(rendered).not.toContain("more lines");
	});

	it("hides a reply's inline error while pinned and restores it afterwards", () => {
		const message = errorReply("400 invalid reasoning value", { content: [] });
		const view = createFixture().ctx.presentAssistant(message);
		const qualified = `${message.provider}/${message.model}`;

		expect(blockText(view.block)).toContain(qualified);
		expect(blockText(view.block)).toContain("400 invalid reasoning value");
		view.errorPinned.set(true);
		expect(blockText(view.block)).not.toContain(qualified);
		expect(blockText(view.block)).not.toContain("400 invalid reasoning value");
		view.errorPinned.set(false);
		expect(blockText(view.block)).toContain(qualified);
		expect(blockText(view.block)).toContain("400 invalid reasoning value");
	});
});

it("shows the first observed thinking delta on the active streaming component", async () => {
	const { controller, ctx } = createFixture();
	await emit(controller, "message_start", { message: assistant() });
	const view = ctx.streaming!;

	await emit(controller, "message_update", {
		message: assistant([{ type: "thinking", thinking: "server-side reasoning" }]),
		assistantMessageEvent: { type: "thinking_delta", delta: "server-side reasoning", contentIndex: 0 },
	});

	expect(blockText(view.block, 80)).toContain("server-side reasoning");
});

describe("EventController working row reconciliation", () => {
	const retryRow: WorkingSpec = {
		label: "Retrying",
		startedAt: 0,
		variant: { kind: "retry", attempt: 1, max: 3, delayMs: 1000 },
	};

	it("restores the working row after compaction while the focused session streams", async () => {
		const { controller, ctx, sessionState } = createFixture();
		ctx.showWorking("compaction", { label: "Compacting…", startedAt: 0, variant: { kind: "compaction" } });
		sessionState.isStreaming = true;

		await emit(controller, "auto_compaction_end", {
			action: "context-full",
			result: undefined,
			aborted: false,
			willRetry: false,
			skipped: true,
		});

		expect(ctx.clearWorking).toHaveBeenCalledWith("compaction");
		expect(ctx.flushCompactionQueue).toHaveBeenCalledWith({ willRetry: false });
		expect(ctx.ensureWorkingRow).toHaveBeenCalledTimes(1);
		expect(ctx.working).toBe("turn");
	});

	// A transient row (auto-compaction / auto-retry) can take the working row down mid-turn, e.g. while a
	// `task` subagent runs (#3858); the next live tool event restores it, unless a retry countdown holds it.
	it.each([
		["tool_execution_update", { toolCallId: "missing", partialResult: {} }],
		[
			"tool_execution_end",
			{
				toolCallId: "task-1",
				toolName: "task",
				isError: false,
				result: { content: [{ type: "text", text: "ok" }], details: {} },
			},
		],
	] as const)("self-heals a missing working row on %s, but not over a retry countdown", async (type, fields) => {
		const healed = createFixture();
		healed.sessionState.isStreaming = true;
		await emit(healed.controller, type, fields);
		expect(healed.ctx.ensureWorkingRow).toHaveBeenCalledTimes(1);

		const retrying = createFixture();
		retrying.ctx.showWorking("retry", retryRow);
		retrying.sessionState.isStreaming = true;
		await emit(retrying.controller, type, fields);
		expect(retrying.ctx.ensureWorkingRow).not.toHaveBeenCalled();
		expect(retrying.ctx.working).toBe("retry");
	});
});
