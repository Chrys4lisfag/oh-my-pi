/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createRoot, resolveChildren, type UiNode } from "@oh-my-pi/pi-tui";
import { bubbleEvent, bubbleKey, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type { TspPickerAction, TspPickerProps } from "@oh-my-pi/pi-wire";
import { getKeybindings, KeybindingsManager, setKeybindings } from "../../../../src/config/keybindings/keybindings";
import type { SessionMessageEntry } from "../../../../src/session/session-entries";
import {
	TreeSelector,
	type TreeSelectorNode,
	type TreeSelectorProps,
	type TreeSelectorState,
} from "../../../../src/ui/overlays/pickers/tree-selector";
import { keyFromRaw, pickerSuite } from "./harness";

function userNode(id: string, parentId: string | null, text: string, timestamp: number): TreeSelectorNode {
	const entry: SessionMessageEntry = {
		type: "message",
		id,
		parentId,
		timestamp: "2026-01-01T00:00:00Z",
		message: { role: "user", content: text, timestamp },
	};
	return { entry, children: [] };
}

function build(): { roots: TreeSelectorNode[]; leaf: string } {
	let n = 0;
	const user = (text: string, parentId: string | null): TreeSelectorNode => userNode(`e${n++}`, parentId, text, n);
	const asst = (text: string, parentId: string | null): TreeSelectorNode => ({
		entry: {
			type: "message",
			id: `e${n++}`,
			parentId,
			timestamp: "2026-01-01T00:00:00Z",
			message: { role: "assistant", content: [{ type: "text", text }], timestamp: n, stopReason: "stop" },
		} as unknown as TreeSelectorNode["entry"],
		children: [],
	});
	const root = user("hello world", null);
	const a = asst("hi there 日本語 ok", root.entry.id);
	root.children.push(a);
	const b1 = user("branch one with a long long long long long long long long prompt text", a.entry.id);
	const b2 = user("branch two", a.entry.id);
	a.children.push(b1, b2);
	const c = asst("answer two", b2.entry.id);
	b2.children.push(c);
	b1.label = "mark";
	return { roots: [root], leaf: c.entry.id };
}

const noop = (): void => {};

test("the ASCII tree paints fork guides and active-path bullets", () => {
	createRoot(dispose => {
		const { roots, leaf } = build();
		try {
			const [node] = resolveChildren(
				<TreeSelector roots={roots} currentLeafId={leaf} terminalHeight={30} onSelect={noop} onCancel={noop} />,
			)();
			const theme = loadThemeSync("dark", { symbolPreset: "ascii" });
			const rows = paintNode(staticEnvironment(theme), node!, 120).rows.map(stripEscapes);
			expect(rows.find(row => row.includes("branch one"))).toContain("'- [mark] user: branch one");
			expect(rows.find(row => row.includes("branch two"))).toContain("|- * user: branch two");
		} finally {
			dispose();
		}
	});
});

test("a session thousands of entries deep opens on its newest entry", () => {
	// The rows were built recursively, one stack frame per entry: long sessions overflowed the stack.
	const depth = 20_000;
	const nodes = Array.from({ length: depth }, (_, i) => userNode(`e${i}`, i === 0 ? null : `e${i - 1}`, `prompt ${i}`, i));
	for (let i = 1; i < depth; i++) nodes[i - 1]!.children.push(nodes[i]!);
	createRoot(dispose => {
		try {
			const [node] = resolveChildren(
				<TreeSelector
					roots={[nodes[0]!]}
					currentLeafId={`e${depth - 1}`}
					terminalHeight={30}
					onSelect={noop}
					onCancel={noop}
				/>,
			)();
			const rows = paintNode(staticEnvironment(loadThemeSync("dark")), node!, 120).rows.map(stripEscapes);
			expect(rows.some(row => row.includes(`› • user: prompt ${depth - 1}`))).toBe(true);
		} finally {
			dispose();
		}
	});
});

describe("session tree message editing and deletion", () => {
	let previous = getKeybindings();
	beforeEach(() => {
		previous = getKeybindings();
		setKeybindings(KeybindingsManager.inMemory());
	});
	afterEach(() => setKeybindings(previous));

	const CTRL_G = "\x07";
	const CTRL_X = "\x18";
	const CTRL_DELETE = "\x1b[3;5~";

	function roots(): TreeSelectorNode[] {
		const root = userNode("user", null, "hello", 0);
		root.children.push({
			entry: { id: "model", parentId: "user", type: "model_change", model: "test" } as TreeSelectorNode["entry"],
			children: [],
		});
		return [root];
	}

	interface Tree {
		press(raw: string): void;
		act(id: string): void;
		select(id: string): void;
		action(id: string): TspPickerAction | undefined;
		screen(): string;
		edits: [string, TreeSelectorState][];
		deletes: [string, TreeSelectorState][];
		navigation: string[];
	}

	function withTree(
		options: Partial<TreeSelectorProps> & { edit?: boolean; remove?: boolean },
		run: (tree: Tree) => void,
	): void {
		const edits: [string, TreeSelectorState][] = [];
		const deletes: [string, TreeSelectorState][] = [];
		const navigation: string[] = [];
		const tree = roots();
		const before = JSON.stringify(tree);
		createRoot(dispose => {
			try {
				const [root] = resolveChildren(
					<TreeSelector
						roots={tree}
						currentLeafId="model"
						terminalHeight={30}
						initialFilterMode="all"
						onSelect={id => navigation.push(id)}
						onCancel={() => navigation.push("cancel")}
						onEdit={options.edit === false ? undefined : (id, state) => edits.push([id, state])}
						onDelete={options.remove ? (id, state) => deletes.push([id, state]) : undefined}
						initialSelectedEntryId={options.initialSelectedEntryId}
						initialSearchQuery={options.initialSearchQuery}
					/>,
				)();
				const find = (node: UiNode): UiNode | undefined =>
					node.kind === "picker" ? node : node.children().map(find).find(Boolean);
				const picker = find(root!)!;
				const path = pathTo([root!], picker);
				const props = () => picker.props() as TspPickerProps;
				run({
					press: raw => void bubbleKey(path, keyFromRaw(raw)),
					act: id => void bubbleEvent(path, { type: "action", key: "picker", act: id, mods: [] }),
					select: id => void bubbleEvent(path, { type: "select", key: "picker", item: id }),
					action: id => props().actions?.find(action => action.id === id),
					screen: () =>
						stripEscapes(paintNode(staticEnvironment(loadThemeSync("dark")), root!, 1000).rows.join("\n")),
					edits,
					deletes,
					navigation,
				});
			} finally {
				dispose();
			}
		});
		expect(JSON.stringify(tree)).toBe(before);
	}

	test("Ctrl+G and the native action edit the selected entry without navigating", () => {
		withTree({}, tree => {
			tree.select("user");
			tree.press(CTRL_G);
			tree.act("edit-message");
			expect(tree.edits.map(([id]) => id)).toEqual(["user", "user"]);
			expect(tree.edits[0]![1]).toEqual({ searchQuery: "", filterMode: "all" });
			expect(tree.navigation).toEqual([]);
			expect(tree.action("edit-message")).toMatchObject({ label: "Edit message", keys: ["ctrl", "g"] });
		});
	});

	test("unsupported entries go to the host unmodified", () => {
		withTree({}, tree => {
			tree.press(CTRL_G);
			expect(tree.edits.map(([id]) => id)).toEqual(["model"]);
		});
	});

	test("label editing swallows edit and delete", () => {
		withTree({ initialSelectedEntryId: "user", remove: true }, tree => {
			tree.act("label");
			tree.press(CTRL_G);
			tree.press(CTRL_DELETE);
			tree.act("edit-message");
			tree.act("delete-message");
			expect(tree.edits).toEqual([]);
			expect(tree.deletes).toEqual([]);
			expect(tree.action("edit-message")).toBeUndefined();
			expect(tree.action("delete-message")).toBeUndefined();
			expect(tree.screen()).not.toContain("delete message");
		});
	});

	test("restores search and selection, keeps plain keys for search, and reports the state", () => {
		withTree({ initialSelectedEntryId: "user", initialSearchQuery: "h" }, tree => {
			tree.press("e");
			tree.press(CTRL_G);
			expect(tree.edits).toEqual([["user", { searchQuery: "he", filterMode: "all" }]]);
		});
	});

	test("a search with no match edits and deletes nothing", () => {
		withTree({ initialSearchQuery: "unmatchablexyz", remove: true }, tree => {
			tree.press(CTRL_G);
			tree.act("edit-message");
			tree.press(CTRL_DELETE);
			tree.act("delete-message");
			expect(tree.edits).toEqual([]);
			expect(tree.deletes).toEqual([]);
		});
	});

	test("Ctrl+Delete and the native action delete the exact selected entry", () => {
		withTree({ remove: true }, tree => {
			tree.press(CTRL_DELETE);
			tree.select("user");
			tree.act("delete-message");
			expect(tree.deletes.map(([id]) => id)).toEqual(["model", "user"]);
			expect(tree.navigation).toEqual([]);
			expect(tree.action("delete-message")).toMatchObject({ label: "Delete message", keys: ["ctrl", "delete"] });
			expect(tree.screen()).toContain("delete message");
		});
	});

	test("Backspace and Delete still edit the search", () => {
		withTree({ initialSearchQuery: "hello", remove: true }, tree => {
			tree.press("\x7f");
			tree.press(CTRL_DELETE);
			expect(tree.deletes.map(([id, state]) => [id, state.searchQuery])).toEqual([["user", "hell"]]);
		});
	});

	test("remapped and unbound keys", () => {
		setKeybindings(KeybindingsManager.inMemory({ "app.editor.external": "ctrl+x", "app.message.delete": [] }));
		withTree({ initialSelectedEntryId: "user", remove: true }, tree => {
			tree.press(CTRL_G);
			tree.press(CTRL_DELETE);
			expect(tree.edits).toEqual([]);
			tree.press(CTRL_X);
			expect(tree.edits.map(([id]) => id)).toEqual(["user"]);
			expect(tree.action("edit-message")?.keys).toEqual(["ctrl", "x"]);
			expect(tree.action("delete-message")?.keys).toBeUndefined();
			expect(tree.screen()).not.toContain("delete message");
			tree.act("delete-message");
			expect(tree.deletes.map(([id]) => id)).toEqual(["user"]);
		});
	});

	test("no callbacks, no actions or hints", () => {
		withTree({ edit: false, initialSelectedEntryId: "user" }, tree => {
			tree.press(CTRL_DELETE);
			tree.act("delete-message");
			tree.act("edit-message");
			expect(tree.navigation).toEqual([]);
			expect(tree.action("edit-message")).toBeUndefined();
			expect(tree.action("delete-message")).toBeUndefined();
			expect(tree.screen()).not.toContain("edit message");
			expect(tree.screen()).not.toContain("delete message");
		});
	});
});

pickerSuite({
	dir: "overlays/tree-selector",
	mount(caseName) {
		if (caseName === "empty")
			return {
				view: () => (
					<TreeSelector roots={[]} currentLeafId={null} terminalHeight={10} onSelect={noop} onCancel={noop} />
				),
			};
		const { roots, leaf } = build();
		return {
			view: () => (
				<TreeSelector
					roots={roots}
					currentLeafId={leaf}
					terminalHeight={30}
					onSelect={noop}
					onCancel={noop}
					sessionName="My session"
				/>
			),
			// The old card's filter tabs (keypath `filter`) are the picker's tabs: a tab click is `action tab`.
			steps: {
				"native select": d =>
					void d.emit({ type: "action", key: "picker", act: "tab", value: "user-only", mods: [] }),
				"native tab": d => void d.emit({ type: "action", key: "picker", act: "tab", value: "all", mods: [] }),
			},
		};
	},
});
