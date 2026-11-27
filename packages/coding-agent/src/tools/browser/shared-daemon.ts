/**
 * Shared automation Chromium supervised by the omp daemon.
 *
 * Instead of every omp process launching (and sometimes orphaning) a private
 * Chromium, the headless browser kind attaches to one daemon-supervised Chrome
 * per project directory — sessions and subagents each open their own tabs in
 * it. Every attached omp process holds a lease on the unit; the daemon stops
 * Chrome shortly after the last lease is released (or its connection closes),
 * so Chrome never outlives omp, while a daemon crash or upgrade keeps it.
 * `open` is find-or-start in the daemon, so concurrent
 * acquisitions across processes converge on a single launch.
 *
 * The machine-global browser (`globalState`) is a global-scope unit kept until
 * explicitly stopped, on an OMP-owned disk profile that restores its previous
 * session — never a personal Chrome profile. Headed and headless units have
 * separate profiles so two Chromium processes cannot contend for one profile lock.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { UnitPolicy, UnitScope, UnitSnapshot } from "../../daemon/daemon-types";
import { ToolError } from "../tool-errors";
import {
	acquireFileLock,
	type FileLockHandle,
	getDaemonDir,
	getDaemonRuntimeDir,
	logger,
	sanitizeText,
	withTimeout,
} from "@oh-my-pi/pi-utils";
import { BROWSER_COOKIE_FLUSH_WORKER_ARG } from "../../cli/worker-selectors";
import { daemonClient } from "../../daemon/client";
import { canonicalProjectDir } from "../../daemon/paths";
import { type DaemonClient, GLOBAL_SCOPE, type OpenRequest, projectScope } from "../../daemon/protocol";
import { resolveWorkerSpawnCmd, workerEnvFromParent } from "../../subprocess/worker-client";
import { throwIfAborted } from "../tool-errors";
import { probeCdpStatus } from "./attach";
import { COOKIE_FLUSH_READY } from "./cookie-flush";
import {
	discardOwnedProfileSessions,
	resolveSharedBrowserLaunchSpec,
	type SharedBrowserLaunchSpec,
	seedOwnedProfilePreferences,
} from "./launch";
import type { SharedTargetScope } from "./orphan-registry";
import { describeUnit, isLiveUnit, type UnitIdentity, UnitLease } from "./unit-lease";

/** Chrome prints this on stderr once the CDP listener is up; the daemon's ready check captures the line. */
const READY_LOG_PATTERN = String.raw`DevTools listening on ws://\S+`;
const READY_TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 1_500;
/** Lines of Chrome's output a failed start reports. */
const OUTPUT_TAIL_LINES = 6;
/**
 * Chrome dies shortly after the last omp client in the project lets go
 * (`hold: "leases"`). It runs in its own session with output to its unit log
 * (`survive: "detached"`), so a daemon crash or upgrade leaves it running: the
 * next daemon re-adopts it and stops it once no returning client retakes a
 * lease within the reconnect grace.
 */
const SHARED_BROWSER_POLICY: Partial<UnitPolicy> = {
	hold: "leases",
	idleMs: 3_000,
	onIdle: "stop",
	restart: "no",
	survive: "detached",
};
/**
 * The machine-global browser and its cookie-flush companion stay up without
 * any attached client until explicitly stopped (`hold: "persist"`), and cross
 * daemon crashes or upgrades like the project browser.
 */
const GLOBAL_BROWSER_POLICY: Partial<UnitPolicy> = {
	hold: "persist",
	restart: "no",
	survive: "detached",
};
/** Directory name of the machine-global browser state. */
const GLOBAL_BROWSER_SCOPE = "browser-state";
/**
 * Longest one client holds the profile claim through a cold start: the
 * daemon's ready wait plus the endpoint probe and IPC slack. A waiter that
 * gives up after this may still adopt a running browser, but never starts one.
 */
const PROFILE_CLAIM_WAIT_MS = READY_TIMEOUT_MS + 15_000;
const PROFILE_CLAIM_RETRY_MS = 100;
/** Grace given to Chrome to exit before the daemon kills it; matches `omp ps stop`. */
const STOP_TIMEOUT_MS = 5_000;
/**
 * Hard bound on one post-cleanup reachability check, covering both probes and
 * the daemon stop request. Also the guarantee behind the single-flight entry:
 * whatever stalls underneath, the check settles and the entry clears.
 */
const HEALTH_CHECK_BUDGET_MS = 15_000;
/**
 * Hard cap on one probe attempt: the probe's own HTTP budget plus the connect
 * window that runs before that budget starts. `rawHttpGet` awaits `Bun.connect`
 * before its timer can settle the call, so without this cap a stalled TCP
 * connect outlives the whole health budget.
 */
const PROBE_ATTEMPT_CAP_MS = PROBE_TIMEOUT_MS + 1_500;
/** Marker for a probe the cap abandoned, as opposed to a probe that failed on its own terms. */
const PROBE_STALLED = "Shared browser probe did not settle";

/** Daemon-supervised browser endpoint one omp process attached to. */
export interface SharedBrowserEndpoint {
	wsEndpoint: string;
	/** The daemon-launched Chrome's process, which owns its windows on screen. */
	pid?: number;
	/** Unit key (`omp.browser.headless`/`omp.browser.headed`). */
	daemonName: string;
	/** Canonical project directory of the unit's scope, or the global browser state directory. */
	projectDir: string;
	/** Directory holding the profile and the durable target registry. */
	runtimeDir: string;
	/** Keeps Chrome alive while this process uses it; release on dispose. */
	lease: UnitLease;
}

/** Stable unit key of the shared automation browser. */
export function sharedBrowserDaemonName(headless: boolean): string {
	return headless ? "omp.browser.headless" : "omp.browser.headed";
}

/** True for the project-shared and machine-global browser units. */
export function isSharedBrowserUnit(unit: UnitSnapshot): boolean {
	return (
		unit.kind === "proc" &&
		(unit.scope.kind === "project" || unit.scope.kind === "global") &&
		(unit.key === sharedBrowserDaemonName(true) || unit.key === sharedBrowserDaemonName(false))
	);
}

/**
 * Stable profile under the unit's runtime dir: reused across launches, and
 * never contended by pre-daemon Chromiums that used throwaway temp profiles.
 */
function sharedBrowserProfileDir(runtimeDir: string, name: string): string {
	return path.join(runtimeDir, `${name}.profile`);
}

/**
 * Machine-global browser state, shared by every project and profile. Kept at
 * the path of the global broker scope the omp daemon replaced
 * (`run/daemons/global/browser-state`), so existing logins survive.
 */
function globalBrowserStateDir(): string {
	return path.join(path.dirname(getDaemonDir()), "daemons", "global", GLOBAL_BROWSER_SCOPE);
}

/** Daemon scope of a shared browser's unit; the global browser's target scope names its state dir twice. */
function unitScopeOf(scope: SharedTargetScope): UnitScope {
	return scope.runtimeDir !== undefined && scope.runtimeDir === scope.projectDir
		? GLOBAL_SCOPE
		: projectScope(scope.projectDir);
}

function wsEndpointOf(unit: UnitSnapshot | undefined): string | undefined {
	return unit?.readyMatch?.match(/ws:\/\/\S+/)?.[0];
}

/** CDP liveness probe: the ws endpoint host must answer /json/version. */
async function probeEndpoint(wsEndpoint: string): Promise<boolean> {
	let host: string;
	try {
		host = new URL(wsEndpoint).host;
	} catch {
		return false;
	}
	const status = await probeCdpStatus(`http://${host}/json/version`, { timeoutMs: PROBE_TIMEOUT_MS });
	return status !== null && status >= 200 && status < 300;
}

/**
 * Ensure the project-shared (or, with `globalState`, the machine-global)
 * automation Chromium is running and reachable, launching it under the daemon
 * when needed, and take a lease on it.
 *
 * Chromium reads Preferences only at startup and rewrites them from memory,
 * so only the client that launches it may prepare the profile, and only
 * before the launch. The profile claim makes adopt-or-start one decision per
 * profile: a racing client describes after the winner's start settled and
 * adopts it. A live but unreachable Chrome (wedged, or readiness never
 * matched) is replaced once, on a freshly prepared profile. The global
 * browser keeps its previous session across launches, and a native
 * cookie-flush companion unit runs beside it so logins persist while no agent
 * is attached.
 *
 * Throws a ToolError naming why the shared path is unavailable (no resolvable
 * Chromium, a daemon failure, Chrome exiting or never becoming reachable, the
 * profile held by another process), with the tail of Chrome's output; a
 * CLI-host process never falls back to a process-local launch, and callers
 * never substitute a temporary profile.
 *
 * Per-open process flags are intentionally absent: a running shared Chromium
 * cannot be relaunched for one tab, so invalid-certificate handling stays
 * page-scoped through CDP.
 */
export async function ensureSharedBrowser(opts: {
	projectDir: string;
	headless: boolean;
	globalState?: boolean;
	viewport?: { width: number; height: number };
	signal?: AbortSignal;
}): Promise<SharedBrowserEndpoint> {
	const globalState = opts.globalState === true;
	const projectDir = globalState ? globalBrowserStateDir() : await canonicalProjectDir(opts.projectDir);
	const runtimeDir = globalState ? projectDir : getDaemonRuntimeDir(projectDir);
	const name = sharedBrowserDaemonName(opts.headless);
	const userDataDir = sharedBrowserProfileDir(runtimeDir, name);
	const launch = await resolveSharedBrowserLaunchSpec({
		headless: opts.headless,
		userDataDir,
		restoreSession: globalState,
		viewport: opts.viewport,
	});
	if (!launch) throw new ToolError("Shared browser daemon unavailable: no Chromium executable could be resolved");
	await fs.mkdir(userDataDir, { recursive: true, mode: 0o700 });
	const client = await daemonClient();
	throwIfAborted(opts.signal);
	const identity: UnitIdentity = {
		kind: "proc",
		scope: globalState ? GLOBAL_SCOPE : projectScope(projectDir),
		key: name,
	};
	const request = sharedBrowserRequest(identity, opts.headless, launch, projectDir);
	const location = { projectDir, runtimeDir };
	const settle = async (endpoint: SharedBrowserEndpoint): Promise<SharedBrowserEndpoint> =>
		globalState ? await settleGlobalBrowser(client, endpoint, opts.signal) : endpoint;
	const claim = await claimProfile(userDataDir, opts.signal);
	try {
		const existing = await describeUnit(client, identity, opts.signal);
		let reason: string | undefined;
		if (isLiveUnit(existing)) {
			const adopted = await openShared(client, request, location, launch.executablePath, false, opts.signal);
			if (typeof adopted !== "string") return await settle(adopted);
			reason = `the running Chrome (pid ${existing?.pids[0] ?? "?"}) was unusable (${adopted}), so it was stopped`;
		}
		// Without the claim the profile cannot be prepared, and an unprepared
		// start restores the stale session; the claim holder starts Chrome instead.
		if (!claim) {
			throw new ToolError(
				`Shared browser daemon unavailable: ${reason ? `${reason}, and ` : ""}another omp process held the shared browser profile while starting Chrome. \`omp ps\` lists the ${name} unit.`,
			);
		}
		await seedOwnedProfilePreferences(userDataDir, globalState);
		if (!globalState) await discardOwnedProfileSessions(userDataDir);
		const started = await openShared(
			client,
			request,
			location,
			launch.executablePath,
			reason !== undefined,
			opts.signal,
		);
		if (typeof started !== "string") return await settle(started);
		throw new ToolError(
			`Shared browser daemon unavailable: ${reason ? `${reason}; its replacement failed: ` : ""}${started}. \`omp ps\` lists the ${name} unit.`,
		);
	} finally {
		claim?.release();
	}
}

/** Open request of a shared browser unit; global units persist until stopped, project units live on leases. */
function sharedBrowserRequest(
	identity: UnitIdentity,
	headless: boolean,
	launch: SharedBrowserLaunchSpec,
	cwd: string,
): OpenRequest {
	const globalState = identity.scope.kind === "global";
	return {
		...identity,
		label: `${globalState ? "Global" : "Shared"} ${headless ? "headless " : ""}Chromium`,
		proc: {
			application: launch.executablePath,
			args: launch.args,
			env: workerEnvFromParent(),
			cwd,
			pty: false,
			// Headed Chrome's windows must be visible on Windows.
			windowsHide: headless,
			ready: { log: READY_LOG_PATTERN, timeoutMs: READY_TIMEOUT_MS },
		},
		policy: globalState ? GLOBAL_BROWSER_POLICY : SHARED_BROWSER_POLICY,
	};
}

/**
 * Open (adopt or start) the shared browser unit and probe its endpoint.
 * Resolves the endpoint with a held lease, or why it got none, after stopping
 * the unusable unit.
 */
async function openShared(
	client: DaemonClient,
	request: OpenRequest,
	location: { projectDir: string; runtimeDir: string },
	executablePath: string,
	replace: boolean,
	signal?: AbortSignal,
): Promise<SharedBrowserEndpoint | string> {
	let lease: UnitLease;
	try {
		lease = new UnitLease(client, request, await client.open({ ...request, replace }, signal));
	} catch (error) {
		throwIfAborted(signal);
		const message = error instanceof Error ? error.message : String(error);
		logger.debug("Shared browser open failed", { name: request.key, error: message });
		return `the daemon refused to start Chrome (${executablePath}): ${message}`;
	}
	const unit = lease.unit;
	const wsEndpoint = wsEndpointOf(unit);
	if (wsEndpoint && (await probeEndpoint(wsEndpoint))) {
		return { wsEndpoint, pid: unit.pids[0], daemonName: request.key, ...location, lease };
	}
	await lease.release();
	const failure = !isLiveUnit(unit)
		? `Chrome (${executablePath}) exited${unit.exitCode === undefined ? "" : ` with code ${unit.exitCode}`}${unit.exitReason ? ` (${unit.exitReason})` : ""} before it was ready`
		: !wsEndpoint
			? `Chrome (${executablePath}) printed no DevTools endpoint within ${READY_TIMEOUT_MS / 1000}s`
			: `Chrome (${executablePath}) did not answer on its DevTools endpoint`;
	const tail = await outputTail(client, unit.id, signal);
	await stopUnit(client, unit, signal);
	return tail ? `${failure}; its last output: ${tail}` : failure;
}

/** Claim the shared profile; null when another client held it past the wait. */
async function claimProfile(userDataDir: string, signal?: AbortSignal): Promise<FileLockHandle | null> {
	try {
		return await acquireFileLock(userDataDir, {
			retries: Math.ceil(PROFILE_CLAIM_WAIT_MS / PROFILE_CLAIM_RETRY_MS),
			retryDelayMs: PROFILE_CLAIM_RETRY_MS,
			signal,
		});
	} catch (error) {
		throwIfAborted(signal);
		logger.warn("Shared browser profile stayed claimed", {
			userDataDir,
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
}

/** Stop exactly this generation of the unit; the resulting snapshot, or undefined when the daemon refused. */
async function stopUnit(
	client: DaemonClient,
	unit: UnitSnapshot,
	signal?: AbortSignal,
): Promise<UnitSnapshot | undefined> {
	try {
		return (
			await client.request(
				{ op: "stop", unit: unit.id, timeoutMs: STOP_TIMEOUT_MS, generation: unit.generation },
				signal,
			)
		).unit;
	} catch (error) {
		throwIfAborted(signal);
		logger.debug("Shared browser stop failed", {
			name: unit.key,
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
}

/**
 * Restart a shared browser for `omp ps`. This holds the profile claim
 * throughout, so no other client starts Chrome in between, stops the unit,
 * prepares the profile as for a cold start once the stop is confirmed, and
 * only then relaunches it. A project browser discards its session-restore
 * state and relaunches the retained spec, so Chromium does not reopen every
 * page the stopped process had open. The global browser resolves a fresh
 * session-restoring spec before anything is stopped (no Chromium, no stop),
 * keeps its sessions, and points its cookie-flush companion at the new endpoint.
 */
export async function restartSharedBrowser(unit: UnitSnapshot, signal?: AbortSignal): Promise<UnitSnapshot> {
	if (unit.scope.kind === "session") throw new Error(`${unit.key} is not a shared browser`);
	const globalState = unit.scope.kind === "global";
	const runtimeDir = unit.scope.kind === "project" ? getDaemonRuntimeDir(unit.scope.dir) : globalBrowserStateDir();
	const userDataDir = sharedBrowserProfileDir(runtimeDir, unit.key);
	const client = await daemonClient();
	const claim = await claimProfile(userDataDir, signal);
	if (!claim) throw new Error(`${unit.key} is being started by another omp process; try again shortly`);
	try {
		const headless = unit.key === sharedBrowserDaemonName(true);
		const launch = globalState
			? await resolveSharedBrowserLaunchSpec({ headless, userDataDir, restoreSession: true })
			: undefined;
		if (globalState && !launch) throw new Error(`Could not resolve Chromium to restart ${unit.key}`);
		const stopped = (await client.request({ op: "stop", unit: unit.id, timeoutMs: STOP_TIMEOUT_MS }, signal)).unit;
		if (isLiveUnit(stopped)) {
			throw new Error(`${unit.key} is still ${stopped.state} after the stop; it was not restarted`);
		}
		await seedOwnedProfilePreferences(userDataDir, globalState);
		if (!launch) {
			await discardOwnedProfileSessions(userDataDir);
			return (await client.request({ op: "restart", unit: unit.id }, signal)).unit;
		}
		const identity: UnitIdentity = { kind: "proc", scope: GLOBAL_SCOPE, key: unit.key };
		const request = sharedBrowserRequest(identity, headless, launch, runtimeDir);
		const restarted = (await client.open({ ...request, replace: true, lease: false }, signal)).unit;
		const endpoint = wsEndpointOf(restarted);
		if (!endpoint) throw new Error(`${unit.key} did not become ready after restart`);
		await ensureCookieFlushDaemon(client, unit.key, endpoint, signal);
		return restarted;
	} finally {
		claim.release();
	}
}

/** The last lines Chrome printed under the daemon, one line; empty when the daemon has none to give. */
async function outputTail(client: DaemonClient, unitId: string, signal?: AbortSignal): Promise<string> {
	try {
		const result = await client.request(
			{ op: "logs", unit: unitId, lines: OUTPUT_TAIL_LINES, head: false, follow: false, timeoutMs: 1_000 },
			signal,
		);
		return sanitizeText(result.text)
			.split("\n")
			.map(line => line.trim())
			.filter(line => line.length > 0)
			.join(" | ");
	} catch {
		throwIfAborted(signal);
		return "";
	}
}

/** The unit once its readiness settled or the wait gave up; undefined when the daemon did not answer. */
async function waitUnitReady(
	client: DaemonClient,
	unit: UnitSnapshot,
	signal?: AbortSignal,
): Promise<UnitSnapshot | undefined> {
	try {
		return (
			await client.request({ op: "wait", unit: unit.id, for: "ready", timeoutMs: READY_TIMEOUT_MS }, signal)
		).unit;
	} catch (error) {
		throwIfAborted(signal);
		logger.debug("Shared browser readiness wait failed", {
			name: unit.key,
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
}

/**
 * Make an attached global browser persistent and start its cookie-flush
 * companion. Releases the lease when either fails, so a half-prepared global
 * browser is never handed out.
 */
async function settleGlobalBrowser(
	client: DaemonClient,
	endpoint: SharedBrowserEndpoint,
	signal?: AbortSignal,
): Promise<SharedBrowserEndpoint> {
	try {
		if (endpoint.lease.unit.policy.hold === "leases") await persistGlobalBrowser(client, endpoint.lease.unit, signal);
		await ensureCookieFlushDaemon(client, endpoint.daemonName, endpoint.wsEndpoint, signal);
		return endpoint;
	} catch (error) {
		await endpoint.lease.release();
		throw error;
	}
}

/** Keep an adopted lease-held global browser running until explicitly stopped. */
async function persistGlobalBrowser(client: DaemonClient, unit: UnitSnapshot, signal?: AbortSignal): Promise<void> {
	const result = await client.request({ op: "mode", unit: unit.id, mode: "persist" }, signal);
	if (result.unit.policy.hold === "leases") {
		throw new Error(`Could not preserve the global browser unit ${unit.key}`);
	}
}

/** Keep native encrypted cookie commits running even without any agent clients. */
async function ensureCookieFlushDaemon(
	client: DaemonClient,
	browserName: string,
	wsEndpoint: string,
	signal?: AbortSignal,
): Promise<void> {
	const identity: UnitIdentity = { kind: "proc", scope: GLOBAL_SCOPE, key: `${browserName}.cookies` };
	const readyLine = `${COOKIE_FLUSH_READY} ${wsEndpoint}`;
	const existing = await describeUnit(client, identity, signal);
	if (existing && isLiveUnit(existing)) {
		const settled = existing.readyAt === undefined ? await waitUnitReady(client, existing, signal) : existing;
		if (settled?.readyMatch === readyLine) return;
	}
	const spawn = resolveWorkerSpawnCmd(BROWSER_COOKIE_FLUSH_WORKER_ARG);
	const opened = await client.open(
		{
			...identity,
			label: "Global browser cookie flush",
			proc: {
				application: spawn.cmd[0]!,
				args: spawn.cmd.slice(1),
				env: workerEnvFromParent({ OMP_BROWSER_COOKIE_FLUSH_ENDPOINT: wsEndpoint }),
				cwd: spawn.cwd ?? globalBrowserStateDir(),
				pty: false,
				ready: { log: `${COOKIE_FLUSH_READY} ws://\\S+`, timeoutMs: READY_TIMEOUT_MS },
			},
			policy: GLOBAL_BROWSER_POLICY,
			replace: true,
			lease: false,
		},
		signal,
	);
	if (opened.unit.readyMatch !== readyLine) {
		throw new Error(`Native cookie persistence companion for ${browserName} did not become ready`);
	}
}

/** Seams for {@link stopSharedBrowserIfUnreachable}; the defaults hit the real daemon and CDP probe. */
export interface SharedBrowserHealthDeps {
	client?: DaemonClient;
	probe?: (wsEndpoint: string) => Promise<boolean>;
	signal?: AbortSignal;
	/** Override the per-attempt probe cap ({@link PROBE_ATTEMPT_CAP_MS}); slower values are only for tests. */
	probeCapMs?: number;
}

/** In-flight checks per shared browser unit, so the tabs of one failed sweep share one stop round. */
const reachabilityChecks = new Map<string, Promise<boolean>>();

/**
 * Stop the project-shared browser when its CDP endpoint has stopped answering.
 *
 * `ensureSharedBrowser` makes this decision only while attaching, so a Chromium
 * that wedges *after* a session attached kept its whole process tree — and
 * every target whose close timed out — alive until the last omp client in the
 * project exited (a 9.1 GB, 44-process browser survived 19 h in the
 * 2026-09-27 incident). Cleanup failures re-run the same decision off the
 * acquire path: stop the unit, so the next attach launches a fresh Chromium
 * and the leaked targets die with the old one.
 *
 * The liveness probe gates the stop — twice in a row, because one slow answer
 * on a loaded machine is not a wedge and stopping the shared browser costs
 * every session in the project its tabs — and the stop names the generation
 * that failed them, so a browser another session replaced meanwhile is never
 * stopped under its name. A unit that has not become ready is left to the
 * acquire path, which owns that race. Concurrent failed closes share one check.
 * Best-effort: never throws, and returns true only when the daemon confirmed the stop.
 */
export function stopSharedBrowserIfUnreachable(
	scope: SharedTargetScope,
	deps: SharedBrowserHealthDeps = {},
): Promise<boolean> {
	const key = `${scope.projectDir}\u0000${scope.daemonName}`;
	const inFlight = reachabilityChecks.get(key);
	if (inFlight) return inFlight;
	// The body bounds every phase it can see. This outer race is what guarantees
	// the check — and therefore its single-flight entry — settles on schedule
	// even when an await underneath cannot be bounded from here (a daemon socket
	// connect, a TCP connect that never opens).
	const run = withTimeout(
		checkSharedBrowserReachable(scope, deps),
		HEALTH_CHECK_BUDGET_MS,
		"Shared browser reachability check exceeded its budget",
	).catch(() => false);
	reachabilityChecks.set(key, run);
	void run.finally(() => {
		if (reachabilityChecks.get(key) === run) reachabilityChecks.delete(key);
	});
	return run;
}

/** One reachability round. Resolves false for every non-destructive outcome; never rejects. */
async function checkSharedBrowserReachable(scope: SharedTargetScope, deps: SharedBrowserHealthDeps): Promise<boolean> {
	const signal = deps.signal ?? AbortSignal.timeout(HEALTH_CHECK_BUDGET_MS);
	const deadlineAt = Date.now() + HEALTH_CHECK_BUDGET_MS;
	try {
		const client = deps.client ?? (await daemonClient());
		const identity: UnitIdentity = { kind: "proc", scope: unitScopeOf(scope), key: scope.daemonName };
		const existing = await describeUnit(client, identity, signal);
		if (!existing || !isLiveUnit(existing)) return false;
		const wsEndpoint = wsEndpointOf(existing);
		// No endpoint stamped yet: still starting (or never became ready). The
		// acquire path owns that state; stopping here would race a cross-process
		// start that is about to succeed.
		if (!wsEndpoint) return false;
		const probe = deps.probe ?? probeEndpoint;
		/**
		 * `silent` when the endpoint did not answer 2xx in time — a refused or
		 * stalled connect, a non-2xx status, an answer slower than the probe's
		 * own 1.5 s budget, or an attempt the cap abandoned — `answered` only on
		 * a 2xx, and `unknown` when the health budget was already spent.
		 * `rawHttpGet` awaits `Bun.connect` before its own timer can settle the
		 * call, so the cap — not the probe's HTTP budget — is what a stalled
		 * connect runs into.
		 */
		async function probeAttempt(endpoint: string): Promise<"answered" | "silent" | "unknown"> {
			const capMs = Math.min(deps.probeCapMs ?? PROBE_ATTEMPT_CAP_MS, deadlineAt - Date.now());
			if (capMs <= 0) return "unknown";
			try {
				return (await withTimeout(probe(endpoint), capMs, PROBE_STALLED)) ? "answered" : "silent";
			} catch (error) {
				// Only the cap means "no answer". A probe that failed on its own
				// terms (a malformed endpoint, a broken dependency) is not
				// evidence against the browser and belongs to the caller's catch.
				if (error instanceof Error && error.message === PROBE_STALLED) return "silent";
				throw error;
			}
		}
		// Two silent attempts or nothing. `silent` is the only outcome that
		// counts against the browser, and it covers every way of not answering
		// 2xx in time (refused, non-2xx, slow past the 1.5 s budget, or an
		// attempt the cap abandoned): at that point the endpoint is not
		// servicing requests, so the sessions sharing the browser cannot drive it
		// either. Only `unknown` — no budget left to try — proves nothing, and
		// leaves the browser alone.
		if ((await probeAttempt(wsEndpoint)) !== "silent") return false;
		if ((await probeAttempt(wsEndpoint)) !== "silent") return false;
		// Two silent probes can have raced another session's replacement of the
		// same unit. The stop targets only the generation that failed them.
		const stopped = await stopUnit(client, existing, signal);
		// `stopUnit` absorbs a rejected or unanswered stop, so only a terminal
		// snapshot proves the daemon actually ended. Reporting a stop that never
		// happened would let the caller forget targets that are still open —
		// exactly the leak this check exists to prevent.
		if (stopped?.state !== "exited" && stopped?.state !== "failed") {
			logger.debug("Shared browser stop was not confirmed", { daemon: scope.daemonName, state: stopped?.state });
			return false;
		}
		logger.warn("Stopped the project-shared browser after a cleanup failure", {
			daemon: scope.daemonName,
			projectDir: scope.projectDir,
			reason: "its CDP endpoint stopped answering",
		});
		return true;
	} catch (error) {
		logger.debug("Shared browser reachability check failed", {
			daemon: scope.daemonName,
			error: error instanceof Error ? error.message : String(error),
		});
		return false;
	}
}
