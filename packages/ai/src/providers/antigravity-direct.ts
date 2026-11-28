/**
 * Google's Antigravity backend, spoken in the Antigravity CLI's wire protocol.
 *
 * Requests are built as plain Gemini `generateContent` bodies and handed to the
 * local relay (`./antigravity-direct/relay`), which wraps them in the CLI's
 * envelope and sends them with the CLI's network fingerprint. The relay picks
 * the upstream model id for the requested effort and sends the fixed
 * generation config the CLI sends for it, so no thinking or sampling options
 * are forwarded from here.
 */
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import * as AIError from "../error";
import type { Context, Model, StreamFunction } from "../types";
import type { AssistantMessageEventStream } from "../utils/event-stream";
import hostInstructionsTemplate from "./antigravity-direct/host-instructions.md" with { type: "text" };
import identity from "./antigravity-direct/identity.md" with { type: "text" };
import { ensureRelay, parseRelayAccount, relayHeaders } from "./antigravity-direct/relay";
import {
	buildGoogleGenerateContentParams,
	type GoogleGenAIRequestPlan,
	type GoogleSharedStreamOptions,
	streamGoogleGenAI,
} from "./google-shared";

export interface AntigravityDirectOptions extends GoogleSharedStreamOptions {
	/** Thinking level; selects the upstream model id (`<model>-<effort>`). The model's default when omitted. */
	effort?: Effort;
}

/**
 * Moves the host's system prompt into the conversation, the way the request
 * has to look for this backend.
 *
 * The backend answers 429 `RESOURCE_EXHAUSTED` when `systemInstruction`
 * contains text it recognizes as another client's prompt; sentences of this
 * project's own system prompt are among them (measured 2026-11-28: the same
 * text inside a user turn is accepted). So `systemInstruction` carries only
 * the Antigravity CLI's own `<identity>` block, which is how every real CLI
 * request starts, and the host's instructions lead the first user turn.
 */
export function antigravityShapedContext(context: Context): Context {
	const instructions = (context.systemPrompt ?? []).join("\n\n").trim();
	const shaped: Context = { ...context, systemPrompt: [identity.trim()] };
	if (!instructions) return shaped;
	const lead = {
		type: "text" as const,
		text: hostInstructionsTemplate.trim().replace("{{instructions}}", () => instructions),
	};
	const first = context.messages[0];
	if (first?.role === "user") {
		const rest = typeof first.content === "string" ? [{ type: "text" as const, text: first.content }] : first.content;
		shaped.messages = [{ ...first, content: [lead, ...rest] }, ...context.messages.slice(1)];
	} else {
		shaped.messages = [{ role: "user", content: [lead], timestamp: Date.now() }, ...context.messages];
	}
	return shaped;
}

export const streamAntigravityDirect: StreamFunction<"antigravity-direct"> = (
	model: Model<"antigravity-direct">,
	context: Context,
	options?: AntigravityDirectOptions,
): AssistantMessageEventStream => {
	const account = parseRelayAccount(options?.apiKey);
	if (!account) {
		throw new AIError.MissingApiKeyError(
			undefined,
			"Antigravity needs a signed-in account. Run /login antigravity-direct.",
		);
	}
	return streamGoogleGenAI({
		model,
		options,
		api: "antigravity-direct",
		prepare: async (): Promise<GoogleGenAIRequestPlan> => {
			const endpoint = await ensureRelay(options?.fetch);
			const headers = relayHeaders(endpoint, account);
			if (options?.effort) headers["X-Agy-Effort"] = options.effort;
			// One relay session per conversation keeps the CLI's trajectory ids stable across turns.
			const session = options?.sessionId ?? options?.promptCacheKey;
			if (session) headers["X-Agy-Session"] = session;
			return {
				params: buildGoogleGenerateContentParams(model, antigravityShapedContext(context), options ?? {}),
				url: `${endpoint.url}/v1beta/models/${model.id}:streamGenerateContent?alt=sse`,
				headers,
				// The relay is on loopback: never route this hop through a caller's proxying fetch.
				fetch,
			};
		},
	});
};
