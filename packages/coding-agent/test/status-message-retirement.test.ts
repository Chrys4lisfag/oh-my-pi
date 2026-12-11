/**
 * Status lines (`showStatus`) coalesce back-to-back messages by replacing the
 * previously presented notice. That replacement is only visible while the
 * notice is still live transcript content: once its rows retire into native
 * terminal scrollback the terminal owns those bytes, and rewriting the block
 * renders nowhere — the status silently disappears.
 *
 * Regression: pressing the profile-cycle keybind right after a tall status block
 * (e.g. `/profiles list`) showed no message at all in terminals whose viewport
 * had already forced that block to retire.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { jsx, type UiNode } from "@oh-my-pi/pi-tui";
import { cfgProfilesActive, cfgProfilesItems } from "../src/config/profile-settings";
import type { TranscriptBlock } from "../src/ui/shell";
import { initTheme } from "../src/ui/theme/service";
import { createInteractiveModeContext, renderTranscript } from "./helpers/interactive-mode-context";
import { blockText } from "./helpers/transcript-text";

interface Harness {
	ctx: InteractiveModeContext;
	helpers: UiHelpers;
	/** Force every current transcript block into native scrollback, as viewport pressure does. */
	retireEverything(): void;
}

/** A fixture context with real {@link UiHelpers} and a terminal host that reports retired blocks. */
function createHarness(overrides: Parameters<typeof createInteractiveModeContext>[0] = {}): Harness {
	const ctx = createInteractiveModeContext(overrides);
	const retired = new Set<UiNode>();
	ctx.shell.transcript.attach({
		retired: node => retired.has(node),
		contentInHistory: node => retired.has(node),
		replayHistory: () => {},
		redescribe: () => {},
		renew: () => {},
	});
	const helpers = new UiHelpers(ctx);
	return {
		ctx,
		helpers,
		retireEverything() {
			for (const block of ctx.shell.transcript.blocks()) retired.add(block.node);
		},
	};
}

const blocks = (ctx: InteractiveModeContext): readonly TranscriptBlock[] => ctx.shell.transcript.blocks();
const transcript = (ctx: InteractiveModeContext): string => renderTranscript(ctx).join("\n");

beforeAll(() => {
	initTheme();
});

describe("showStatus retirement safety", () => {
	it("coalesces consecutive statuses while the block is still live", () => {
		const { ctx, helpers } = createHarness();

		helpers.showStatus("Profile: edu");
		helpers.showStatus("Profile: cyber");

		expect(blocks(ctx)).toHaveLength(1);
		expect(transcript(ctx)).toContain("Profile: cyber");
		expect(transcript(ctx)).not.toContain("Profile: edu");
	});

	it("presents a fresh status line once the previous one retired into history", () => {
		const { ctx, helpers, retireEverything } = createHarness();

		helpers.showStatus("Model Profiles:\n  edu\n  cyber");
		const retiredBlock = blocks(ctx)[0];
		retireEverything();
		expect(ctx.shell.transcript.retired(retiredBlock!)).toBe(true);

		helpers.showStatus("Profile: cyber");

		// A new notice is appended instead of rewriting retired bytes.
		expect(blocks(ctx)).toHaveLength(2);
		expect(blocks(ctx)[0]).toBe(retiredBlock);
		expect(blockText(retiredBlock!)).toContain("Model Profiles:");
		expect(blockText(blocks(ctx)[1]!)).toContain("Profile: cyber");
	});

	it("keeps every switch visible across repeated cycles that each retire", () => {
		const { ctx, helpers, retireEverything } = createHarness();
		const seen: string[] = [];

		for (const name of ["edu", "cyber", "nightly"]) {
			helpers.showStatus(`Profile: ${name}`);
			seen.push(blockText(blocks(ctx).at(-1)!));
			retireEverything();
		}

		expect(blocks(ctx)).toHaveLength(3);
		expect(seen[0]).toContain("Profile: edu");
		expect(seen[1]).toContain("Profile: cyber");
		expect(seen[2]).toContain("Profile: nightly");
	});

	it("does not reuse a status block that is no longer the transcript tail", () => {
		const { ctx, helpers } = createHarness();

		helpers.showStatus("Profile: edu");
		ctx.present(() => jsx("text", { text: "unrelated transcript block" }));

		helpers.showStatus("Profile: cyber");

		expect(blocks(ctx)).toHaveLength(3);
		expect(transcript(ctx)).toContain("Profile: edu");
		expect(transcript(ctx)).toContain("Profile: cyber");
	});
});

describe("profile cycle status over a real transcript", () => {
	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});

	afterEach(() => {
		resetSettingsForTest();
	});

	it("renders the switch message even when the previous status already retired", async () => {
		const settings = Settings.isolated();
		cfgProfilesItems.set(settings, {
			edu: { modelRoles: { default: "provider/edu-model" }, defaultThinkingLevel: "low" },
			cyber: { modelRoles: { default: "provider/cyber-model" }, defaultThinkingLevel: "high" },
		});
		cfgProfilesActive.set(settings, "edu");

		const showError = vi.fn();
		const { ctx, helpers, retireEverything } = createHarness({
			settings,
			showError,
			session: {
				bindSessionProfile: vi.fn(async () => true),
				resolveRoleModel: vi.fn(() => ({ id: "cyber-model", provider: "provider" }) as never),
			},
		});
		ctx.showStatus = (message, options) => helpers.showStatus(message, options);

		// A tall `/profiles list` status that has already retired to history.
		helpers.showStatus("Model Profiles:\n  edu\n  cyber");
		retireEverything();

		await new InputController(ctx).cycleModelProfile();

		expect(settings.activeProfileName()).toBe("cyber");
		expect(blocks(ctx)).toHaveLength(2);
		expect(blockText(blocks(ctx).at(-1)!)).toContain("Profile: cyber");
		expect(showError).not.toHaveBeenCalled();
	});
});
