import { describe, expect, it } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { AnthropicMessagesClient } from "@oh-my-pi/pi-ai/providers/anthropic-client";
import type { Context, AssistantMessageEvent } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

function model(baseUrl: string, nonStreaming = true) {
	return buildModel({
		id: "loopback-model",
		name: "Loopback",
		provider: "loopback",
		api: "anthropic-messages",
		baseUrl,
		reasoning: true,
		input: ["text"],
		contextWindow: 8192,
		maxTokens: 1024,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		compat: { nonStreaming },
	});
}
const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] };
function message(content: unknown[], stop_reason = "end_turn") {
	return {
		id: "msg_loopback",
		type: "message",
		role: "assistant",
		model: "loopback-model",
		content,
		stop_reason,
		stop_sequence: null,
		usage: {
			input_tokens: 11,
			output_tokens: 7,
			cache_read_input_tokens: 3,
			cache_creation_input_tokens: 5,
			cache_creation: { ephemeral_5m_input_tokens: 5, ephemeral_1h_input_tokens: 0 },
		},
	};
}

describe("Anthropic non-streaming compatibility", () => {
	it("sends JSON wire requests and preserves text, signed thinking, redactions, tools and continuation", async () => {
		const requests: Record<string, unknown>[] = [];
		const accepts: Array<string | null> = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				accepts.push(req.headers.get("accept"));
				requests.push((await req.json()) as Record<string, unknown>);
				return Response.json(
					message(
						requests.length === 1
							? [
									{ type: "thinking", thinking: "reason", signature: "opaque-signature" },
									{ type: "redacted_thinking", data: "opaque-redaction" },
									{ type: "text", text: "(empty response)" },
									{ type: "tool_use", id: "tool_one", name: "read", input: { path: "one", nested: { n: 1 } } },
									{ type: "tool_use", id: "tool_two", name: "read", input: { path: "two" } },
								]
							: [{ type: "text", text: "finished" }],
						requests.length === 1 ? "tool_use" : "end_turn",
					),
					{ headers: { "request-id": "req_loopback" } },
				);
			},
		});
		try {
			const target = model(server.url.origin);
			const events: AssistantMessageEvent[] = [];
			const raw: unknown[] = [];
			const payloads: unknown[] = [];
			const first = streamAnthropic(target, context, {
				apiKey: "test",
				onPayload: payload => {
					payloads.push(structuredClone(payload));
				},
				onSseEvent: event => {
					raw.push(event);
				},
			});
			for await (const event of first) events.push(event);
			const result = await first.result();
			expect(result.stopReason).toBe("toolUse");
			expect(result.content).toMatchObject([
				{ type: "thinking", thinking: "reason", thinkingSignature: "opaque-signature" },
				{ type: "redactedThinking", data: "opaque-redaction" },
				{ type: "text", text: "(empty response)" },
				{ type: "toolCall", id: "tool_one", name: "read", arguments: { path: "one", nested: { n: 1 } } },
				{ type: "toolCall", id: "tool_two", name: "read", arguments: { path: "two" } },
			]);
			expect(result.usage).toMatchObject({ input: 11, output: 7, cacheRead: 3, cacheWrite: 5, totalTokens: 26 });
			expect(events.filter(event => event.type === "toolcall_end")).toHaveLength(2);
			expect(events.some(event => event.type === "text_delta" && event.delta === "(empty response)")).toBe(true);
			expect(raw).toHaveLength(0);
			expect(payloads[0]).toMatchObject({ stream: false });
			const continuation: Context = {
				messages: [
					...context.messages,
					result,
					{
						role: "toolResult",
						toolCallId: "tool_one",
						toolName: "read",
						content: [{ type: "text", text: "one" }],
						isError: false,
						timestamp: 1,
					},
					{
						role: "toolResult",
						toolCallId: "tool_two",
						toolName: "read",
						content: [{ type: "text", text: "two" }],
						isError: false,
						timestamp: 1,
					},
				],
			};
			const next = await streamAnthropic(target, continuation, { apiKey: "test" }).result();
			expect(next.stopReason).toBe("stop");
			expect(next.content).toMatchObject([{ type: "text", text: "finished" }]);
			expect(requests.every(request => request.stream === false)).toBe(true);
			expect(accepts).toEqual(["application/json", "application/json"]);
			expect(JSON.stringify(requests[1])).toContain('"tool_use_id":"tool_one"');
			expect(JSON.stringify(requests[1])).toContain("opaque-signature");
		} finally {
			await server.stop(true);
		}
	});

	for (const [name, body, status] of [
		[
			"HTTP errors",
			JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "bad request" } }),
			400,
		],
		[
			"in-band errors",
			JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "bad response" } }),
			200,
		],
		["malformed JSON", "{not json", 200],
		["malformed envelopes", JSON.stringify({ type: "message", content: [] }), 200],
	] as const) {
		it(`surfaces ${name}`, async () => {
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch: () => new Response(body, { status, headers: { "content-type": "application/json" } }),
			});
			try {
				const result = await streamAnthropic(model(server.url.origin), context, { apiKey: "test" }).result();
				expect(result.stopReason).toBe("error");
				expect(result.errorMessage).toBeTruthy();
			} finally {
				await server.stop(true);
			}
		});
	}

	it("preserves refusal and length stop semantics", async () => {
		let reason = "max_tokens";
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => Response.json(message([{ type: "text", text: "partial" }], reason)),
		});
		try {
			const target = model(server.url.origin);
			expect((await streamAnthropic(target, context, { apiKey: "test" }).result()).stopReason).toBe("length");
			reason = "refusal";
			const refused = await streamAnthropic(target, context, { apiKey: "test" }).result();
			expect(refused.stopReason).toBe("error");
			expect(refused.errorMessage).toContain("Refusal");
		} finally {
			await server.stop(true);
		}
	});

	it("supports an injected Messages client", async () => {
		let body: unknown;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				body = await req.json();
				return Response.json(message([{ type: "text", text: "custom" }]));
			},
		});
		try {
			const client = new AnthropicMessagesClient({ baseURL: server.url.origin, apiKey: "test" });
			const result = await streamAnthropic(model(server.url.origin), context, { client }).result();
			expect(result.content).toMatchObject([{ type: "text", text: "custom" }]);
			expect(body).toMatchObject({ stream: false });
		} finally {
			await server.stop(true);
		}
	});

	it("aborts while a JSON response body is incomplete", async () => {
		const controller = new AbortController();
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () =>
				new Response(
					new ReadableStream({
						start(stream) {
							stream.enqueue(new TextEncoder().encode('{"type":"message",'));
						},
					}),
					{ headers: { "content-type": "application/json" } },
				),
		});
		try {
			const pending = streamAnthropic(model(server.url.origin), context, {
				apiKey: "test",
				signal: controller.signal,
				fetch: async (input, init) => {
					const response = await fetch(input, init);
					controller.abort();
					return response;
				},
			}).result();
			const result = await pending;
			expect(result.stopReason).toBe("aborted");
		} finally {
			await server.stop(true);
		}
	});
});
