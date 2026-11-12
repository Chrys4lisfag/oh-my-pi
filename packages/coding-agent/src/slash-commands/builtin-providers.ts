import type { AgentSession } from "../session/agent-session";
import { continuesConversation, conversationPosition } from "../modes/utils/conversation-position";
import { clearSubmittedText } from "./helpers/draft";
import { commandConsumed, errorMessage, parseSubcommand } from "./helpers/parse";
import type { SlashCommandResult, SlashCommandRuntime, SlashCommandSpec, TuiSlashCommandRuntime } from "./types";

const PROVIDER_USAGE = "Usage: /provider [status|forbid <provider-id>...|forbid none]";
const FALLBACK_USAGE = "Usage: /fallback clear";
type ProviderRuntime = Pick<SlashCommandRuntime, "session" | "output" | "notifyConfigChanged">;

function providerStatus(session: AgentSession): string {
	const forbidden = session.getForbiddenProviders();
	const lines = [`Forbidden providers in this session: ${forbidden.length > 0 ? forbidden.join(", ") : "none"}.`];
	const active = session.model?.provider;
	if (active && session.isProviderForbidden(active)) {
		lines.push(
			`Current provider ${active} is forbidden. Use /model to select an allowed model before the next request.`,
		);
	}
	return lines.join("\n");
}

function forbiddableProviders(session: AgentSession): string[] {
	return [...new Set([...session.getForbiddableProviders(), ...session.getForbiddenProviders()])].sort();
}

async function applyForbiddenProviders(
	providers: readonly string[],
	runtime: ProviderRuntime,
): Promise<SlashCommandResult> {
	try {
		await runtime.session.setForbiddenProviders(providers);
	} catch (error) {
		await runtime.output(`Could not update forbidden providers: ${errorMessage(error)}`);
		return commandConsumed({ failed: true });
	}
	await runtime.notifyConfigChanged?.();
	const lines = [providerStatus(runtime.session)];
	const inherited = runtime.session.getForbiddenProviders().filter(provider => !providers.includes(provider));
	if (inherited.length > 0) {
		lines.push(
			`Inherited restrictions remain blocked: ${inherited.join(", ")}. Allow them in the parent session and start a new child agent.`,
		);
	}
	await runtime.output(lines.join("\n"));
	return commandConsumed();
}

async function handleProviderCommand(args: string, runtime: ProviderRuntime): Promise<SlashCommandResult> {
	const { verb, rest } = parseSubcommand(args);
	if (!verb || (verb === "status" && !rest) || (verb === "forbid" && !rest)) {
		const lines = [providerStatus(runtime.session)];
		if (verb !== "status") {
			lines.push(`Provider IDs: ${forbiddableProviders(runtime.session).join(", ") || "none"}.`, PROVIDER_USAGE);
		}
		await runtime.output(lines.join("\n"));
		return commandConsumed();
	}
	if (verb !== "forbid") {
		await runtime.output(PROVIDER_USAGE);
		return commandConsumed({ failed: true });
	}
	if (rest === "none") return applyForbiddenProviders([], runtime);
	const providers = [...new Set(rest.split(/\s+/))].sort();
	if (providers.includes("none")) {
		await runtime.output("Use /provider forbid none by itself to clear this session's forbidden providers.");
		return commandConsumed({ failed: true });
	}
	const known = new Set(forbiddableProviders(runtime.session));
	const unknown = providers.filter(provider => !known.has(provider));
	if (unknown.length > 0) {
		await runtime.output(`Unknown provider IDs: ${unknown.join(", ")}. Use /provider to list exact provider IDs.`);
		return commandConsumed({ failed: true });
	}
	return applyForbiddenProviders(providers, runtime);
}

async function showProviderForbidSelector(
	runtime: TuiSlashCommandRuntime,
	commandRuntime: ProviderRuntime,
): Promise<void> {
	const { ctx } = runtime;
	const session = ctx.session;
	const origin = conversationPosition(session.sessionManager);
	const providers = forbiddableProviders(ctx.session);
	const selected = new Set(ctx.session.getForbiddenProviders());
	const options = providers.map(provider => ({
		label: provider,
		description: provider === ctx.session.model?.provider ? "Current provider" : undefined,
	}));
	let applyLabel = "Apply";
	let cancelLabel = "Cancel";
	while (providers.includes(applyLabel)) applyLabel += " changes";
	while (providers.includes(cancelLabel)) cancelLabel += " changes";
	options.push(
		{ label: applyLabel, description: "Save for this session only" },
		{ label: cancelLabel, description: "Discard changes" },
	);
	let initialIndex = 0;
	while (true) {
		const choice = await ctx.showHookSelector("Forbidden providers — checked means blocked", options, {
			selectionMarker: "checkbox",
			checkedIndices: providers.flatMap((provider, index) => (selected.has(provider) ? [index] : [])),
			markableCount: providers.length,
			initialIndex,
			helpText: "Enter toggle · Apply saves · Esc cancels · Type to search",
		});
		if (ctx.session !== session || !continuesConversation(session.sessionManager, origin)) {
			ctx.showStatus("Session changed; provider selection discarded.");
			return;
		}
		if (choice === undefined || choice === cancelLabel) return;
		if (choice === applyLabel) {
			await applyForbiddenProviders(
				providers.filter(provider => selected.has(provider)),
				commandRuntime,
			);
			return;
		}
		const index = providers.indexOf(choice);
		if (index < 0) continue;
		initialIndex = index;
		if (selected.has(choice)) selected.delete(choice);
		else selected.add(choice);
	}
}

async function handleFallbackCommand(args: string, runtime: ProviderRuntime): Promise<SlashCommandResult> {
	if (args.trim() !== "clear") {
		await runtime.output(FALLBACK_USAGE);
		return commandConsumed({ failed: true });
	}
	try {
		const restored = await runtime.session.clearRetryFallback();
		if (!restored) {
			await runtime.output("No active fallback in this session.");
			return commandConsumed();
		}
		await runtime.notifyConfigChanged?.({ handledBySessionEvent: true });
		await runtime.output(`Fallback cleared. Restored ${restored} for this session.`);
		return commandConsumed();
	} catch (error) {
		await runtime.output(`Could not clear fallback: ${errorMessage(error)}`);
		return commandConsumed({ failed: true });
	}
}
export const BUILTIN_PROVIDER_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "provider",
		description: "Forbid providers in this session without changing global settings",
		acpInputHint: "[status|forbid <provider-id>...|forbid none]",
		allowArgs: true,
		subcommandOptional: true,
		subcommands: [
			{
				name: "forbid",
				description: "Choose forbidden providers; checked means blocked",
				usage: "[<provider-id>...|none]",
			},
			{ name: "status", description: "Show this session's forbidden providers" },
		],
		handle: (command, runtime) => handleProviderCommand(command.args, runtime),
		handleTui: async (command, runtime) => {
			clearSubmittedText(runtime);
			const { ctx } = runtime;
			const commandRuntime: ProviderRuntime = {
				session: ctx.session,
				output: text => ctx.showStatus(text),
				notifyConfigChanged: () => {
					ctx.statusLine.invalidate();
					ctx.ui.requestRender();
				},
			};
			const { verb, rest } = parseSubcommand(command.args);
			if (verb === "forbid" && !rest) {
				await showProviderForbidSelector(runtime, commandRuntime);
				return;
			}
			return handleProviderCommand(command.args, commandRuntime);
		},
	},
	{
		name: "fallback",
		description: "Restore this session from its active fallback to the primary model",
		acpInputHint: "clear",
		allowArgs: true,
		subcommands: [{ name: "clear", description: "Restore the primary model now" }],
		handle: (command, runtime) => handleFallbackCommand(command.args, runtime),
		handleTui: async (command, runtime) => {
			clearSubmittedText(runtime);
			const { ctx } = runtime;
			return handleFallbackCommand(command.args, {
				session: ctx.session,
				output: text => ctx.showStatus(text),
				notifyConfigChanged: () => {
					ctx.statusLine.invalidate();
					ctx.ui.requestRender();
				},
			});
		},
	},
];
