/**
 * The account routing and priority manager `/accounts <provider>` opens.
 *
 * Disabled accounts stay logged in (usage reporting and refresh continue); they only leave the
 * request-selection pool. Priority applies to OAuth accounts: higher wins, Auto keeps automatic
 * selection. Enter/Space toggles routing, `+`/`-` change priority, `a` resets it to Auto.
 */
import { batch, type JSXNode, jsx, type KeyEvent, signal } from "@oh-my-pi/pi-tui";
import type { TspPickerAction, TspPickerItem, TspSpan } from "@oh-my-pi/pi-wire";
import { matchesSelectCancel } from "../../../config/keybindings/matchers";
import { confirmKbd } from "../../../ui/keys/hints";
import { closeAction, PICKER_KEY, pickerAction } from "../../../ui/overlays/pickers/select-sheet";
import { bindingGlyph, selectNavGlyphs } from "../../../ui/styles/panels/common";
import type { LogoutAccount } from "./logout-account-selector";

export interface AccountManagerSelectorProps {
	readonly provider: string;
	readonly accounts: readonly LogoutAccount[];
	onToggle(account: LogoutAccount, nextDisabled: boolean): void | Promise<void>;
	onPriority(account: LogoutAccount, priority: number | undefined): void | Promise<void>;
	onClose(): void;
}

type AccountChange = "routing" | "increase" | "decrease" | "auto";

function priorityLabel(account: LogoutAccount): string {
	return account.type === "api_key" ? "N/A" : String(account.priority ?? "Auto");
}

/** The terminal row of an account: label, `(active)`, routing state, priority, then its detail. */
function accountRow(account: LogoutAccount): TspSpan[] {
	const spans: TspSpan[] = [{ t: account.label }];
	if (account.active) spans.push({ t: " (active)", s: "muted" });
	spans.push(
		account.routingDisabled ? { t: "  ⊘ routing off", s: "warning" } : { t: "  ● routing on", s: "accent" },
	);
	spans.push({ t: ` · priority ${priorityLabel(account)}`, s: "muted" });
	if (account.detail) spans.push({ t: `  ${account.detail}`, s: "dim" });
	return spans;
}

/** The next priority for `change`, or undefined for Auto. */
function nextPriority(account: LogoutAccount, change: Exclude<AccountChange, "routing">): number | undefined {
	if (account.type !== "oauth") throw new Error("Priority is available only for OAuth accounts");
	let priority: number | undefined;
	if (change === "increase") priority = Math.max(1, Math.floor(account.priority ?? 0) + 1);
	else if (change === "decrease" && account.priority !== undefined && account.priority > 1) {
		priority = Math.max(1, Math.ceil(account.priority) - 1);
	}
	if (priority !== undefined && !Number.isSafeInteger(priority)) throw new Error("Priority is too large");
	return priority;
}

export function AccountManagerSelector(props: AccountManagerSelectorProps): JSXNode {
	const accounts = props.accounts.map(account => ({ ...account }));
	const byId = new Map(accounts.map(account => [String(account.credentialId), account]));
	const active = accounts.find(account => account.active);
	const selected = signal<string | null>(
		active ? String(active.credentialId) : accounts[0] ? String(accounts[0].credentialId) : null,
	);
	const revision = signal(0);
	const status = signal<string | null>(null);
	let busy = false;

	const mutate = async (change: AccountChange): Promise<void> => {
		const account = byId.get(selected() ?? "");
		if (!account || busy) return;
		busy = true;
		let message: string;
		try {
			if (change === "routing") {
				const nextDisabled = !account.routingDisabled;
				await props.onToggle(account, nextDisabled);
				account.routingDisabled = nextDisabled;
				message = `${account.label}: routing ${nextDisabled ? "off" : "on"}`;
			} else {
				const priority = nextPriority(account, change);
				await props.onPriority(account, priority);
				account.priority = priority;
				message = `${account.label}: priority ${priority ?? "Auto"}`;
			}
		} catch (error) {
			message = `Could not update ${account.label}: ${error instanceof Error ? error.message : String(error)}`;
		} finally {
			busy = false;
		}
		batch(() => {
			status.set(message);
			revision.set(revision.peek() + 1);
		});
	};

	const items = (): TspPickerItem[] => {
		revision();
		return accounts.map(account => ({
			id: String(account.credentialId),
			label: account.label,
			...(account.detail ? { detail: account.detail } : {}),
			badges: [
				{ text: account.type === "oauth" ? "login" : "api key" },
				{ text: account.routingDisabled ? "routing off" : "routing on" },
				{ text: `priority ${priorityLabel(account)}` },
			],
		}));
	};
	const rows = (): Record<string, TspSpan[]> => {
		revision();
		const out: Record<string, TspSpan[]> = {};
		for (const account of accounts) out[String(account.credentialId)] = accountRow(account);
		return out;
	};
	const actions = (): TspPickerAction[] => [
		pickerAction("routing", "Toggle routing", [...confirmKbd(), "space"], { primary: true }),
		pickerAction("increase", "Raise priority", "+"),
		pickerAction("decrease", "Lower priority", "-"),
		pickerAction("auto", "Auto priority", "a"),
		closeAction("Done"),
	];
	const onAction = (act: string): void => {
		if (act === "routing" || act === "increase" || act === "decrease" || act === "auto") void mutate(act);
		else if (act === "close" || act === "cancel") props.onClose();
	};
	const onKey = (key: KeyEvent): boolean => {
		if (key.kind === "release") return false;
		if (matchesSelectCancel(key)) {
			props.onClose();
			return true;
		}
		switch (key.text) {
			case " ":
				void mutate("routing");
				return true;
			case "+":
			case "=":
				void mutate("increase");
				return true;
			case "-":
				void mutate("decrease");
				return true;
			case "a":
			case "A":
				void mutate("auto");
				return true;
			default:
				return false;
		}
	};
	const pick = (id: string, toggle: boolean): void => {
		if (!byId.has(id)) return;
		if (id !== selected())
			batch(() => {
				selected.set(id);
				status.set(null);
			});
		if (toggle) void mutate("routing");
	};

	return jsx("col", {
		children: jsx(
			"picker",
			{
				title: `${props.provider} accounts`,
				subtitle: () => status() ?? "Routing and priority for model requests",
				icon: "key-round",
				noun: "accounts",
				size: "md",
				layout: "cards",
				preview: "none",
				query: null,
				items,
				current: accounts.filter(account => account.active).map(account => String(account.credentialId)),
				selected,
				empty: "No stored accounts for this provider",
				actions,
				term: () => ({
					title: `Manage ${props.provider} accounts — routing:`.replace(/\s+/g, " "),
					rows: rows(),
					empty: [{ t: "No stored accounts for this provider", s: "muted" }],
					hint: `${selectNavGlyphs()} select · ${bindingGlyph("tui.select.confirm", "enter")}/space routing · +/- priority · a Auto · ${bindingGlyph("tui.select.cancel", "escape")} done${status() ? `  ${status()}` : ""}`,
					wrap: true,
				}),
				onKey,
				onSelect: (id: string) => pick(id, false),
				onActivate: (id: string) => pick(id, true),
				onAction,
			},
			PICKER_KEY,
		),
	});
}
