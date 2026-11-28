/**
 * Installs and runs `agynative`, the local relay that sends this provider's
 * requests to Google in the Antigravity CLI's wire protocol.
 *
 * The relay exists because the match has to hold below HTTP: Google sees the
 * TLS ClientHello of the client's Go runtime, which Bun's own TLS stack cannot
 * reproduce. Every upstream call of this provider (sign-in, token refresh,
 * model list, quota, generation) therefore goes through the relay.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { AGY_RELAY_ORIGIN } from "@oh-my-pi/pi-catalog/wire/antigravity-direct";
import { $env, formatBytes, getAntigravityCliDir, logger, withFileLock } from "@oh-my-pi/pi-utils";
import type { Subprocess } from "bun";
import type { FetchImpl } from "../../types";

/** Relay release this build talks to; assets are pinned by SHA-256 below. */
export const RELAY_VERSION = "0.1.0";
const RELEASE_BASE_URL = `https://github.com/Chrys4lisfag/sub2api/releases/download/agynative-v${RELAY_VERSION}`;

/** SHA-256 of each release asset, keyed by `<os>-<arch>`. */
const RELEASE_SHA256: Readonly<Record<string, string>> = {
	"darwin-amd64": "145fc04c404c418ebee780a6d35c13a22122ffbe06df88bca99849cd373ca40a",
	"darwin-arm64": "ad361bdb10e66dab6696f15b58fd75af905d721bcfa9c0fbca55e7985a094b52",
	"linux-amd64": "0f52ce3168faa5da30f22ea3540c9f3abc562009a0a0eb6b71d5a938bccb0f3a",
	"linux-arm64": "4075ca4fe429b164c2a80d7351853fc4585f033384cdd20cf1bc31f83d4d5284",
	"windows-amd64": "043443000f357b910cb5b30ba6ef8d7ecf30a6d8575eeb17eb751027003f31d9",
	"windows-arm64": "2b8c673ea5d7eebce10ce57e387a4b909c3a4854520ed8dcd7f7c0c805f88e92",
};

const START_TIMEOUT_MS = 15_000;
/** Only silence aborts the download; a total deadline would exclude slow links. */
const DOWNLOAD_STALL_MS = 60_000;

/** Where the running relay listens and the secret it requires. */
export interface RelayEndpoint {
	url: string;
	secret: string;
}

/** The Google account a relayed request acts for. */
export interface RelayAccount {
	token: string;
	projectId?: string;
}

function relayRoot(): string {
	return path.join(getAntigravityCliDir(), "native");
}

/** `<os>-<arch>` of the relay build for this host. */
export function relayPlatformKey(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
	const os = platform === "win32" ? "windows" : platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : "";
	const cpu = arch === "x64" ? "amd64" : arch === "arm64" ? "arm64" : "";
	if (!os || !cpu) throw new Error(`The Antigravity relay has no build for ${platform}/${arch}`);
	return `${os}-${cpu}`;
}

let installing: Promise<string> | null = null;

/** Path of the relay binary: `PI_AGYNATIVE_PATH`, or the pinned release, downloaded once. */
export function resolveRelayBinary(fetchImpl: FetchImpl = fetch): Promise<string> {
	const override = $env.PI_AGYNATIVE_PATH;
	if (override) return Promise.resolve(override);
	installing ??= install(fetchImpl).finally(() => {
		installing = null;
	});
	return installing;
}

async function install(fetchImpl: FetchImpl): Promise<string> {
	const key = relayPlatformKey();
	const suffix = key.startsWith("windows") ? ".exe" : "";
	const directory = path.join(relayRoot(), RELAY_VERSION);
	const binary = path.join(directory, `agynative${suffix}`);
	if (await Bun.file(binary).exists()) return binary;
	await fs.mkdir(directory, { recursive: true });
	return withFileLock(
		path.join(directory, "install"),
		async () => {
			if (await Bun.file(binary).exists()) return binary;
			const payload = await download(
				`${RELEASE_BASE_URL}/agynative-${key}${suffix}`,
				RELEASE_SHA256[key],
				fetchImpl,
			);
			const staging = `${binary}.${crypto.randomUUID()}.tmp`;
			try {
				await Bun.write(staging, payload);
				await fs.chmod(staging, 0o755);
				await fs.rename(staging, binary);
			} finally {
				await fs.rm(staging, { force: true });
			}
			return binary;
		},
		{ retries: 1800, retryDelayMs: 100 },
	);
}

async function download(url: string, sha256: string | undefined, fetchImpl: FetchImpl): Promise<Uint8Array> {
	if (!sha256) throw new Error("The Antigravity relay has no pinned checksum for this platform");
	const stall = new AbortController();
	let timer = setTimeout(() => stall.abort(), DOWNLOAD_STALL_MS);
	try {
		const response = await fetchImpl(url, { signal: stall.signal });
		if (!response.ok) throw new Error(`Antigravity relay download failed: HTTP ${response.status}`);
		if (!response.body) throw new Error("Antigravity relay download returned no body");
		const chunks: Uint8Array[] = [];
		let received = 0;
		for await (const chunk of response.body) {
			clearTimeout(timer);
			timer = setTimeout(() => stall.abort(), DOWNLOAD_STALL_MS);
			chunks.push(chunk);
			received += chunk.byteLength;
		}
		const payload = Buffer.concat(chunks, received);
		const digest = new Bun.CryptoHasher("sha256").update(payload).digest("hex");
		if (digest !== sha256) {
			throw new Error(`Antigravity relay download (${formatBytes(received)}) does not match its pinned checksum`);
		}
		return payload;
	} finally {
		clearTimeout(timer);
	}
}

let running: Promise<RelayEndpoint> | null = null;

/**
 * Starts the relay once per process and returns where it listens. The relay
 * exits when this process does (it watches its stdin), and a relay that died
 * is started again on the next call.
 */
export function ensureRelay(fetchImpl: FetchImpl = fetch): Promise<RelayEndpoint> {
	running ??= start(fetchImpl).catch(error => {
		running = null;
		throw error;
	});
	return running;
}

/**
 * Bun's fetch sends even loopback requests to `HTTP_PROXY`, which would hand
 * the account's token to that proxy in clear text, and offers no per-request
 * opt-out. `NO_PROXY` is read on every request, so the relay's address is
 * added to it. Child processes inherit the exemption, which only ever keeps
 * loopback traffic local.
 */
function exemptLoopbackFromProxy(): void {
	for (const name of ["NO_PROXY", "no_proxy"]) {
		const current = Bun.env[name];
		const hosts = current ? current.split(",").map(host => host.trim()) : [];
		if (hosts.includes("127.0.0.1") || hosts.includes("*")) continue;
		Bun.env[name] = [...hosts.filter(Boolean), "127.0.0.1"].join(",");
	}
}

async function start(fetchImpl: FetchImpl): Promise<RelayEndpoint> {
	const binary = await resolveRelayBinary(fetchImpl);
	exemptLoopbackFromProxy();
	const secret = crypto.randomUUID().replaceAll("-", "");
	const cache = path.join(relayRoot(), "cache");
	await fs.mkdir(cache, { recursive: true });
	const child: Subprocess<"pipe", "pipe", "ignore"> = Bun.spawn([binary, "serve", "--cache-dir", cache], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "ignore",
		env: { ...Bun.env, AGYNATIVE_SECRET: secret },
	});
	void child.exited.then(code => {
		running = null;
		logger.debug("Antigravity relay exited", { code });
	});
	const listen = await readReadyLine(child);
	// Only now may the relay stop holding this process open: unref'ing before
	// the ready line is read leaves the stdout pipe unpolled.
	child.unref();
	return { url: `http://${listen}`, secret };
}

/** Reads the one JSON line the relay prints once it is listening. */
async function readReadyLine(child: Subprocess<"pipe", "pipe", "ignore">): Promise<string> {
	const reader = child.stdout.getReader();
	const decoder = new TextDecoder();
	const deadline = AbortSignal.timeout(START_TIMEOUT_MS);
	const { promise: expired, reject } = Promise.withResolvers<never>();
	const onTimeout = () => reject(new Error("The Antigravity relay did not start in time"));
	deadline.addEventListener("abort", onTimeout, { once: true });
	let text = "";
	try {
		while (!text.includes("\n")) {
			const { done, value } = await Promise.race([reader.read(), expired]);
			if (done) throw new Error("The Antigravity relay exited before it was ready");
			text += decoder.decode(value, { stream: true });
		}
		const ready: unknown = JSON.parse(text.slice(0, text.indexOf("\n")));
		if (typeof ready === "object" && ready !== null && "listen" in ready && typeof ready.listen === "string") {
			return ready.listen;
		}
		throw new Error("The Antigravity relay printed an unexpected ready line");
	} catch (error) {
		child.kill();
		throw error;
	} finally {
		deadline.removeEventListener("abort", onTimeout);
		reader.releaseLock();
	}
}

/** Headers that authenticate a request to the relay and name the account it acts for. */
export function relayHeaders(endpoint: RelayEndpoint, account?: RelayAccount): Record<string, string> {
	const headers: Record<string, string> = { "X-Agy-Secret": endpoint.secret };
	if (account) {
		headers.Authorization = `Bearer ${account.token}`;
		if (account.projectId) headers["X-Agy-Project"] = account.projectId;
	}
	return headers;
}

/**
 * Sends one request to the relay. `pathname` is a relay path such as
 * `/agy/models`. The loopback hop always uses the process's own fetch;
 * `fetchImpl` is only used to download the relay.
 */
export async function relayRequest(
	pathname: string,
	init: { account?: RelayAccount; method?: string; body?: unknown; signal?: AbortSignal },
	fetchImpl?: FetchImpl,
): Promise<Response> {
	const endpoint = await ensureRelay(fetchImpl);
	const headers = relayHeaders(endpoint, init.account);
	if (init.body !== undefined) headers["Content-Type"] = "application/json";
	return fetch(`${endpoint.url}${pathname}`, {
		method: init.method ?? "POST",
		headers,
		body: init.body === undefined ? undefined : JSON.stringify(init.body),
		signal: init.signal,
	});
}

/**
 * A fetch that serves `AGY_RELAY_ORIGIN` URLs from the relay on behalf of
 * `account`, for callers (model discovery, usage) that only take a fetch.
 */
export function relayFetch(account: RelayAccount, fetchImpl?: FetchImpl): FetchImpl {
	const send = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.origin !== AGY_RELAY_ORIGIN) throw new Error(`Not an Antigravity relay URL: ${url.origin}`);
		const endpoint = await ensureRelay(fetchImpl);
		const headers = new Headers(init?.headers);
		for (const [name, value] of Object.entries(relayHeaders(endpoint, account))) headers.set(name, value);
		return fetch(`${endpoint.url}${url.pathname}${url.search}`, { ...init, headers });
	};
	return Object.assign(send, { preconnect: fetch.preconnect });
}

/** The account inside a structured `antigravity-direct` API key, if it holds one. */
export function parseRelayAccount(apiKey: string | undefined): RelayAccount | undefined {
	if (!apiKey) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(apiKey);
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null) return undefined;
	const { token, projectId } = parsed as { token?: unknown; projectId?: unknown };
	if (typeof token !== "string" || !token) return undefined;
	return { token, ...(typeof projectId === "string" && projectId ? { projectId } : {}) };
}
