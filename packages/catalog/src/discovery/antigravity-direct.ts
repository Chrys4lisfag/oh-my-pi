import { type } from "@oh-my-pi/omptype";
import { type Effort, THINKING_EFFORTS } from "../effort";
import type { FetchImpl, ModelSpec } from "../types";
import { AGY_RELAY_MODELS_PATH, AGY_RELAY_ORIGIN, ANTIGRAVITY_NATIVE_BASE_URL } from "../wire/antigravity-direct";

const relayModels = type({
	models: type({
		id: "string",
		name: "string",
		efforts: "string[]",
		defaultEffort: "string",
		contextWindow: "number",
		maxOutputTokens: "number",
		images: "boolean",
	}).array(),
});

function knownEfforts(values: readonly string[]): Effort[] {
	return THINKING_EFFORTS.filter(effort => values.includes(effort));
}

export interface AntigravityDirectDiscoveryOptions {
	/** Relay-aware fetch carrying the account's credential; see `AGY_RELAY_ORIGIN`. */
	fetch: FetchImpl;
	/** Request timeout in milliseconds (default 15000). */
	timeoutMs?: number;
	signal?: AbortSignal;
}

/**
 * Lists the models the signed-in account is offered, one row per family.
 * Upstream only has per-effort ids; the relay folds them into a family whose
 * efforts become the model's thinking levels.
 *
 * Returns `null` when the relay or upstream fails, so the bundled roster stays.
 */
export async function fetchAntigravityDirectModels(
	options: AntigravityDirectDiscoveryOptions,
): Promise<ModelSpec<"antigravity-direct">[] | null> {
	const timeout = AbortSignal.timeout(options.timeoutMs ?? 15_000);
	const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
	let payload: unknown;
	try {
		const response = await options.fetch(`${AGY_RELAY_ORIGIN}${AGY_RELAY_MODELS_PATH}`, { method: "POST", signal });
		if (!response.ok) return null;
		payload = await response.json();
	} catch {
		return null;
	}
	const parsed = relayModels(payload);
	if (parsed instanceof type.errors) return null;

	const models: ModelSpec<"antigravity-direct">[] = [];
	for (const entry of parsed.models) {
		const efforts = knownEfforts(entry.efforts);
		if (efforts.length === 0) continue;
		const defaultLevel = efforts.find(effort => effort === entry.defaultEffort);
		models.push({
			id: entry.id,
			name: entry.name,
			api: "antigravity-direct",
			provider: "antigravity-direct",
			baseUrl: ANTIGRAVITY_NATIVE_BASE_URL,
			reasoning: true,
			input: entry.images ? ["text", "image"] : ["text"],
			supportsTools: true,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: entry.contextWindow,
			maxTokens: entry.maxOutputTokens,
			thinking: {
				mode: "effort",
				efforts,
				...(defaultLevel !== undefined ? { defaultLevel } : {}),
				// Every upstream id is a thinking tier, so an effort is always sent.
				requiresEffort: true,
			},
		});
	}
	return models;
}
