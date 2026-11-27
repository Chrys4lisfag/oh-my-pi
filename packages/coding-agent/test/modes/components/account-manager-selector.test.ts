import { beforeAll, describe, expect, it } from "bun:test";
import {
	AccountManagerSelector,
	type AccountManagerSelectorProps,
} from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/account-manager-selector";
import type { LogoutAccount } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/logout-account-selector";
import { initTheme } from "../../../src/ui/theme/service";
import { type LayerTerminal, mountLayer } from "../../helpers/layer-terminal";

beforeAll(() => initTheme());

const account = (credentialId: number, active = false): LogoutAccount => ({
	credentialId,
	provider: "anthropic",
	label: `Account ${credentialId}`,
	detail: "",
	type: "oauth",
	active,
});

/** Lets the selector's awaited callback and its follow-up state update run. */
async function settle(): Promise<void> {
	for (let i = 0; i < 5; i++) await Promise.resolve();
}

/** The account manager mounted on a scripted terminal; `input` feeds a key and lets its mutation settle. */
function mountManager(props: Omit<AccountManagerSelectorProps, "provider">) {
	const term: LayerTerminal = mountLayer(() => AccountManagerSelector({ provider: "Anthropic", ...props }), {
		columns: 160,
	});
	return {
		render: () => term.text(160),
		async input(raw: string): Promise<void> {
			term.handleInput(raw);
			await settle();
		},
		dispose: () => term.dispose(),
	};
}

describe("account manager priority interactions", () => {
	it("edits the selected account, returns to Auto, and keeps Enter as the routing toggle", async () => {
		const accounts = [account(1), account(2, true)];
		const priorities: [number, number | undefined][] = [];
		const routing: [number, boolean][] = [];
		let closed = false;
		const manager = mountManager({
			accounts,
			onToggle: (row, disabled) => {
				routing.push([row.credentialId, disabled]);
			},
			onPriority: (row, priority) => {
				priorities.push([row.credentialId, priority]);
			},
			onClose: () => {
				closed = true;
			},
		});
		try {
			await manager.input("+");
			await manager.input("=");
			expect(manager.render()).toContain("priority 2");
			await manager.input("-");
			await manager.input("a");
			await manager.input("\r");
			expect(routing).toEqual([[2, true]]);
			expect(manager.render()).toContain("routing off");
			await manager.input("\x1b[A");
			await manager.input("+");
			await manager.input("-");
			expect(priorities).toEqual([
				[2, 1],
				[2, 2],
				[2, 1],
				[2, undefined],
				[1, 1],
				[1, undefined],
			]);
			expect(accounts.map(row => row.priority)).toEqual([undefined, undefined]);
			await manager.input("\x1b");
			expect(closed).toBe(true);
		} finally {
			manager.dispose();
		}
	});

	it("does not show an uncommitted priority and ignores repeated edits while saving", async () => {
		const row = { ...account(1), priority: 4 };
		const { promise: save, reject: rejectSave } = Promise.withResolvers<void>();
		let saves = 0;
		const manager = mountManager({
			accounts: [row],
			onToggle: () => {},
			onPriority: () => {
				saves++;
				return save;
			},
			onClose: () => {},
		});
		try {
			await manager.input("+");
			await manager.input("a");
			expect(saves).toBe(1);
			expect(row.priority).toBe(4);
			expect(manager.render()).toContain("priority 4");
			rejectSave(new Error("Disk full"));
			await settle();
			expect(row.priority).toBe(4);
			expect(manager.render()).toContain("priority 4");
			expect(manager.render()).toContain("Disk full");
		} finally {
			manager.dispose();
		}
	});

	it("preserves routing state when a routing change throws", async () => {
		const row = account(1);
		const manager = mountManager({
			accounts: [row],
			onToggle: () => {
				throw new Error("Read only");
			},
			onPriority: () => {},
			onClose: () => {},
		});
		try {
			await manager.input(" ");
			expect(row.routingDisabled).toBeUndefined();
			expect(manager.render()).toContain("routing on");
			expect(manager.render()).toContain("Read only");
		} finally {
			manager.dispose();
		}
	});

	it("does not offer API keys a misleading account priority", async () => {
		const row = { ...account(1), type: "api_key" as const };
		const manager = mountManager({
			accounts: [row],
			onToggle: () => {},
			onPriority: () => {
				throw new Error("unexpected priority mutation");
			},
			onClose: () => {},
		});
		try {
			await manager.input("+");
			expect(manager.render()).toContain("priority N/A");
			expect(manager.render()).toContain("only for OAuth accounts");
		} finally {
			manager.dispose();
		}
	});
});
