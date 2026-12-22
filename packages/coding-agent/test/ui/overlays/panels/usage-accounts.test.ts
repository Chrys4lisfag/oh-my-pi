import { describe, expect, it } from "bun:test";
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai";
import { accountUsages, UsageDashboardModel } from "../../../../src/ui/overlays/panels/usage-dashboard-model";

const NOW = 1_700_000_000_000;

function limit(id: string, usedFraction: number, resetsAt: number): UsageLimit {
	return {
		id,
		label: "5 hours",
		scope: { provider: "openai-codex", windowId: "5h" },
		window: { id: "5h", label: "5 hours", resetsAt },
		amount: { usedFraction, unit: "percent" },
		status: usedFraction >= 0.9 ? "warning" : "ok",
	} as UsageLimit;
}

function report(email: string, plan: string, used: number, resetsAt: number): UsageReport {
	return {
		provider: "openai-codex",
		fetchedAt: NOW,
		limits: [limit(email, used, resetsAt)],
		metadata: { email, planType: plan },
	} as UsageReport;
}

function model(reports: UsageReport[]): UsageDashboardModel {
	return new UsageDashboardModel({
		reports,
		renderDetail: () => "classic details",
		loadActivity: async () => {},
		onClose: () => {},
		terminalRows: () => 40,
		now: () => NOW,
	});
}

describe("usage accounts view", () => {
	it("lists each account's own limits instead of averaging a multi-account provider", () => {
		const accounts = accountUsages(
			[
				report("first@example.com", "plus", 0.9, NOW + 3_600_000),
				report("second@example.com", "pro", 0.2, NOW + 7_200_000),
			],
			NOW,
		);
		expect(accounts.map(account => `${account.identity} · plan: ${account.plan}`)).toEqual([
			"first@example.com · plan: plus",
			"second@example.com · plan: pro",
		]);
		expect(accounts.map(account => account.windows[0]?.amount)).toEqual(["10% remaining", "80% remaining"]);
		expect(accounts[0]?.windows[0]?.reset).toStartWith("resets in");
	});

	it("opens a multi-account provider on Accounts; o, a, Enter and Esc move between views", () => {
		const dashboard = model([
			report("first@example.com", "plus", 0.9, NOW + 3_600_000),
			report("second@example.com", "pro", 0.2, NOW + 7_200_000),
		]);
		expect(dashboard.view).toBe("accounts");
		dashboard.key("o");
		expect(dashboard.view).toBe("overview");
		dashboard.key("a");
		expect(dashboard.view).toBe("accounts");
		dashboard.key("enter");
		expect(dashboard.view).toBe("detail");
		dashboard.key("escape");
		expect(dashboard.view).toBe("overview");
		dashboard.close();
	});

	it("keeps a single-account provider on Overview", () => {
		const dashboard = model([report("solo@example.com", "plus", 0.5, NOW + 3_600_000)]);
		expect(dashboard.view).toBe("overview");
		dashboard.close();
	});
});
