/**
 * Sign-in and token refresh for `antigravity-direct`. The token exchange and
 * every refresh run inside the local relay, so Google's OAuth endpoints see
 * the Antigravity CLI's client rather than Bun's.
 */
import { type } from "@oh-my-pi/omptype";
import * as AIError from "../../error";
import { relayRequest } from "../../providers/antigravity-direct/relay";
import type { RefreshHook } from "../hooks/types";
import type { OAuthController, OAuthCredentials } from "./types";

const PROVIDER = "antigravity-direct";
const LOGIN_TIMEOUT_MS = 10 * 60_000;

const loginStart = type({ id: "string", url: "string" });
const tokenSet = type({
	accessToken: "string",
	refreshToken: "string",
	expiresAt: "number",
	"email?": "string",
	"projectId?": "string",
});

async function relayJson(
	pathname: string,
	body: unknown,
	signal: AbortSignal | undefined,
	fetchImpl?: OAuthController["fetch"],
) {
	const response = await relayRequest(pathname, { body, signal }, fetchImpl);
	const payload: unknown = await response.json().catch(() => undefined);
	if (response.ok) return payload;
	const message =
		typeof payload === "object" && payload !== null && "error" in payload
			? JSON.stringify(payload.error)
			: `HTTP ${response.status}`;
	throw new AIError.OAuthError(`Antigravity sign-in failed: ${message}`, { kind: "validation", provider: PROVIDER });
}

function toCredentials(tokens: typeof tokenSet.infer): OAuthCredentials {
	return {
		access: tokens.accessToken,
		refresh: tokens.refreshToken,
		expires: tokens.expiresAt,
		...(tokens.email ? { email: tokens.email, accountId: tokens.email } : {}),
		...(tokens.projectId ? { projectId: tokens.projectId } : {}),
	};
}

export async function loginAntigravityDirect(ctrl: OAuthController): Promise<OAuthCredentials> {
	if (!ctrl.onPrompt && !ctrl.onManualCodeInput) throw new AIError.OnPromptRequiredError("Antigravity");
	if (ctrl.signal?.aborted) throw new AIError.LoginCancelledError("Antigravity sign-in cancelled");
	ctrl.onProgress?.("Starting the Antigravity relay...");
	const deadline = AbortSignal.timeout(LOGIN_TIMEOUT_MS);
	const signal = ctrl.signal ? AbortSignal.any([ctrl.signal, deadline]) : deadline;
	try {
		const started = loginStart(await relayJson("/agy/oauth/start", {}, signal, ctrl.fetch));
		if (started instanceof type.errors) {
			throw new AIError.OAuthError("The Antigravity relay returned no sign-in URL", {
				kind: "validation",
				provider: PROVIDER,
			});
		}
		// Like the Antigravity CLI, Google redirects to a page that shows the
		// authorization code; nothing listens locally.
		ctrl.onAuth?.({
			url: started.url,
			instructions: "Sign in with Google, then paste the authorization code or the callback URL.",
		});
		const code = await (ctrl.onManualCodeInput
			? ctrl.onManualCodeInput(signal)
			: ctrl.onPrompt!({ message: "Paste the authorization code (or callback URL)", secret: true }));
		const tokens = tokenSet(await relayJson("/agy/oauth/finish", { id: started.id, code }, signal, ctrl.fetch));
		if (tokens instanceof type.errors) {
			throw new AIError.OAuthError("The Antigravity relay returned an incomplete token set", {
				kind: "validation",
				provider: PROVIDER,
			});
		}
		return toCredentials(tokens);
	} catch (error) {
		if (ctrl.signal?.aborted) throw new AIError.LoginCancelledError("Antigravity sign-in cancelled");
		if (deadline.aborted) {
			throw new AIError.OAuthError("Antigravity sign-in timed out", { kind: "timeout", provider: PROVIDER });
		}
		throw error;
	}
}

export const refreshAntigravityDirect: RefreshHook = async (credentials, signal) => {
	const tokens = tokenSet(await relayJson("/agy/oauth/refresh", { refreshToken: credentials.refresh }, signal));
	if (tokens instanceof type.errors) {
		throw new AIError.OAuthError("The Antigravity relay returned an incomplete token set", {
			kind: "validation",
			provider: PROVIDER,
		});
	}
	return { ...credentials, access: tokens.accessToken, refresh: tokens.refreshToken, expires: tokens.expiresAt };
};
