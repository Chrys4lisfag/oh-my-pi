import { describe, expect, it } from "bun:test";
import { antigravityShapedContext } from "@oh-my-pi/pi-ai/providers/antigravity-direct";
import type { Context } from "@oh-my-pi/pi-ai/types";

// The backend rejects requests whose systemInstruction carries a foreign
// client's prompt, so none of the host's system text may stay there.
describe("antigravityShapedContext", () => {
	const host = ["You are a host agent.", "Rule: $& stays literal."];

	it("keeps only the Antigravity identity as the system prompt and leads the first user turn with the host's", () => {
		const context: Context = {
			systemPrompt: host,
			messages: [
				{ role: "user", content: "first question", timestamp: 1 },
				{ role: "user", content: "second question", timestamp: 2 },
			],
		};

		const shaped = antigravityShapedContext(context);

		expect(shaped.systemPrompt).toHaveLength(1);
		expect(shaped.systemPrompt?.[0]).toStartWith("<identity>\nYou are Antigravity,");
		expect(shaped.systemPrompt?.[0]).not.toContain("host agent");
		expect(shaped.messages[0]).toEqual({
			role: "user",
			timestamp: 1,
			content: [
				{
					type: "text",
					text: "<system_instructions>\nYou are a host agent.\n\nRule: $& stays literal.\n</system_instructions>",
				},
				{ type: "text", text: "first question" },
			],
		});
		expect(shaped.messages[1]).toBe(context.messages[1]!);
		// The caller's context is reused across turns and must stay as it was.
		expect(context.messages[0]?.content).toBe("first question");
		expect(context.systemPrompt).toBe(host);
	});

	it("keeps image parts of the first user turn after the instructions", () => {
		const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
		const shaped = antigravityShapedContext({
			systemPrompt: host,
			messages: [{ role: "user", content: [image], timestamp: 1 }],
		});
		const first = shaped.messages[0];
		expect(first?.role === "user" && Array.isArray(first.content) ? first.content[1] : undefined).toBe(image);
	});

	it("adds no instructions turn when the host has no system prompt", () => {
		const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 1 }] };
		const shaped = antigravityShapedContext(context);
		expect(shaped.messages).toBe(context.messages);
		expect(shaped.systemPrompt?.[0]).toStartWith("<identity>");
	});
});
