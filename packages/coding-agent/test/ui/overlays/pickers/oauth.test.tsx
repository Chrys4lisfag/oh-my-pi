/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { createRoot, resolveChildren, type UiNode } from "@oh-my-pi/pi-tui";
import type { TspPickerItem, TspPickerProps } from "@oh-my-pi/pi-wire";
import { OAuthSelector, type OAuthSelectorAuthSource } from "../../../../src/ui/overlays/pickers/oauth-selector";

const noop = (): void => {};

test("account management lists stored credentials, disabled providers included", () => {
	const auth: OAuthSelectorAuthSource = {
		credentials: { has: id => id === "openai-codex" },
		keys: { source: id => (id === "openai-codex" ? { kind: "oauth", concrete: true } : undefined) },
	};
	createRoot(dispose => {
		try {
			const [root] = resolveChildren(
				<OAuthSelector
					mode="manage"
					auth={auth}
					disabledProviders={["openai-codex"]}
					onSelect={noop}
					onCancel={noop}
				/>,
			)();
			const find = (node: UiNode): UiNode | undefined =>
				node.kind === "picker" ? node : node.children().map(find).find(Boolean);
			const props = find(root!)!.props() as TspPickerProps & { term: { title: string } };
			expect((props.items as readonly TspPickerItem[]).map(item => item.id)).toEqual(["openai-codex"]);
			expect(props.term.title).toBe("Select provider to manage accounts");
			expect(props.actions?.find(action => action.id === "confirm")?.label).toBe("Manage accounts");
		} finally {
			dispose();
		}
	});
});
