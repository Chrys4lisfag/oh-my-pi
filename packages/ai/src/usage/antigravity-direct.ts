/**
 * Quota for `antigravity-direct`: the quota summary the Antigravity CLI shows,
 * read through the local relay (see `providers/antigravity-direct/relay`).
 */
import { AGY_RELAY_ORIGIN, AGY_RELAY_QUOTA_PATH } from "@oh-my-pi/pi-catalog/wire/antigravity-direct";
import { ProviderHttpError } from "../error";
import { relayFetch } from "../providers/antigravity-direct/relay";
import type {
	UsageAmount,
	UsageFetchContext,
	UsageFetchParams,
	UsageLimit,
	UsageProvider,
	UsageReport,
	UsageStatus,
	UsageWindow,
} from "../usage";
import { isRecord } from "../utils";
import { HOUR_MS, parseIsoTimestamp, WEEK_MS } from "./shared";

const PROVIDER = "antigravity-direct";

interface QuotaBucket {
	bucketId?: string;
	displayName?: string;
	window?: string;
	remainingFraction?: number;
	disabled?: boolean;
	resetTime?: string;
}

interface QuotaGroup {
	displayName?: string;
	buckets?: QuotaBucket[];
}

function bucketWindow(bucket: QuotaBucket): UsageWindow | undefined {
	const resetsAt = parseIsoTimestamp(bucket.resetTime);
	const reset = resetsAt !== undefined ? { resetsAt } : {};
	switch (bucket.window) {
		case "weekly":
			return { id: "weekly", label: "Weekly", durationMs: WEEK_MS, ...reset };
		case "5h":
			return { id: "5h", label: "5 Hour", durationMs: 5 * HOUR_MS, ...reset };
		case undefined:
			return resetsAt !== undefined ? { id: "default", label: "Default", resetsAt } : undefined;
		default:
			return { id: bucket.window, label: bucket.window, ...reset };
	}
}

function bucketAmount(bucket: QuotaBucket): UsageAmount {
	const fraction = bucket.remainingFraction;
	if (fraction === undefined || !Number.isFinite(fraction)) return { unit: "percent" };
	const remaining = Math.min(1, Math.max(0, fraction));
	return {
		unit: "percent",
		remainingFraction: remaining,
		usedFraction: 1 - remaining,
		remaining: remaining * 100,
		used: (1 - remaining) * 100,
		limit: 100,
	};
}

function amountStatus(amount: UsageAmount): UsageStatus {
	if (amount.remainingFraction === undefined) return "unknown";
	if (amount.remainingFraction <= 0) return "exhausted";
	return amount.remainingFraction <= 0.1 ? "warning" : "ok";
}

/** One limit per quota bucket, labelled by its group ("Gemini Models", "Claude and GPT Models"). */
function summaryLimits(summary: unknown, params: UsageFetchParams): UsageLimit[] {
	if (!isRecord(summary) || !Array.isArray(summary.groups)) return [];
	const limits: UsageLimit[] = [];
	for (const group of summary.groups as QuotaGroup[]) {
		for (const bucket of group.buckets ?? []) {
			if (bucket.disabled === true) continue;
			const window = bucketWindow(bucket);
			const amount = bucketAmount(bucket);
			const windowId = window?.id ?? bucket.bucketId ?? "default";
			limits.push({
				id: `${PROVIDER}:${bucket.bucketId ?? windowId}`,
				label: group.displayName ?? bucket.displayName ?? "Usage",
				scope: {
					provider: params.provider,
					accountId: params.credential.accountId,
					projectId: params.credential.projectId,
					windowId,
				},
				window,
				amount,
				status: amountStatus(amount),
			});
		}
	}
	return limits.sort((a, b) => (a.amount.remainingFraction ?? 1) - (b.amount.remainingFraction ?? 1));
}

async function fetchAntigravityDirectUsage(
	params: UsageFetchParams,
	ctx: UsageFetchContext,
): Promise<UsageReport | null> {
	const { credential } = params;
	const token = credential.accessToken;
	if (!token || (credential.expiresAt !== undefined && credential.expiresAt <= Date.now())) return null;

	let payload: unknown;
	try {
		const send = relayFetch({ token, projectId: credential.projectId }, ctx.fetch);
		const response = await send(`${AGY_RELAY_ORIGIN}${AGY_RELAY_QUOTA_PATH}`, {
			method: "POST",
			signal: params.signal,
		});
		if (!response.ok) {
			if (response.status === 401 || response.status === 403) {
				throw new ProviderHttpError(`Antigravity quota request returned ${response.status}`, response.status);
			}
			ctx.logger?.warn("Antigravity quota fetch failed", { status: response.status });
			return null;
		}
		payload = await response.json();
	} catch (error) {
		if (error instanceof ProviderHttpError) throw error;
		ctx.logger?.warn("Antigravity quota fetch error", { error: String(error) });
		return null;
	}

	const summary = isRecord(payload) ? payload.summary : undefined;
	const limits = summaryLimits(summary, params);
	if (limits.length === 0) return null;
	return {
		provider: params.provider,
		fetchedAt: Date.now(),
		limits,
		metadata: {
			projectId: credential.projectId,
			...(credential.email ? { email: credential.email } : {}),
			...(credential.accountId ? { accountId: credential.accountId } : {}),
		},
		raw: summary,
	};
}

export const antigravityDirectUsageProvider: UsageProvider = {
	id: PROVIDER,
	fetchUsage: fetchAntigravityDirectUsage,
	supports: params => params.provider === PROVIDER && params.credential.type === "oauth",
};
