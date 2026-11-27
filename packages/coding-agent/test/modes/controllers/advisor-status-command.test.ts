import { beforeAll, describe, expect, it, vi } from "bun:test";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { createRoot, jsx, type UiNode } from "@oh-my-pi/pi-tui";
import { initTheme } from "../../../src/ui/theme/service";
import { nodeText } from "../../helpers/transcript-text";

/** Runs `/advisor status` and returns the report body as plain text rows. */
async function advisorStatusText(ctx: InteractiveModeContext): Promise<string> {
	const controller = new CommandController(ctx);
	const report = vi.spyOn(controller, "showCommandReport").mockImplementation(() => {});
	await controller.handleAdvisorStatusCommand();
	const options = report.mock.calls[0]?.[0];
	if (!options) throw new Error("Expected /advisor status to show a report");
	return createRoot(dispose => {
		try {
			return nodeText(jsx("col", { children: options.body() }) as UiNode, 120);
		} finally {
			dispose();
		}
	});
}

const zeroTokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const zeroMessages = { user: 0, assistant: 0, total: 0 };

describe("CommandController /advisor status", () => {
	beforeAll(() => {
		initTheme();
	});

	it("renders a separate tools section for every advisor in roster view", async () => {
		const stats = {
			configured: true,
			active: true,
			contextWindow: 272_000,
			contextTokens: 0,
			tokens: zeroTokens,
			cost: 0,
			messages: zeroMessages,
			tools: [
				{ name: "edit", successful: 1, attempts: 2 },
				{ name: "learn", successful: 2, attempts: 3 },
			],
			memoryReminderInjections: 3,
			advisors: [
				{
					name: "default",
					status: "paused",
					contextWindow: 0,
					contextTokens: 0,
					tokens: zeroTokens,
					cost: 0,
					messages: zeroMessages,
					tools: [],
					source: { scope: "project", path: "C:\\repo\\WATCHDOG.yml" },
				},
				{
					name: "Memory Advisor",
					status: "running",
					model: { provider: "openai-codex", id: "gpt-5.6" },
					contextWindow: 272_000,
					contextTokens: 0,
					tokens: zeroTokens,
					cost: 0,
					messages: zeroMessages,
					tools: [{ name: "learn", successful: 2, attempts: 3 }],
					memoryReminderInjections: 3,
					source: { scope: "user", path: "C:\\agent\\WATCHDOG.yml" },
				},
				{
					name: "Security Advisor",
					status: "running",
					model: { provider: "openai-codex", id: "gpt-5.6" },
					contextWindow: 272_000,
					contextTokens: 0,
					tokens: zeroTokens,
					cost: 0,
					messages: zeroMessages,
					tools: [{ name: "edit", successful: 1, attempts: 2 }],
					source: { scope: "project", path: "C:\\repo\\WATCHDOG.yml" },
				},
			],
		};
		const ctx = {
			session: { getAdvisorStats: () => stats },
		} as unknown as InteractiveModeContext;

		const output = await advisorStatusText(ctx);
		expect(output.split("Tools usage")).toHaveLength(4);
		const memoryStart = output.indexOf("Memory Advisor");
		const securityStart = output.indexOf("Security Advisor");
		expect(output.indexOf("No tools called.")).toBeLessThan(memoryStart);
		expect(output.indexOf("learn: 2/3")).toBeGreaterThan(memoryStart);
		expect(output.indexOf("learn: 2/3")).toBeLessThan(securityStart);
		const reminderLine = output.indexOf("Memory reminder injections: 3");
		expect(reminderLine).toBeGreaterThan(memoryStart);
		expect(reminderLine).toBeLessThan(securityStart);
		const totalsStart = output.lastIndexOf("Totals");
		const totalReminderLine = output.lastIndexOf("Memory reminder injections: 3");
		expect(totalsStart).toBeGreaterThan(securityStart);
		expect(totalReminderLine).toBeGreaterThan(totalsStart);
		expect(output.indexOf("edit: 1/2")).toBeGreaterThan(securityStart);
	});

	it("renders memory reminder injections in the single-advisor detailed view", async () => {
		const stats = {
			configured: true,
			active: true,
			model: { provider: "openai-codex", id: "gpt-5.6" },
			contextWindow: 272_000,
			contextTokens: 10,
			tokens: zeroTokens,
			cost: 0,
			messages: zeroMessages,
			tools: [],
			memoryReminderInjections: 12,
			advisors: [
				{
					name: "Memory Advisor",
					status: "running",
					model: { provider: "openai-codex", id: "gpt-5.6" },
					contextWindow: 272_000,
					contextTokens: 10,
					tokens: zeroTokens,
					cost: 0,
					messages: zeroMessages,
					tools: [],
					memoryReminderInjections: 12,
				},
			],
		};
		const ctx = {
			session: { getAdvisorStats: () => stats },
		} as unknown as InteractiveModeContext;

		const output = await advisorStatusText(ctx);
		expect(output).toContain("Memory reminder");
		expect(output).toContain("Injections: 12");
	});
});
