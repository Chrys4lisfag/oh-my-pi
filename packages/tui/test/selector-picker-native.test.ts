import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { TspKind, TspPickerProps } from "@oh-my-pi/pi-wire";
import { getOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import type { DescribeContext, NativeNode } from "../src/native/node";
import { HookSelectorComponent } from "../src/overlays/hook-selector";
import { OAuthSelectorComponent, type OAuthSelectorAuthSource } from "../src/overlays/oauth-selector";
import { ThemeSelectorComponent } from "../src/overlays/theme-selector";
import { ThinkingSelectorComponent } from "../src/overlays/thinking-selector";
import { SessionAccountSelectorComponent } from "../src/overlays/session-account-selector";
import { type ResetUsageAccount, ResetUsageSelectorComponent } from "../src/overlays/reset-usage-selector";
import { initTheme } from "../src/theme/theme";
import { TreeSelectorComponent, type TreeSelectorNode } from "../src/overlays/tree-selector";
import { KeybindingsManager } from "../src/app-keybindings";
import { getKeybindings, setKeybindings } from "../src/keybindings";

beforeAll(async () => {
	await initTheme();
});

const pickerCx: DescribeContext = {
	cols: 120,
	reduceMotion: false,
	dark: true,
	supports: () => true,
	feature: () => true,
};
const genericCx: DescribeContext = {
	cols: 120,
	reduceMotion: false,
	dark: true,
	supports: (kind: TspKind) => kind !== "picker",
	feature: () => true,
};

/** The hoisted picker child of a docked selector's root. */
function sheet(root: NativeNode | null): { props: TspPickerProps } {
	const child = root?.c?.[0] as NativeNode | undefined;
	expect(child?.k).toBe("picker");
	return { props: child!.p as TspPickerProps };
}

const at = (type: "select" | "activate", item: string) => ({ type, key: "^picker", item }) as const;
const act = (id: string) => ({ type: "action", key: "^picker", act: id, mods: [] }) as const;

describe("session tree message editing", () => {
	let previousKeybindings = getKeybindings();
	beforeEach(() => {
		previousKeybindings = getKeybindings();
		setKeybindings(KeybindingsManager.inMemory());
	});
	afterEach(() => setKeybindings(previousKeybindings));

	function make(
		options: { selectedEntryId?: string; searchQuery?: string; onDelete?: (entryId: string) => void } = {},
	) {
		const tree: TreeSelectorNode[] = [
			{
				entry: {
					id: "user",
					parentId: null,
					type: "message",
					timestamp: "2026-01-01T00:00:00.000Z",
					message: { role: "user", content: "hello", timestamp: 0 },
				},
				children: [
					{
						entry: { id: "model", parentId: "user", type: "model_change", model: "test" },
						children: [],
					},
				],
			},
		];
		const edits: string[] = [];
		const navigation: string[] = [];
		const selector = new TreeSelectorComponent(
			tree,
			"model",
			30,
			id => navigation.push(id),
			() => navigation.push("cancel"),
			undefined,
			"all",
			undefined,
			{ ...options, onEdit: id => edits.push(id) },
		);
		return { tree, selector, edits, navigation };
	}

	it("dispatches Ctrl+G and native edit for the selected entry without navigating", () => {
		const { selector, edits, navigation } = make();
		selector.handleNativeEvent(at("select", "user"));
		selector.handleInput("\x07");
		selector.handleNativeEvent(act("edit-message"));
		expect(edits).toEqual(["user", "user"]);
		expect(navigation).toEqual([]);
		expect(selector.getSelectedEntryId()).toBe("user");
		expect(sheet(selector.describe(pickerCx)).props.actions?.find(a => a.id === "edit-message")).toMatchObject({
			label: "Edit message",
			keys: ["ctrl", "g"],
		});
	});

	it("delegates unsupported entries to the controller without modifying them", () => {
		const { tree, selector, edits, navigation } = make();
		const before = JSON.stringify(tree);
		selector.handleInput("\x07");
		expect(edits).toEqual(["model"]);
		expect(navigation).toEqual([]);
		expect(JSON.stringify(tree)).toBe(before);
	});

	it("keeps message editing separate from label input", () => {
		const { selector, edits, navigation } = make({ selectedEntryId: "user" });
		selector.handleNativeEvent(act("label"));
		selector.handleInput("\x07");
		selector.handleNativeEvent(act("edit-message"));
		expect(edits).toEqual([]);
		expect(navigation).toEqual([]);
		expect(sheet(selector.describe(pickerCx)).props.actions?.some(a => a.id === "edit-message")).toBe(false);
	});

	it("restores search and selection while leaving plain e available for searching", () => {
		const { selector, edits } = make({ selectedEntryId: "user", searchQuery: "h" });
		expect(selector.getSelectedEntryId()).toBe("user");
		expect(selector.getFilterMode()).toBe("all");
		selector.handleInput("e");
		expect(selector.getSearchQuery()).toBe("he");
		selector.handleInput("\x07");
		expect(edits).toEqual(["user"]);
		expect(selector.getSearchQuery()).toBe("he");
	});

	it("does nothing when the search has no selected entry", () => {
		const { selector, edits, navigation } = make({ searchQuery: "unmatchablexyz" });
		selector.handleInput("\x07");
		selector.handleNativeEvent(act("edit-message"));
		expect(edits).toEqual([]);
		expect(navigation).toEqual([]);
	});
	it("uses remapped external-editor bindings for input and native keycaps", () => {
		setKeybindings(KeybindingsManager.inMemory({ "app.editor.external": ["ctrl+x"] }));
		const { selector, edits } = make({ selectedEntryId: "user" });
		selector.handleInput("\x07");
		expect(edits).toEqual([]);
		selector.handleInput("\x18");
		expect(edits).toEqual(["user"]);
		expect(sheet(selector.describe(pickerCx)).props.actions?.find(a => a.id === "edit-message")?.keys).toEqual([
			"ctrl",
			"x",
		]);
	});

	it("honors an unbound editor key while keeping the native action available", () => {
		setKeybindings(KeybindingsManager.inMemory({ "app.editor.external": [] }));
		const { selector, edits } = make({ selectedEntryId: "user" });
		selector.handleInput("\x07");
		expect(edits).toEqual([]);
		expect(
			sheet(selector.describe(pickerCx)).props.actions?.find(a => a.id === "edit-message")?.keys,
		).toBeUndefined();
		selector.handleNativeEvent(act("edit-message"));
		expect(edits).toEqual(["user"]);
	});

	it("dispatches Ctrl+Delete and the native action for the exact selected entry", () => {
		const deleted: string[] = [];
		const { tree, selector, navigation } = make({ onDelete: id => deleted.push(id) });
		const before = JSON.stringify(tree);
		selector.handleInput("\x1b[3;5~");
		selector.handleNativeEvent(at("select", "user"));
		selector.handleNativeEvent(act("delete-message"));
		expect(deleted).toEqual(["model", "user"]);
		expect(navigation).toEqual([]);
		expect(JSON.stringify(tree)).toBe(before);
		expect(sheet(selector.describe(pickerCx)).props.actions?.find(a => a.id === "delete-message")).toMatchObject({
			label: "Delete message",
			keys: ["ctrl", "delete"],
		});
		expect(Bun.stripANSI(selector.render(1000).join("\n"))).toContain("delete message");
		expect(JSON.stringify(selector.describe(genericCx))).toContain("delete message");
	});

	it("does not dispatch deletion while editing a label", () => {
		const deleted: string[] = [];
		const { selector } = make({ selectedEntryId: "user", onDelete: id => deleted.push(id) });
		selector.handleNativeEvent(act("label"));
		selector.handleInput("\x1b[3;5~");
		selector.handleNativeEvent(act("delete-message"));
		expect(deleted).toEqual([]);
		expect(sheet(selector.describe(pickerCx)).props.actions?.some(a => a.id === "delete-message")).toBe(false);
		expect(JSON.stringify(selector.describe(genericCx))).not.toContain("delete message");
	});

	it("leaves Backspace and Delete for search editing", () => {
		const deleted: string[] = [];
		const { selector } = make({ searchQuery: "hello", onDelete: id => deleted.push(id) });
		selector.handleInput("\x7f");
		expect(selector.getSearchQuery()).toBe("hell");
		selector.handleInput("\x02");
		selector.handleInput("\x1b[3~");
		expect(selector.getSearchQuery()).toBe("hel");
		expect(deleted).toEqual([]);
		selector.handleInput("\x1b[3;5~");
		expect(deleted).toEqual(["user"]);
		expect(selector.getSearchQuery()).toBe("hel");
	});

	it("does not delete a stale selection when search has no matches", () => {
		const deleted: string[] = [];
		const { selector } = make({ searchQuery: "unmatchablexyz", onDelete: id => deleted.push(id) });
		selector.handleInput("\x1b[3;5~");
		selector.handleNativeEvent(act("delete-message"));
		expect(deleted).toEqual([]);
	});

	it("uses remapped message-delete keys in dispatch and help", () => {
		setKeybindings(KeybindingsManager.inMemory({ "app.message.delete": "ctrl+x" }));
		const deleted: string[] = [];
		const { selector } = make({ selectedEntryId: "user", onDelete: id => deleted.push(id) });
		selector.handleInput("\x1b[3;5~");
		expect(deleted).toEqual([]);
		selector.handleInput("\x18");
		expect(deleted).toEqual(["user"]);
		expect(sheet(selector.describe(pickerCx)).props.actions?.find(a => a.id === "delete-message")?.keys).toEqual([
			"ctrl",
			"x",
		]);
	});

	it("honors an unbound deletion key while keeping native deletion available", () => {
		setKeybindings(KeybindingsManager.inMemory({ "app.message.delete": [] }));
		const deleted: string[] = [];
		const { selector } = make({ selectedEntryId: "user", onDelete: id => deleted.push(id) });
		selector.handleInput("\x1b[3;5~");
		expect(deleted).toEqual([]);
		expect(
			sheet(selector.describe(pickerCx)).props.actions?.find(a => a.id === "delete-message")?.keys,
		).toBeUndefined();
		expect(Bun.stripANSI(selector.render(1000).join("\n"))).not.toContain("delete message");
		expect(JSON.stringify(selector.describe(genericCx))).not.toContain("delete message");
		selector.handleNativeEvent(act("delete-message"));
		expect(deleted).toEqual(["user"]);
	});

	it("omits deletion actions and hints when the callback is absent", () => {
		const { selector, navigation } = make({ selectedEntryId: "user" });
		selector.handleInput("\x1b[3;5~");
		selector.handleNativeEvent(act("delete-message"));
		expect(navigation).toEqual([]);
		expect(sheet(selector.describe(pickerCx)).props.actions?.some(a => a.id === "delete-message")).toBe(false);
		expect(Bun.stripANSI(selector.render(1000).join("\n"))).not.toContain("delete message");
		expect(JSON.stringify(selector.describe(genericCx))).not.toContain("delete message");
	});
});

describe("theme selector picker", () => {
	function make() {
		const log: string[] = [];
		const selector = new ThemeSelectorComponent(
			"dark",
			["dark", "light", "nord"],
			name => log.push(`select:${name}`),
			() => log.push("cancel"),
			name => log.push(`preview:${name}`),
		);
		return { selector, log };
	}

	it("describes a picker with swatch marks and the current theme, else the card", () => {
		const { selector } = make();
		const p = sheet(selector.describe(pickerCx)).props;
		expect(p.items?.map(item => item.id)).toEqual(["dark", "light", "nord"]);
		expect(p.items?.[2]?.mark?.seed).toBe("nord");
		expect(p.current).toEqual(["dark"]);
		expect(p.selected).toBe("dark");
		expect(p.actions?.map(a => a.label)).toEqual(["Apply", "Close"]);
		expect(selector.describe(genericCx)?.c?.[0]).not.toMatchObject({ k: "picker" });
	});

	it("row click previews, second click applies, close reverts via cancel", () => {
		const { selector, log } = make();
		selector.handleNativeEvent(at("select", "nord"));
		expect(sheet(selector.describe(pickerCx)).props.selected).toBe("nord");
		selector.handleNativeEvent(at("activate", "nord"));
		selector.handleNativeEvent(act("close"));
		expect(log).toEqual(["preview:nord", "select:nord", "cancel"]);
	});
});

describe("thinking selector picker", () => {
	it("meters each level's depth, deeper levels fuller", () => {
		const selector = new ThinkingSelectorComponent(
			"high" as never,
			["low", "high"] as never,
			() => {},
			() => {},
		);
		const p = sheet(selector.describe(pickerCx)).props;
		expect(p.columns?.map(c => c.format)).toEqual(["bar"]);
		const depth = (id: string) => p.items?.find(item => item.id === id)?.facts?.depth as number;
		expect(depth("high")).toBeGreaterThan(depth("low"));
		expect(depth("high")).toBeLessThanOrEqual(1);
		expect(p.current).toEqual(["high"]);
	});

	it("marks auto as current without a depth meter; off meters empty", () => {
		const withAuto = new ThinkingSelectorComponent(
			"auto",
			["off", "auto", "high"] as never,
			() => {},
			() => {},
		);
		const p = sheet(withAuto.describe(pickerCx)).props;
		expect(p.current).toEqual(["auto"]);
		expect(p.selected).toBe("auto");
		expect(p.items?.find(item => item.id === "auto")?.facts).toBeUndefined();
		expect(p.items?.find(item => item.id === "off")?.facts?.depth).toBe(0);
	});
});

describe("session account picker", () => {
	const accounts = [
		{ position: 0, credentialId: 11, email: "a@x.so", label: "a@x.so", orgName: "Acme", active: false },
		{ position: 1, credentialId: 12, email: "b@x.so", label: "b@x.so", active: true },
	];

	it("checks the active account, details the org, and pins on confirm", () => {
		const picked: number[] = [];
		const selector = new SessionAccountSelectorComponent(
			"Anthropic",
			accounts,
			account => picked.push(account.credentialId),
			() => picked.push(-1),
		);
		const p = sheet(selector.describe(pickerCx)).props;
		expect(p.current).toEqual(["12"]);
		expect(p.selected).toBe("12");
		expect(p.items?.find(item => item.id === "11")?.detail).toBe("Acme");
		expect(p.actions?.map(a => a.label)).toEqual(["Pin", "Close"]);
		selector.handleNativeEvent(at("select", "11"));
		selector.handleNativeEvent(act("confirm"));
		selector.handleNativeEvent(act("close"));
		expect(picked).toEqual([11, -1]);
		expect(selector.describe(genericCx)?.c?.[0]).not.toMatchObject({ k: "picker" });
	});
});

describe("reset usage picker", () => {
	const usable: ResetUsageAccount = {
		label: "a@x.so",
		provider: "anthropic",
		providerLabel: "Claude Max",
		availableCount: 2,
		redeemableCount: 2,
		target: { credentialId: 4, provider: "anthropic", creditId: "c1" },
		active: true,
		credit: { id: "c1", clears: ["anthropic:5h"] } as never,
	};
	const blocked: ResetUsageAccount = {
		label: "b@x.so",
		provider: "openai-codex",
		providerLabel: "ChatGPT Pro",
		availableCount: 1,
		redeemableCount: 0,
		target: { credentialId: 7, provider: "openai-codex" },
		active: false,
		unavailableReason: "limit not reached",
	};

	it("disables unusable accounts with their reason and spends only after the confirm strip", () => {
		const spent: string[] = [];
		const selector = new ResetUsageSelectorComponent(
			[usable, blocked],
			account => spent.push(account.label),
			() => spent.push("cancel"),
		);
		const first = sheet(selector.describe(pickerCx)).props;
		expect(first.current).toEqual(["anthropic:4:c1"]);
		expect(first.items?.find(item => item.id === "openai-codex:7:")?.disabled).toBe("limit not reached");
		expect(first.confirm).toBeNull();

		selector.handleNativeEvent(act("confirm"));
		const pending = sheet(selector.describe(pickerCx)).props;
		expect(pending.confirm?.label).toBe("Spend");
		expect(pending.subtitle).toBe("Covers Claude 5h.");
		expect(spent).toEqual([]);

		selector.handleNativeEvent(act("cancel"));
		expect(sheet(selector.describe(pickerCx)).props.confirm).toBeNull();
		expect(spent).toEqual([]);

		selector.handleNativeEvent(act("confirm"));
		selector.handleNativeEvent(act("confirm"));
		expect(spent).toEqual(["a@x.so"]);
		selector.handleNativeEvent(act("close"));
		expect(spent).toEqual(["a@x.so", "cancel"]);
	});
});

describe("hook selector picker", () => {
	it("pointer select moves the selection without confirming; confirm picks it", () => {
		const picked: string[] = [];
		const selector = new HookSelectorComponent(
			"Pick",
			["one", "two"],
			o => picked.push(o),
			() => {},
		);
		selector.handleNativeEvent(at("select", "1"));
		expect(sheet(selector.describe(pickerCx)).props.selected).toBe("1");
		expect(picked).toEqual([]);
		selector.handleNativeEvent(act("confirm"));
		expect(picked).toEqual(["two"]);
	});

	it("inline stays in the dock as a card instead of a hoisted picker sheet", () => {
		const picked: string[] = [];
		const selector = new HookSelectorComponent(
			"Save where?",
			["project", "global"],
			o => picked.push(o),
			() => {},
			{ inline: true },
		);
		const root = selector.describe(pickerCx);
		expect(JSON.stringify(root)).not.toContain('"k":"picker"');
		selector.handleNativeEvent({ type: "activate", key: "list", item: "1" });
		expect(picked).toEqual(["global"]);
	});
});

describe("oauth selector picker", () => {
	const providers = getOAuthProviders();
	const signedIn = providers[0]!.id;
	const auth: OAuthSelectorAuthSource = {
		credentials: { has: (id: string) => id === signedIn },
		keys: { source: (id: string) => (id === signedIn ? { kind: "oauth" } : undefined) } as never,
	};

	it("cards with auth-state dots and origin detail; typing keeps the catalogue", () => {
		const selector = new OAuthSelectorComponent(
			"login",
			auth,
			() => {},
			() => {},
		);
		const first = sheet(selector.describe(pickerCx)).props;
		expect(first.layout).toBe("cards");
		const row = first.items?.find(item => item.id === signedIn);
		expect(row?.dot).toBe("success");
		expect(row?.detail).toBe("Signed in · login");
		expect(first.items?.find(item => item.id !== signedIn)?.dot).toBe("muted");
		expect(first.query).toBe("");
		selector.handleInput(providers[1]!.name.slice(0, 3));
		const typed = sheet(selector.describe(pickerCx)).props;
		expect(typed.items).toBe(first.items);
		expect(typed.order?.length).toBeLessThan(providers.length);
	});

	it("activate signs in with the clicked provider; close cancels", () => {
		const log: string[] = [];
		const selector = new OAuthSelectorComponent(
			"login",
			auth,
			id => log.push(id),
			() => log.push("cancel"),
		);
		const target = providers.find(p => p.available)!.id;
		selector.handleNativeEvent(at("activate", target));
		selector.handleNativeEvent(act("close"));
		expect(log).toEqual([target, "cancel"]);
	});
});
