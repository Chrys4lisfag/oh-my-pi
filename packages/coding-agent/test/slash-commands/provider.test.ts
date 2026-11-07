import { describe, expect, it, vi } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildModelSelectorCompletions } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-completions";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	BUILTIN_SLASH_COMMAND_RESERVED_NAMES,
	buildTuiBuiltinSlashCommands,
	executeBuiltinSlashCommand,
	lookupBuiltinSlashCommand,
} from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";

function harness(
	options: { forbidden?: string[]; inherited?: string[]; providers?: string[]; choices?: (string | undefined)[] } = {},
) {
	let forbidden = [...new Set([...(options.forbidden ?? []), ...(options.inherited ?? [])])];
	const providers = options.providers ?? ["openai", "anthropic", "Custom/Route"];
	const outputs: string[] = [];
	const setForbiddenProviders = vi.fn(async (next: readonly string[]) => {
		await Promise.resolve();
		forbidden = [...new Set([...next, ...(options.inherited ?? [])])];
	});
	const session = {
		sessionManager: { getSessionId: () => "session-a", getLeafId: () => null, getBranch: () => [] },
		model: { provider: "openai", id: "test-model" },
		getForbiddenProviders: () => [...forbidden],
		getForbiddableProviders: () => [...providers],
		isProviderForbidden: (provider: string) => forbidden.includes(provider),
		setForbiddenProviders,
		setModel: vi.fn(),
	} as unknown as AgentSession;
	const notifyConfigChanged = vi.fn();
	const output = (text: string) => {
		outputs.push(text);
	};
	const settings = { set: vi.fn(), flush: vi.fn() };
	const choices = [...(options.choices ?? [])];
	const showHookSelector = vi.fn<InteractiveModeContext["showHookSelector"]>(async () => choices.shift());
	const setText = vi.fn();
	const invalidate = vi.fn();
	const requestRender = vi.fn();
	return {
		session,
		outputs,
		settings,
		setForbiddenProviders,
		notifyConfigChanged,
		showHookSelector,
		setText,
		invalidate,
		requestRender,
		runtime: { session, settings, output, notifyConfigChanged } as unknown as SlashCommandRuntime,
		tuiRuntime: {
			ctx: {
				session,
				viewSession: session,
				settings,
				showStatus: output,
				showHookSelector,
				editor: { setText },
				statusLine: { invalidate },
				ui: { requestRender },
			} as unknown as InteractiveModeContext,
		},
	};
}

async function run(h: { runtime: SlashCommandRuntime }, args: string) {
	const command = lookupBuiltinSlashCommand("provider")!;
	return command.handle!({ name: "provider", args, text: `/provider ${args}`.trim() }, h.runtime);
}

describe("/provider command", () => {
	it("registers the singular command without replacing /providers", async () => {
		const h = harness();
		expect(BUILTIN_SLASH_COMMAND_RESERVED_NAMES.has("provider")).toBe(true);
		expect(lookupBuiltinSlashCommand("providers")?.name).toBe("setup");
		const command = buildTuiBuiltinSlashCommands(h.tuiRuntime).find(item => item.name === "provider");
		expect(command?.allowArgs).toBe(true);
		expect(command?.getArgumentCompletions?.("for")).toEqual([expect.objectContaining({ value: "forbid " })]);
		expect(lookupBuiltinSlashCommand("provider")?.handle).toBeDefined();
	});

	it("hides role completions with no allowed model and refreshes after unblocking", async () => {
		const h = harness({ forbidden: ["openai"] });
		const models = ["openai", "anthropic"].map(provider =>
			buildModel({
				provider,
				id: "example",
				name: "example",
				api: "ollama-chat",
				baseUrl: "https://example.com",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 1024,
			}),
		);
		h.tuiRuntime.ctx.settings = Settings.isolated({
			modelRoles: { smol: "openai/example", slow: "anthropic/example" },
		});
		Object.assign(h.session, {
			modelRegistry: { getAvailable: () => models.filter(model => !h.session.isProviderForbidden(model.provider)) },
		});
		const completions = buildModelSelectorCompletions(h.tuiRuntime);
		expect(completions("@smol")).toBeNull();
		expect(completions("@slow")?.map(item => item.label)).toEqual(["@slow"]);
		await h.session.setForbiddenProviders([]);
		expect(completions("@smol")?.map(item => item.label)).toEqual(["@smol"]);
		const child = harness({ inherited: ["openai"] }).session;
		Object.assign(child, {
			modelRegistry: { getAvailable: () => models.filter(model => !child.isProviderForbidden(model.provider)) },
		});
		Object.assign(h.tuiRuntime.ctx, { viewSession: child });
		expect(completions("@smol")).toBeNull();
		expect(completions("@slow")?.map(item => item.label)).toEqual(["@slow"]);
		Object.assign(h.tuiRuntime.ctx, { viewSession: h.session });
		expect(completions("@smol")?.map(item => item.label)).toEqual(["@smol"]);
	});

	it("shows status and exact provider IDs without changing session state", async () => {
		const h = harness({ forbidden: ["removed-provider"] });
		expect(await run(h, "")).toEqual({ consumed: true });
		expect(h.outputs[0]).toContain("Forbidden providers in this session: removed-provider.");
		expect(h.outputs[0]).toContain("Provider IDs: Custom/Route, anthropic, openai, removed-provider.");
		expect(h.setForbiddenProviders).not.toHaveBeenCalled();
		expect(h.notifyConfigChanged).not.toHaveBeenCalled();
	});

	it("supports explicit status and headless forbid without opening a selector", async () => {
		for (const args of ["status", "forbid"]) {
			const h = harness();
			expect(await run(h, args)).toEqual({ consumed: true });
			expect(h.outputs[0]).toStartWith("Forbidden providers in this session: none.");
			expect(h.showHookSelector).not.toHaveBeenCalled();
			expect(h.setForbiddenProviders).not.toHaveBeenCalled();
		}
	});

	it("replaces rather than appends, deduplicates IDs, and awaits persistence", async () => {
		const h = harness({ forbidden: ["openai"] });
		expect(await run(h, "forbid anthropic Custom/Route anthropic")).toEqual({ consumed: true });
		expect(h.session.getForbiddenProviders()).toEqual(["Custom/Route", "anthropic"]);
		expect(h.setForbiddenProviders.mock.calls).toEqual([[["Custom/Route", "anthropic"]]]);
		expect(h.outputs).toEqual(["Forbidden providers in this session: Custom/Route, anthropic."]);
		expect(h.notifyConfigChanged).toHaveBeenCalledTimes(1);
		expect(h.settings.set).not.toHaveBeenCalled();
		expect(h.settings.flush).not.toHaveBeenCalled();
	});

	it("allows blocking the active provider but warns instead of switching models", async () => {
		const h = harness();
		expect(await run(h, "forbid openai")).toEqual({ consumed: true });
		expect(h.session.getForbiddenProviders()).toEqual(["openai"]);
		expect(h.outputs[0]).toContain(
			"Current provider openai is forbidden. Use /model to select an allowed model before the next request.",
		);
		expect(h.session.setModel).not.toHaveBeenCalled();
	});

	it("clears only session forbids with none", async () => {
		const h = harness({ forbidden: ["openai", "removed-provider"] });
		expect(await run(h, "forbid none")).toEqual({ consumed: true });
		expect(h.session.getForbiddenProviders()).toEqual([]);
		expect(h.outputs).toEqual(["Forbidden providers in this session: none."]);
		expect(h.settings.set).not.toHaveBeenCalled();
	});

	it("reports effective inherited blocks when a child tries to clear them", async () => {
		const h = harness({ inherited: ["anthropic"], choices: ["anthropic", "Apply"] });
		await executeBuiltinSlashCommand("/provider forbid", h.tuiRuntime);
		expect(h.setForbiddenProviders.mock.calls).toEqual([[[]]]);
		expect(h.outputs).toEqual([
			"Forbidden providers in this session: anthropic.\nInherited restrictions remain blocked: anthropic. Allow them in the parent session and start a new child agent.",
		]);
	});

	it("rejects unknown, differently cased, and comma-separated IDs atomically", async () => {
		for (const args of ["forbid anthropic unknown", "forbid custom/route", "forbid anthropic,openai"]) {
			const h = harness({ forbidden: ["openai"] });
			expect(await run(h, args)).toEqual({ consumed: true, failed: true });
			expect(h.outputs[0]).toContain("Unknown provider IDs:");
			expect(h.session.getForbiddenProviders()).toEqual(["openai"]);
			expect(h.setForbiddenProviders).not.toHaveBeenCalled();
		}
	});

	it("requires none to stand alone even when it is a known provider ID", async () => {
		const h = harness({ providers: ["none", "openai"] });
		expect(await run(h, "forbid none openai")).toEqual({ consumed: true, failed: true });
		expect(h.outputs[0]).toContain("by itself");
		expect(h.setForbiddenProviders).not.toHaveBeenCalled();
	});

	it("rejects invalid subcommands and extra status arguments", async () => {
		for (const args of ["allow openai", "status openai"]) {
			const h = harness();
			expect(await run(h, args)).toEqual({ consumed: true, failed: true });
			expect(h.outputs[0]).toStartWith("Usage: /provider");
			expect(h.setForbiddenProviders).not.toHaveBeenCalled();
		}
	});

	it("reports setter failures without publishing a successful config change", async () => {
		const h = harness();
		h.setForbiddenProviders.mockRejectedValueOnce(new Error("session write failed"));
		expect(await run(h, "forbid openai")).toEqual({ consumed: true, failed: true });
		expect(h.outputs).toEqual(["Could not update forbidden providers: session write failed"]);
		expect(h.notifyConfigChanged).not.toHaveBeenCalled();
	});

	it("keeps blocked and removed providers selectable and applies all toggles once", async () => {
		const h = harness({ forbidden: ["removed-provider"], choices: ["removed-provider", "openai", "Apply"] });
		expect(await executeBuiltinSlashCommand("/provider forbid", h.tuiRuntime)).toBe(true);
		const [title, options, initial] = h.showHookSelector.mock.calls[0]!;
		expect(title).toContain("checked means blocked");
		expect(options.map(option => (typeof option === "string" ? option : option.label))).toEqual([
			"Custom/Route",
			"anthropic",
			"openai",
			"removed-provider",
			"Apply",
			"Cancel",
		]);
		expect(initial).toMatchObject({ selectionMarker: "checkbox", checkedIndices: [3], markableCount: 4 });
		expect(initial?.disabledIndices).toBeUndefined();
		expect(h.showHookSelector.mock.calls[1]![2]).toMatchObject({ checkedIndices: [], initialIndex: 3 });
		expect(h.showHookSelector.mock.calls[2]![2]).toMatchObject({ checkedIndices: [2], initialIndex: 2 });
		expect(h.setForbiddenProviders.mock.calls).toEqual([[["openai"]]]);
		expect(h.outputs[0]).toContain("Use /model");
		expect(h.invalidate).toHaveBeenCalledTimes(1);
		expect(h.requestRender).toHaveBeenCalledTimes(1);
		expect(h.setText).toHaveBeenCalledWith("");
		expect(h.settings.set).not.toHaveBeenCalled();
	});

	it("discards pending toggles on Cancel or Escape", async () => {
		for (const cancel of ["Cancel", undefined]) {
			const h = harness({ forbidden: ["anthropic"], choices: ["anthropic", "openai", cancel] });
			await executeBuiltinSlashCommand("/provider forbid", h.tuiRuntime);
			expect(h.session.getForbiddenProviders()).toEqual(["anthropic"]);
			expect(h.setForbiddenProviders).not.toHaveBeenCalled();
			expect(h.invalidate).not.toHaveBeenCalled();
		}
	});

	it("applies an empty selection and accepts colon command syntax", async () => {
		const h = harness({ forbidden: ["anthropic"], choices: ["anthropic", "Apply"] });
		expect(await executeBuiltinSlashCommand("/provider:forbid", h.tuiRuntime)).toBe(true);
		expect(h.setForbiddenProviders.mock.calls).toEqual([[[]]]);
	});

	it("discards picker edits when the same session object switches conversations", async () => {
		const h = harness({ choices: ["openai", "Apply"] });
		let id = "session-a";
		h.session.sessionManager.getSessionId = () => id;
		h.showHookSelector.mockImplementationOnce(async () => {
			id = "session-b";
			return "Apply";
		});
		await executeBuiltinSlashCommand("/provider forbid", h.tuiRuntime);
		expect(h.setForbiddenProviders).not.toHaveBeenCalled();
		expect(h.session.getForbiddenProviders()).toEqual([]);
	});

	it("keeps providers named Apply and Cancel separate from footer actions", async () => {
		const h = harness({ providers: ["Apply", "Cancel"], choices: ["Apply", "Cancel", "Apply changes"] });
		await executeBuiltinSlashCommand("/provider forbid", h.tuiRuntime);
		expect(h.setForbiddenProviders.mock.calls).toEqual([[["Apply", "Cancel"]]]);
	});

	it("routes explicit TUI arguments through the text contract without opening the picker", async () => {
		const h = harness();
		await executeBuiltinSlashCommand("/provider forbid anthropic", h.tuiRuntime);
		expect(h.session.getForbiddenProviders()).toEqual(["anthropic"]);
		expect(h.showHookSelector).not.toHaveBeenCalled();
	});
});
