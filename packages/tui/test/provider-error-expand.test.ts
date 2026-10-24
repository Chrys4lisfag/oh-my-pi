import { beforeAll, describe, expect, it } from "bun:test";
import * as os from "node:os";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { AssistantMessageComponent } from "@oh-my-pi/pi-tui/chat/assistant-message";
import { SILENT_ABORT_MARKER, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-tui/chat/messages";
import type { DescribeContext, NativeNode } from "@oh-my-pi/pi-tui/native/node";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { DEFAULT_TAB_WIDTH } from "@oh-my-pi/pi-utils";

beforeAll(async () => {
	await initTheme(false);
});

function longError(n: number): string {
	return Array.from({ length: n }, (_, i) => `provider error detail line ${i}`).join("\n");
}

function makeErr(errorMessage: string): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "error",
		errorMessage,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

const nativeContext: DescribeContext = {
	cols: 120,
	reduceMotion: false,
	dark: true,
	supports: () => true,
	feature: () => true,
};

function nodes(root: NativeNode): NativeNode[] {
	return [root, ...(root.c ?? []).flatMap(child => ("k" in child ? nodes(child) : []))];
}

function nativeError(component: AssistantMessageComponent): NativeNode | undefined {
	return nodes(component.describe(nativeContext)).find(
		value => value.p !== undefined && "role" in value.p && value.p.role === "omp.error.message",
	);
}

describe("provider error expand", () => {
	it("qualifies missing provider error bodies instead of rendering an unlabelled fallback", () => {
		const component = new AssistantMessageComponent(makeErr(""));
		const output = Bun.stripANSI(component.render(120).join("\n"));
		expect(output).toContain("[anthropic/claude-sonnet-4-5]");
		expect(output).toContain("Unknown error");
		expect(nativeError(component)?.p).toMatchObject({
			spans: [{ t: "[anthropic/claude-sonnet-4-5]\nUnknown error", s: "mono" }],
		});
	});
	it("wraps a long single-line error across rows instead of cutting it at a fixed column", () => {
		// Regression: a 200-cell body was cut at 110 cells with no expand hint,
		// leaving the tail unreachable even on a wide terminal.
		const body = `400 ${JSON.stringify({
			error: {
				message: "The requested model is not supported.",
				code: "model_not_supported",
				param: "model",
				type: "invalid_request_error",
			},
		})}\nraw-http-request=/home/user/.omp/logs/http-400-requests/1756800000000-abc123.json`;
		const component = new AssistantMessageComponent(makeErr(body));

		const rows = Bun.stripANSI(component.render(80).join("\n"))
			.split("\n")
			.filter(row => row.trim().length > 0);
		for (const row of rows) expect(Bun.stringWidth(row)).toBeLessThanOrEqual(80);
		const joined = rows.map(row => row.trim()).join("");
		expect(joined).toContain('"type":"invalid_request_error"}}');
		expect(joined).toContain("raw-http-request=/home/user/.omp/logs/http-400-requests/1756800000000-abc123.json");
		expect(joined).not.toContain("more line");
	});

	it("clamps a huge single-line error to the row budget with an expand hint", () => {
		const component = new AssistantMessageComponent(makeErr(`502 ${"<p>Bad Gateway</p> ".repeat(200)}`));

		const collapsed = Bun.stripANSI(component.render(100).join("\n"));
		const bodyRows = collapsed.split("\n").filter(row => row.includes("<p>"));
		expect(bodyRows.length).toBe(7);
		expect(collapsed).toMatch(/\+\d+ more lines \(.+ to expand\)/);

		component.setExpanded(true);
		const expanded = Bun.stripANSI(component.render(100).join("\n"));
		expect(expanded.split("\n").filter(row => row.includes("<p>")).length).toBeGreaterThan(8);
		expect(expanded).not.toMatch(/more lines/);
	});

	it("caps a long error collapsed and reveals the full body when expanded", () => {
		const component = new AssistantMessageComponent(makeErr(longError(30)));

		const collapsed = Bun.stripANSI(component.render(120).join("\n"));
		const shown = collapsed.match(/provider error detail line \d+/g) ?? [];
		expect(shown.length).toBe(7);
		expect(collapsed).not.toContain("provider error detail line 29");
		expect(collapsed).toMatch(/\+23 more lines/);

		component.setExpanded(true);
		const expanded = Bun.stripANSI(component.render(120).join("\n"));
		const shownExpanded = expanded.match(/provider error detail line \d+/g) ?? [];
		expect(shownExpanded.length).toBe(30);
		expect(expanded).toContain("provider error detail line 0");
		expect(expanded).toContain("provider error detail line 29");
		expect(expanded).not.toMatch(/more lines/);

		component.setExpanded(false);
		const recollapsed = Bun.stripANSI(component.render(120).join("\n"));
		expect(recollapsed).not.toContain("provider error detail line 29");
	});

	it("reveals the full body inline when expanded while the error is pinned", () => {
		const component = new AssistantMessageComponent(makeErr(longError(30)));

		// The banner above the editor mirrors the error, so the inline block is
		// suppressed while pinned (EventController does this at message_end).
		component.setErrorPinned(true);
		const pinned = Bun.stripANSI(component.render(120).join("\n"));
		expect(pinned).not.toContain("provider error detail line 0");

		// Ctrl+O while pinned must still reach the full body inline.
		component.setExpanded(true);
		const expanded = Bun.stripANSI(component.render(120).join("\n"));
		const shown = expanded.match(/provider error detail line \d+/g) ?? [];
		expect(shown.length).toBe(30);
		expect(expanded).toContain("provider error detail line 29");

		// Collapsing again re-suppresses the pinned inline error.
		component.setExpanded(false);
		const recollapsed = Bun.stripANSI(component.render(120).join("\n"));
		expect(recollapsed).not.toContain("provider error detail line 0");
	});

	it("keeps each failed provider visible after live recovery annotations and reconstruction", () => {
		for (const status of ["recovered", "superseded"] as const) {
			const messages = ["primary-provider", "fallback-provider"].map((provider, index): AssistantMessage => ({
				...makeErr(`${index === 0 ? 503 : 429} upstream failure\noriginal detail for ${provider}`),
				provider,
			}));
			for (const message of messages) {
				const recovery: NonNullable<AssistantMessage["retryRecovery"]> =
					status === "recovered"
						? {
								kind: "auto-retry",
								status,
								attempt: 1,
								recovery: "model",
								note: "switched model; retried",
								recoveredAt: new Date(0).toISOString(),
							}
						: { kind: "auto-retry", status, attempt: 1, recovery: "model", note: "retry exhausted" };
				const live = new AssistantMessageComponent(message);
				live.setErrorPinned(true);
				live.applyRetryRecovery(recovery);
				const persisted: AssistantMessage = JSON.parse(JSON.stringify({ ...message, retryRecovery: recovery }));
				const rebuilt = new AssistantMessageComponent(persisted);
				const output = Bun.stripANSI(live.render(120).join("\n"));
				expect(output).toContain(`[${message.provider}/${message.model}]`);
				for (const line of message.errorMessage!.split("\n")) expect(output).toContain(line);
				expect(Bun.stripANSI(rebuilt.render(120).join("\n"))).toBe(output);
				for (const component of [live, rebuilt]) {
					expect(nativeError(component)?.p).toMatchObject({
						spans: [{ t: `[${message.provider}/${message.model}]\n${message.errorMessage}`, s: "mono" }],
					});
					expect(
						nodes(component.describe(nativeContext)).find(
							value => value.p !== undefined && "role" in value.p && value.p.role === "omp.error.code",
						)?.p,
					).toMatchObject({ text: message.errorMessage!.slice(0, 3) });
				}
			}
		}
	});

	it("sanitizes terminal controls, tabs and embedded home paths while retaining multiline detail", () => {
		const message = makeErr(
			`503 \x1b[31mupstream\x1b[0m\x07\tfailed\r\nraw-http-request=${os.homedir()}/.omp/error.json\nlast detail`,
		);
		const component = new AssistantMessageComponent(message);
		const output = Bun.stripANSI(component.render(120).join("\n"));
		expect(output).toContain("[anthropic/claude-sonnet-4-5]");
		expect(output).toContain(`503 upstream${" ".repeat(DEFAULT_TAB_WIDTH)}failed`);
		expect(output).toContain("raw-http-request=~/.omp/error.json");
		expect(output).toContain("last detail");
		const error = nativeError(component);
		expect(error?.p).toMatchObject({
			spans: [
				{
					t: `[anthropic/claude-sonnet-4-5]\n503 upstream${" ".repeat(DEFAULT_TAB_WIDTH)}failed\nraw-http-request=~/.omp/error.json\nlast detail`,
					s: "mono",
				},
			],
		});
	});

	it("preserves quiet aborts and automatic retry noise without hiding ordinary failures", () => {
		for (const errorMessage of [SILENT_ABORT_MARKER, USER_INTERRUPT_LABEL]) {
			const component = new AssistantMessageComponent({ ...makeErr(errorMessage), stopReason: "aborted" });
			expect(Bun.stripANSI(component.render(120).join("\n")).trim()).toBe("");
			expect(nativeError(component)).toBeUndefined();
		}
		for (const flag of [AIError.Flag.EmptyResponse, AIError.Flag.ThinkingLoop]) {
			const component = new AssistantMessageComponent({
				...makeErr("automatic retry noise"),
				errorId: AIError.create(flag),
			});
			component.applyRetryRecovery({
				kind: "auto-retry",
				status: "superseded",
				attempt: 1,
				recovery: "plain",
				note: "retried",
			});
			expect(Bun.stripANSI(component.render(120).join("\n")).trim()).toBe("");
			expect(nativeError(component)).toBeUndefined();
		}
	});

	it("expands a recovered provider body in ANSI and native rendering without clipping its tail", () => {
		const message: AssistantMessage = {
			...makeErr(longError(30)),
			retryRecovery: {
				kind: "auto-retry",
				status: "recovered",
				attempt: 1,
				recovery: "model",
				note: "switched model; retried",
				recoveredAt: new Date(0).toISOString(),
			},
		};
		const component = new AssistantMessageComponent(message);
		expect(nativeError(component)?.p).toMatchObject({ lines: 8 });
		component.setExpanded(true);
		expect(Bun.stripANSI(component.render(120).join("\n"))).toContain("provider error detail line 29");
		expect(nativeError(component)?.p).toMatchObject({ lines: undefined });
		expect(nativeError(component)?.p).toMatchObject({
			spans: [{ t: `[${message.provider}/${message.model}]\n${message.errorMessage}`, s: "mono" }],
		});
	});
});
