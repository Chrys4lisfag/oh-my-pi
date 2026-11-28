import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { fetchAntigravityDirectModels } from "@oh-my-pi/pi-catalog/discovery/antigravity-direct";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getModelPricingStatus } from "@oh-my-pi/pi-catalog/models";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

function bundled(id: string) {
	return buildModel({
		id,
		name: id,
		api: "antigravity-direct",
		provider: "antigravity-direct",
		baseUrl: "https://daily-cloudcode-pa.googleapis.com",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
	});
}

function relay(respond: () => Response): { fetch: FetchImpl; urls: string[] } {
	const urls: string[] = [];
	const send = async (input: Parameters<typeof fetch>[0]) => {
		urls.push(String(input));
		return respond();
	};
	return { fetch: Object.assign(send, { preconnect: fetch.preconnect }), urls };
}

describe("antigravity-direct thinking levels", () => {
	// Upstream has one id per effort and none without thinking; an effort the
	// family lacks is a 404, so the ladder must be exactly the family's tiers.
	it("offers each family the efforts upstream has ids for", () => {
		expect(bundled("gemini-4-neon").thinking?.efforts).toEqual([
			Effort.Low,
			Effort.Medium,
			Effort.High,
			Effort.XHigh,
		]);
		expect(bundled("gemini-4-hydrogen").thinking?.efforts).toEqual([
			Effort.Low,
			Effort.Medium,
			Effort.High,
			Effort.XHigh,
		]);
		expect(bundled("claude-opus-5-5").thinking?.efforts).toEqual([Effort.Low, Effort.Medium, Effort.High]);
		expect(bundled("gpt-oss-120b").thinking?.efforts).toEqual([Effort.Medium]);
	});

	it("defaults Neon to high and the other families to medium", () => {
		expect(bundled("gemini-4-neon").thinking?.defaultLevel).toBe(Effort.High);
		expect(bundled("gemini-4-carbon").thinking?.defaultLevel).toBe(Effort.Medium);
		expect(bundled("claude-sonnet-5-5").thinking?.defaultLevel).toBe(Effort.Medium);
	});

	// A turn begun by another model carries tool calls with no signature this
	// backend issued; Gemini rejects the whole request unless they are marked.
	it("marks unsigned tool calls so a mid-turn switch from another model is accepted", () => {
		expect(bundled("gemini-4-neon").compat.requiresSkipThoughtSignature).toBe(true);
		expect(bundled("claude-opus-5-5").compat.requiresSkipThoughtSignature).toBe(true);
	});

	it("reports plan-covered pricing rather than free", () => {
		expect(getModelPricingStatus(bundled("gemini-4-neon"))).toBe("included");
	});
});

describe("fetchAntigravityDirectModels", () => {
	it("turns the relay's families into single-name models whose efforts are the thinking levels", async () => {
		const { fetch: relayFetch, urls } = relay(() =>
			Response.json({
				models: [
					{
						id: "gemini-4-neon",
						name: "Gemini 4 Neon",
						// `turbo` is a level this client has no effort for; it is dropped.
						efforts: ["low", "medium", "high", "xhigh", "turbo"],
						defaultEffort: "high",
						contextWindow: 1_048_576,
						maxOutputTokens: 262_144,
						images: true,
					},
					{
						id: "gpt-oss-120b",
						name: "GPT-OSS 120B",
						efforts: ["medium"],
						defaultEffort: "medium",
						contextWindow: 131_072,
						maxOutputTokens: 32_768,
						images: false,
					},
					{
						id: "future-model",
						name: "Future",
						efforts: ["turbo"],
						defaultEffort: "turbo",
						contextWindow: 1,
						maxOutputTokens: 1,
						images: false,
					},
				],
			}),
		);

		const models = await fetchAntigravityDirectModels({ fetch: relayFetch });

		expect(urls).toEqual(["http://agynative.invalid/agy/models"]);
		expect(models?.map(model => model.id)).toEqual(["gemini-4-neon", "gpt-oss-120b"]);
		const [neon, oss] = models ?? [];
		expect(neon).toMatchObject({
			api: "antigravity-direct",
			provider: "antigravity-direct",
			input: ["text", "image"],
			contextWindow: 1_048_576,
			maxTokens: 262_144,
			thinking: {
				mode: "effort",
				efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh],
				defaultLevel: Effort.High,
				requiresEffort: true,
			},
		});
		expect(oss?.input).toEqual(["text"]);
		expect(oss?.thinking?.efforts).toEqual([Effort.Medium]);
	});

	it("keeps the bundled roster when the relay or upstream fails", async () => {
		expect(await fetchAntigravityDirectModels(relay(() => new Response("nope", { status: 502 })))).toBeNull();
		expect(await fetchAntigravityDirectModels(relay(() => Response.json({ unexpected: true })))).toBeNull();
	});
});
