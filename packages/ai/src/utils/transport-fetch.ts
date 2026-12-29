import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { stencilCloudTunnelUrl } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import {
	isUnexpectedSocketCloseMessage,
	resolveExtraCa,
	withExtraCaInit,
	withInsecureTlsInit,
} from "@oh-my-pi/pi-utils";
import { ConnectionLostBeforeResponseError } from "../error";
import type * as CoworkFetchModule from "../providers/cowork-fetch";
import { withInferenceUserAgent } from "../providers/inference-headers";
import { piNativeTunnelUrl } from "../providers/pi-native-client";

// Lazy loader: keeps cowork-fetch (node:https, internal:http, node:tls, node:zlib)
// off CLI startup until an Anthropic Messages request actually runs.
let coworkFetchPromise: Promise<typeof CoworkFetchModule.coworkFetch> | undefined;
const lazyCoworkFetch: FetchImpl = async (input, init) => {
	coworkFetchPromise ??= import("../providers/cowork-fetch").then(m => m.coworkFetch);
	const fn = await coworkFetchPromise;
	return fn(input, init);
};
import type { Api, FetchImpl, Model } from "../types";
import { getProxyForProvider, withProxyInit } from "./proxy";
import { createFetchRequestDebugSession, isRequestDebugEnabled } from "./request-debug";
import { assertConfiguredNoLogRequest, getConfiguredExtraBody } from "./request-body-policy";
import type * as TunnelFetchModule from "./tunnel-fetch";

// Lazy loader: the delta tunnel brings node:zlib and the WebSocket channel, which only an
// opted-in request needs.
let tunnelFetchPromise: Promise<typeof TunnelFetchModule.tunnelFetch> | undefined;
function lazyTunnelFetch(direct: FetchImpl, target: TunnelFetchModule.TunnelFetchTarget): FetchImpl {
	let tunneled: FetchImpl | undefined;
	const fetch: FetchImpl = async (input, init) => {
		if (!tunneled) {
			tunnelFetchPromise ??= import("./tunnel-fetch").then(m => m.tunnelFetch);
			tunneled = (await tunnelFetchPromise)(direct, target);
		}
		return tunneled(input, init);
	};
	if (direct.preconnect) fetch.preconnect = direct.preconnect;
	return fetch;
}

/**
 * The delta tunnel `model`'s inference POSTs may ride: the `omp auth-gateway` a pi-native provider
 * streams through, or Stencil Cloud for a provider whose catalog rule marks one; else none.
 */
function deltaTunnelUrl(model: Model<Api>): string | undefined {
	if (model.transport === "pi-native") return piNativeTunnelUrl(model);
	return resolveCatalogPolicy(model).supportsDeltaTunnel === true ? stencilCloudTunnelUrl(model.baseUrl) : undefined;
}

/** Bytes `fetch` sends for `body`, or `undefined` when only reading it would tell. */
function requestBodyBytes(body: RequestInit["body"]): number | undefined {
	if (typeof body === "string") return Buffer.byteLength(body);
	return body instanceof ArrayBuffer || ArrayBuffer.isView(body) ? body.byteLength : undefined;
}

/**
 * Calls `fetch` with the request untouched. A socket closed before the response
 * headers rejects with how long the request ran and how large its body was,
 * keeping Bun's error as `cause`. Once headers arrive `fetch` has resolved, so a
 * later drop fails the body read with its own error.
 */
async function fetchNamingLostConnection(
	fetch: FetchImpl,
	input: string | URL | Request,
	init: RequestInit | undefined,
): Promise<Response> {
	const startedAt = performance.now();
	try {
		return await fetch(input, init);
	} catch (error) {
		if (!(error instanceof Error) || !isUnexpectedSocketCloseMessage(error.message)) throw error;
		throw new ConnectionLostBeforeResponseError(error, {
			bodyBytes: requestBodyBytes(init?.body),
			bodySent: undefined,
			elapsedMs: performance.now() - startedAt,
		});
	}
}

/**
 * Stamped on a fetch already built by {@link transportFetch}: the identity of
 * the model it was built FOR, plus the base fetch it wraps so it can be rebuilt
 * for a different model without double-layering.
 */
const TRANSPORT_FETCH = Symbol("omp.transportFetch");
const TRANSPORT_FETCH_BASE = Symbol("omp.transportFetch.base");

type TransportFetch = FetchImpl & {
	[TRANSPORT_FETCH]?: string;
	[TRANSPORT_FETCH_BASE]?: FetchImpl;
};

/**
 * What makes a built transport reusable. Everything the closure captures must
 * appear here: the provider (proxy lookup, cowork base fetch), the api (base
 * fetch selection), base URL (dispatch-origin cache), and the model's TLS opt-in.
 * A fetch built for one model is not valid for another: stale reuse dropped
 * `tls.rejectUnauthorized`, so a session that started on an ordinary model and
 * switched (`set_model`, role cycling, retry fallback) to a bare-IP gateway
 * kept failing `ERR_TLS_CERT_ALTNAME_INVALID` with the opt-in configured.
 */
function transportIdentity(model: Model<Api>): string {
	const extraBody = getConfiguredExtraBody(model);
	const noLogIdentity = Object.hasOwn(extraBody ?? {}, "no-log") ? String(extraBody?.["no-log"]) : "";
	return [
		model.provider,
		model.id,
		model.baseUrl,
		model.api,
		model.tls?.rejectUnauthorized === false ? "insecure-tls" : "",
		noLogIdentity,
	].join("\u0000");
}

/**
 * The one fetch every inference request goes through. Per call it applies, in
 * order: the inference User-Agent default, `NODE_EXTRA_CA_CERTS`, the model's
 * opt-in TLS relaxation (`models.yml` → `tls`), the proxy, and `PI_REQ_DEBUG`
 * request/response recording — then calls `fetchImpl` (or the model's default
 * fetch) exactly once. Providers never layer transport concerns themselves. A
 * connection the default fetch loses before the response is reported with the
 * request's elapsed time and body size.
 *
 * The TLS relaxation is applied after the CA bundle so `rejectUnauthorized`
 * lands beside `tls.ca` rather than replacing it: a private gateway can carry
 * a custom CA and still skip hostname/expiry verification.
 *
 * A request whose signal already aborted is refused with the signal's reason,
 * as `fetch` refuses it, before `beforeDispatch` and without calling
 * `fetchImpl`. `beforeDispatch` runs for every other HTTP attempt, including
 * retries, before dispatch bookkeeping; a thrown refusal prevents that attempt.
 *
 * `deltaTunnel` (the request's `deltaTunnel` option, with its session id) sends
 * the provider's inference POSTs through its WebSocket delta tunnel when it has
 * one ({@link deltaTunnelUrl}); without it no socket is ever opened.
 *
 * Idempotent PER MODEL: the built fetch is stamped with its model identity and
 * returned as-is when re-entered for the SAME model. `streamSimple` re-enters
 * `stream`, and `streamSimpleRequest` re-enters itself on auth retries, so
 * without that each entry point would add another layer (three PI_REQ_DEBUG
 * dumps for one request).
 *
 * Handed a transport built for a DIFFERENT model, it rebuilds from the original
 * base fetch rather than returning the stale one (which would apply the wrong
 * model's TLS/proxy/User-Agent) or wrapping it again (which would double-layer
 * those concerns).
 */
export function transportFetch(
	model: Model<Api>,
	fetchImpl: FetchImpl | undefined,
	beforeDispatch?: () => void,
	deltaTunnel?: { sessionId?: string },
): FetchImpl {
	const given = fetchImpl as TransportFetch | undefined;
	const identity = transportIdentity(model);
	const givenIdentity = given?.[TRANSPORT_FETCH];
	if (givenIdentity !== undefined) {
		if (givenIdentity === identity) return given as FetchImpl;
		// Built for another model: start again from what it wraps.
		fetchImpl = given?.[TRANSPORT_FETCH_BASE];
	}
	const unwrapped = fetchImpl as TransportFetch | undefined;
	const direct =
		unwrapped ??
		(model.provider === "anthropic" && model.api === "anthropic-messages" ? lazyCoworkFetch : globalThis.fetch);
	const http: FetchImpl = unwrapped ?? ((input, init) => fetchNamingLostConnection(direct, input, init));
	const proxyUrl = getProxyForProvider(model.provider);
	const configuredExtraBody = getConfiguredExtraBody(model);
	// Cowork uses node:https, which does not read the standard proxy variables.
	const proxyFallback = direct === lazyCoworkFetch ? "standard" : undefined;
	// The tunnel sits below the debug recorder: PI_REQ_DEBUG still sees whole requests and responses.
	const tunnelUrl = deltaTunnel ? deltaTunnelUrl(model) : undefined;
	const base =
		deltaTunnel && tunnelUrl
			? lazyTunnelFetch(http, {
					url: tunnelUrl,
					sessionId: deltaTunnel.sessionId,
					lane: model.transport === "pi-native" ? model.provider : undefined,
				})
			: http;

	const fetch: TransportFetch = async (input, init) => {
		// A wrapper above the transport (body compression) can still be preparing
		// when the caller aborts; a fetch that ignores the signal would send anyway.
		const signal = init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : undefined;
		signal?.throwIfAborted();
		await assertConfiguredNoLogRequest(input, init, configuredExtraBody);
		beforeDispatch?.();
		if ((init?.method ?? (input instanceof Request ? input.method : "GET")) === "POST") {
			recordDispatchOrigin(model, input);
		}
		init = withInferenceUserAgent(input, init);
		const extraCa = resolveExtraCa();
		if (extraCa) init = withExtraCaInit(init, extraCa);
		if (model.tls?.rejectUnauthorized === false) init = withInsecureTlsInit(init);
		if (proxyUrl || proxyFallback) init = withProxyInit(input, init, proxyUrl, proxyFallback);
		if (!isRequestDebugEnabled()) return base(input, init);
		const session = await createFetchRequestDebugSession(input, init);
		return session.wrapResponse(await base(input, init));
	};
	if (direct.preconnect) fetch.preconnect = direct.preconnect;
	fetch[TRANSPORT_FETCH] = identity;
	// Keep the unwrapped base so a later model can rebuild without layering.
	if (unwrapped !== undefined) fetch[TRANSPORT_FETCH_BASE] = unwrapped;
	return fetch;
}

const dispatchOrigins = new Map<string, string>();
const DISPATCH_ORIGIN_CACHE_MAX = 1024;

function dispatchKey(model: Model<Api>): string {
	return `${model.provider}\u0000${model.baseUrl}`;
}

function recordDispatchOrigin(model: Model<Api>, input: string | URL | Request): void {
	let origin: string;
	try {
		origin = new URL(input instanceof Request ? input.url : input).origin;
	} catch {
		return;
	}
	const key = dispatchKey(model);
	if (dispatchOrigins.get(key) === origin) return;
	if (dispatchOrigins.size >= DISPATCH_ORIGIN_CACHE_MAX) dispatchOrigins.clear();
	dispatchOrigins.set(key, origin);
}

/**
 * Origin of the last inference request {@link model} actually sent, after
 * every dispatch-time rewrite (credential endpoints, env overrides, regional
 * hosts); `undefined` before its first request.
 */
export function lastDispatchOrigin(model: Model<Api>): string | undefined {
	return dispatchOrigins.get(dispatchKey(model));
}

/** Test hook: forgets every recorded dispatch origin. */
export function resetDispatchOriginsForTesting(): void {
	dispatchOrigins.clear();
}

/** Options-bag form of {@link transportFetch}; returns `options` untouched when its fetch is already built. */
export function withTransportFetch<T extends { fetch?: FetchImpl; deltaTunnel?: boolean; sessionId?: string }>(
	model: Model<Api>,
	options: T,
): T {
	const fetch = transportFetch(
		model,
		options.fetch,
		undefined,
		options.deltaTunnel === true ? { sessionId: options.sessionId } : undefined,
	);
	return fetch === options.fetch ? options : { ...options, fetch };
}
