import { afterEach, describe, expect, type Mock, test, vi } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ModelKind } from "@oh-my-pi/pi-catalog/types";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgCycleOrder, cfgModelPresets } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ModelHubCallbacks, ModelHubOptions } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/model-hub";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import { nativeShell } from "./helpers/native-shell";
import type { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { AUTO_THINKING } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { TempDir } from "@oh-my-pi/pi-utils";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { initTheme, setSymbolPreset } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { createModelBrowserSource } from "../src/modes/model-browser-source";
import {
	buildBrowserItems,
	buildSearchAffinity,
	buildSessionModelScope,
	modelSearchText,
	rankModelItems,
} from "../src/modes/view-model/overlays/model-browser";
import { isSeparator } from "../src/ui/overlays/pickers/model-browser-state";
import { ModelHub } from "../src/ui/overlays/pickers/model-hub";
import { ModelHubState, resetProviderAutoRefreshGuard } from "../src/ui/overlays/pickers/model-hub-state";
import { prewarmModelPicker } from "../src/ui/overlays/pickers/model-picker";
import { fuzzyRank } from "../src/utils/fuzzy";
import { type LayerTerminal, mountLayer } from "./helpers/layer-terminal";

const DOWN = "\x1b[B";
const UP = "\x1b[A";
const LEFT = "\x1b[D";
const RIGHT = "\x1b[C";
const ENTER = "\n";
const ESC = "\x1b";
const F5 = "\x1b[15~";
const ALT_RIGHT = "\x1b[1;3C";
/** What macOS terminals (ghostty, Terminal.app, iTerm) emit for Option+→. */
const OPTION_RIGHT_MAC = "\x1bf";
const CTRL_LEFT = "\x1b[1;5D";
const CTRL_RIGHT = "\x1b[1;5C";

function press(hub: LayerTerminal, ...keys: string[]): void {
	for (const key of keys) hub.handleInput(key);
}

function lines(hub: LayerTerminal, width = 220): string[] {
	return hub.render(width).map(line => stripVTControlCharacters(line));
}

/** The whole frame, ANSI-stripped and whitespace-collapsed. */
function screen(hub: LayerTerminal, width = 220): string {
	return lines(hub, width).join("\n").replace(/\s+/g, " ").trim();
}

/** The footer row (hint line or an active chip strip) of a rendered frame. */
function footer(hub: LayerTerminal, width = 220): string {
	const frame = lines(hub, width);
	return frame[frame.length - 2] ?? "";
}

function rowWith(hub: LayerTerminal, needle: string): string {
	return lines(hub).find(line => line.includes(needle)) ?? "";
}

function expectText(text: string, has: readonly string[], lacks: readonly string[] = []): void {
	for (const fragment of has) expect(text).toContain(fragment);
	for (const fragment of lacks) expect(text).not.toContain(fragment);
}

function bundled(provider: string, id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected bundled model ${provider}/${id}`);
	return model;
}

function makeModel(provider: string, id: string, kind?: Model["kind"]): Model {
	return buildModel({
		id,
		name: id,
		api: kind === "image" ? "openai-images" : "ollama-chat",
		...(kind ? { kind } : {}),
		provider,
		baseUrl: "https://example.com",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 1024,
	});
}

const CHAT = makeModel("test", "chat-model");
const IMAGE = makeModel("test", "image-model", "image");
const STT = makeModel("local", "fluid-speech-pro", "stt");
const HAIKU = makeModel("test", "claude-haiku-4.5");
const MODEL_A = makeModel("test", "model-a");
const MODEL_B = makeModel("test", "model-b");
const MODEL_C = makeModel("test", "model-c");
const PROV_A = makeModel("prov-a", "model-a");
const PROV_B = makeModel("prov-b", "model-b");
const GPT_55 = bundled("openai", "gpt-5.5");
const GPT_56 = bundled("openai", "gpt-5.6");

interface RegistryOverrides {
	refreshIfStale?: () => Promise<boolean>;
	awaitBackgroundRefresh?: () => Promise<void>;
	refreshProvider?: ModelRegistry["refreshProvider"];
	getAvailable?: (kind?: ModelKind | "all") => Model[];
	getAll?: () => Model[];
	getDiscoverableProviders?: () => string[];
	getProviderDiscoveryState?: (providerId: string) => unknown;
	onModelsUpdated?: (listener: () => void) => () => void;
	find?: (provider: string, id: string) => Model | undefined;
	hasAuth?: (providerId: string) => boolean;
}

function makeRegistry(models: () => Model[], overrides: RegistryOverrides = {}): ModelRegistry {
	const getAll = overrides.getAll ?? models;
	return {
		refreshIfStale: overrides.refreshIfStale ?? (async () => false),
		refreshProvider: overrides.refreshProvider ?? (async () => {}),
		awaitBackgroundRefresh: overrides.awaitBackgroundRefresh ?? (async () => {}),
		getError: () => undefined,
		getAvailable: overrides.getAvailable ?? models,
		getAll,
		// Mirrors the production lookup's case-insensitivity.
		find:
			overrides.find ??
			((provider: string, id: string) =>
				getAll().find(
					model =>
						model.provider.toLowerCase() === provider.toLowerCase() &&
						model.id.toLowerCase() === id.toLowerCase(),
				)),
		getDiscoverableProviders: overrides.getDiscoverableProviders ?? (() => []),
		getProviderDiscoveryState: overrides.getProviderDiscoveryState ?? (() => undefined),
		onModelsUpdated: overrides.onModelsUpdated ?? (() => () => {}),
		authStorage: {
			keys: {
				source: (providerId: string) =>
					overrides.hasAuth?.(providerId) ? { kind: "api_key", concrete: true } : undefined,
			},
		},
	} as unknown as ModelRegistry;
}

type AssignMock = Mock<ModelHubCallbacks["onAssign"]>;

interface HubOptions {
	scoped?: boolean;
	/** A settings instance, or overrides for a fresh isolated one. */
	settings?: Settings | Record<string, unknown>;
	/** Session provider restrictions layered over the global disabled list. */
	forbiddenProviders?: () => readonly string[];
	registry?: RegistryOverrides;
	/** A shared registry (overrides `registry`): hubs reopened over it keep its refresh guards. */
	registryInstance?: ModelRegistry;
	hub?: ModelHubOptions;
	callbacks?: Partial<ModelHubCallbacks>;
	terminalRows?: number;
}

const openHubs: LayerTerminal[] = [];

function createHub(models: Model[] | (() => Model[]), options: HubOptions = {}) {
	const modelsFn = typeof models === "function" ? models : () => models;
	const settings = options.settings instanceof Settings ? options.settings : Settings.isolated(options.settings);
	const rows = options.terminalRows ?? 40;
	const onAssign: AssignMock = vi.fn();
	const onUnassign = vi.fn<ModelHubCallbacks["onUnassign"]>();
	const onLoginRequest = vi.fn<(providerId: string) => void>();
	const onCancel = vi.fn<() => void>();
	// Mirror the controller: persist chain edits so the hub's re-read sees them.
	const onFallbackChainChange = vi.fn((role: string, chain: string[], previousRole?: string) => {
		const chains = { ...cfgRetryFallbackChains.get(settings) };
		if (previousRole !== undefined && previousRole !== role) delete chains[previousRole];
		if (chain.length === 0) delete chains[role];
		else chains[role] = chain;
		cfgRetryFallbackChains.override(settings, chains);
	});
	const callbacks: ModelHubCallbacks = {
		onAssign,
		onUnassign,
		onLoginRequest,
		onCancel,
		onFallbackChainChange,
		...options.callbacks,
	};
	const hub = mountLayer(
		() =>
			ModelHub({
				source: createModelBrowserSource(settings, undefined, options.forbiddenProviders),
				registry: options.registryInstance ?? makeRegistry(modelsFn, options.registry),
				scopedModels: options.scoped ? modelsFn().map(model => ({ model })) : [],
				callbacks,
				options: options.hub,
				terminalRows: () => rows,
			}),
		{ columns: 120, rows },
	);
	openHubs.push(hub);
	return { hub, onAssign, onUnassign, onLoginRequest, onCancel, onFallbackChainChange };
}

function assignment(onAssign: AssignMock, index = 0) {
	const [model, role, thinking, selector, scope] = onAssign.mock.calls[index] ?? [];
	return { model, role, thinking, selector, scope };
}

/** The frame ANSI-stripped and whitespace-collapsed. */
function normalize(frame: readonly string[]): string {
	return stripVTControlCharacters(frame.join("\n")).replace(/\s+/g, " ").trim();
}

/** The footer row (hint line or an active chip strip) of a rendered frame. */
function footerLine(frame: readonly string[]): string {
	return stripVTControlCharacters(frame[frame.length - 2] ?? "");
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error("Timed out waiting for model hub condition");
		await Bun.sleep(10);
	}
}

function enterRolesView(hub: LayerTerminal): void {
	hub.handleInput(UP); // All models → Roles
	hub.handleInput("\n"); // dive into the rows
}

describe("ModelHub", () => {
	afterEach(() => {
		vi.useRealTimers();
		resetProviderAutoRefreshGuard();
		for (const hub of openHubs.splice(0)) hub.dispose();
	});

	test("scoped browser ranking and catalog-wide provider counts match independent searches on every edit", () => {
		const models = [makeModel("demo", "axxxbc"), makeModel("demo", "abc"), makeModel("other", "abc")];
		const source = createModelBrowserSource(Settings.isolated({}));
		const items = buildBrowserItems(models);
		const state = new ModelHubState(
			source,
			makeRegistry(() => models),
			models.map(model => ({ model })),
			{ onAssign: vi.fn(), onUnassign: vi.fn(), onCancel: vi.fn() },
			{ initialProviderId: "demo" },
		);
		try {
			for (const query of ["ab", "abc", "ab", "de/abc", "free"]) {
				state.browser.editQuery({ text: query, cursor: query.length });
				const counts = new Map<string, number>();
				for (const { item } of fuzzyRank(items, query, modelSearchText)) {
					counts.set(item.provider, (counts.get(item.provider) ?? 0) + 1);
				}
				expect(state.searchCounts).toEqual(counts);
				const provider = state.activeEntry().providerId;
				const ranked = rankModelItems(
					query,
					items.filter(item => !provider || item.provider === provider),
					{ roles: {}, mruOrder: [], affinity: buildSearchAffinity(source.modelProviderOrder, {}, []) },
				);
				expect(state.browser.visible.flatMap(row => (isSeparator(row) ? [] : [row.selector]))).toEqual(
					ranked.map(item => item.selector),
				);
			}
		} finally {
			state.dispose();
		}
	});

	test("a native /model role action changes the quick-switch cycle in isolated settings", async () => {
		await using ui = await nativeShell();
		const settings = Settings.isolated();
		const model = makeModel("ollama", "local");
		const ctx = {
			shell: ui.shell,
			session: {
				model,
				modelRegistry: makeRegistry(() => [model]),
				scopedModels: [{ model }],
				effectiveServiceTier: () => undefined,
				getForbiddenProviders: () => [],
				refreshScopedModels: async () => {},
			},
			settings,
			showStatus: () => {},
			showError: (message: string) => {
				throw new Error(message);
			},
		} as unknown as InteractiveModeContext;
		new SelectorController(ctx).showModelSelector();
		const picker = ui.node("picker");
		const shown = (): TspPickerProps => ui.node("picker").p;
		const roles = shown().scopes!.find(scope => scope.id === "roles")!;
		ui.send({ ev: "action", sf: ui.sf, id: picker.id, act: "scope", value: roles.id });
		const slow = shown().items!.find(item => item.id === "role:slow")!;
		ui.send({ ev: "select", sf: ui.sf, id: picker.id, item: slow.id });
		expect(shown().selected).toBe(slow.id);
		const leave = shown().actions!.find(action => action.label === "Leave cycle")!;
		const before = [...cfgCycleOrder.get(settings)];
		expect(before).toContain("slow");
		ui.send({ ev: "action", sf: ui.sf, id: picker.id, act: leave.id });
		expect(cfgCycleOrder.get(settings)).toEqual(before.filter(role => role !== "slow"));
		expect(shown().actions!.some(action => action.label === "Add to cycle")).toBe(true);
	});

	describe("frontier chart in the native preview", () => {
		const scored = (provider: string, id: string, int: number, price: number): Model => ({
			...makeModel(provider, id),
			int,
			cost: { input: price, output: price, cacheRead: 0, cacheWrite: 0 },
		});
		/** The hub over `models` in a native shell `cols` wide, `prov/smart-one` holding the default role. */
		const open = async (models: Model[], cols: number) => {
			const ui = await nativeShell(undefined, { cols });
			const ctx = {
				shell: ui.shell,
				session: {
					model: models[0],
					modelRegistry: makeRegistry(() => models),
					scopedModels: [],
					effectiveServiceTier: () => undefined,
					getForbiddenProviders: () => [],
					refreshScopedModels: async () => {},
				},
				settings: Settings.isolated({ modelRoles: { default: "prov/smart-one" } }),
				showStatus: () => {},
				showError: (message: string) => {
					throw new Error(message);
				},
			} as unknown as InteractiveModeContext;
			new SelectorController(ctx).showModelSelector();
			return ui;
		};
		const pair = (provider: string) => [scored(provider, "smart-one", 60, 3), scored(provider, "cheap-one", 30, 0.2)];

		test("a wide terminal leads All models' preview with the chart, the role holder in the Assigned group", async () => {
			await using ui = await open(pair("prov"), 160);
			const points = ui.node("chart").p.points as { id: string; group?: string }[];
			expect(points.find(point => point.id === "prov/smart-one")?.group).toBe("Assigned");
			// Another scope (a provider) shows the model facts alone.
			const picker = ui.node("picker");
			const provider = (picker.p as TspPickerProps).scopes!.find(scope => scope.id === "provider:prov")!;
			ui.send({ ev: "action", sf: ui.sf, id: picker.id, act: "scope", value: provider.id });
			expect((ui.node("picker").p as TspPickerProps).scope).toBe("provider:prov");
			expect(() => ui.node("chart")).toThrow("No chart");
		});

		test("a narrow terminal leaves the chart out", async () => {
			await using ui = await open(pair("prov"), 100);
			ui.node("picker"); // The hub is up, so the missing chart is the width gate, not a closed hub.
			expect(() => ui.node("chart")).toThrow("No chart");
		});

		test("clicking a point whose preferred route the query hides selects the model's listed route", async () => {
			await using ui = await open([...pair("prov"), ...pair("prov-b")], 160);
			ui.type("prov-b");
			const chart = ui.node("chart");
			const picker = ui.node("picker");
			const order = (picker.p as TspPickerProps).order!;
			const other = order.find(id => typeof id === "string" && id !== "prov-b/smart-one") as string;
			ui.send({ ev: "select", sf: ui.sf, id: picker.id, item: other });
			expect(ui.node("picker").p.selected).toBe(other);
			const point = (chart.p.points as { id: string }[]).find(p => p.id.endsWith("/smart-one"))!;
			expect(point.id).toBe("prov/smart-one");
			ui.send({ ev: "select", sf: ui.sf, id: chart.id, item: point.id });
			expect(ui.node("picker").p.selected).toBe("prov-b/smart-one");
		});
	});

	test("phone-sized widths keep scopes visible and shrink a wide provider sidebar so model rows stay readable", () => {
		const { hub } = createHub([makeModel("github-copilot-enterprise", "phone-model")]);
		const frame = lines(hub, 36);
		expectText(frame.join("\n"), ["Models", "All models"]);
		expect(frame[0]).toStartWith("╭─ Models ───────────┬");
		// Body row (not the sidebar's "● github-…" entry) keeps the provider-qualified name.
		expect(frame.some(line => /│ {2,}github-/.test(line))).toBe(true);
	});

	describe("role chips and roles view", () => {
		test("a prewarmed chat picker opens the hub without resolving roles again or hiding kind runners", async () => {
			const settings = Settings.isolated({ modelRoles: { image: "test/image-model" } });
			const registry = Object.assign(
				makeRegistry(() => [CHAT, IMAGE]),
				{ prewarmCatalog: () => undefined },
			);
			await prewarmModelPicker({ source: createModelBrowserSource(settings), registry, scopedModels: [CHAT] });

			const source = createModelBrowserSource(settings);
			const resolve = vi.spyOn(source, "resolveRoleValue");
			const hub = new ModelHubState(source, registry, [{ model: CHAT }], {
				onAssign: () => {},
				onUnassign: () => {},
				onCancel: () => {},
			});
			try {
				expect(hub.roles.image?.model).toBe(IMAGE);
				expect(hub.availableItems.map(item => item.model)).toContain(IMAGE);
				expect(buildSessionModelScope(source, registry, [CHAT]).items.map(item => item.model)).toEqual([CHAT]);
				expect(resolve).not.toHaveBeenCalled();
			} finally {
				hub.dispose();
			}
		});

		test("separates chat and kind roles and filters role tabs", () => {
			const settings = { modelRoles: { default: "test/chat-model", image: "test/image-model" } };
			const { hub } = createHub([CHAT, IMAGE], { scoped: true, settings });
			press(hub, UP);
			const frame = lines(hub);
			const chatIndex = frame.findIndex(line => line.includes("DEFAULT"));
			const kindIndex = frame.findIndex(line => line.includes("IMAGE"));
			expect(chatIndex).toBeGreaterThan(-1);
			expect(kindIndex).toBeGreaterThan(chatIndex);
			expect(frame.slice(chatIndex + 1, kindIndex).some(line => line.includes("─"))).toBe(true);

			press(hub, ALT_RIGHT);
			expectText(screen(hub), ["DEFAULT"], ["IMAGE"]);
			press(hub, OPTION_RIGHT_MAC);
			expectText(screen(hub), ["IMAGE"], ["DEFAULT"]);
		});

		test.each([
			["role assignment", [UP, ALT_RIGHT, ALT_RIGHT, ENTER, ENTER], "Assigning IMAGE", "image-model", "chat-model"],
			["role fallback", [UP, ENTER, "f"], "Adding fallback for", "chat-model", "image-model"],
			// Strip for chat-model → retry-fallback → fallbacks:test/*.
			[
				"keyed fallback",
				[..."chat-model", ENTER, LEFT, LEFT, ENTER],
				"fallback for test/*",
				"chat-model",
				"image-model",
			],
			["browser kind tab", [ALT_RIGHT, ALT_RIGHT, ALT_RIGHT], "Kind:", "image-model", "chat-model"],
		])("%s lists only the accepted model kinds", (_flow, keys, header, shown, hidden) => {
			const { hub } = createHub([CHAT, IMAGE], { scoped: true });
			press(hub, ...keys);
			expectText(screen(hub), [header, shown], [hidden]);
		});

		test("a chat-only --models scope keeps non-chat runners and their role assignments (#14016)", () => {
			const judge = makeModel("openrouter", "~typesafe/jev-latest", "judge");
			const { hub } = createHub([CHAT], {
				scoped: true,
				settings: { modelRoles: { judge: "openrouter/~typesafe/jev-latest" } },
				registry: { getAvailable: kind => (kind === "all" ? [CHAT, judge] : [CHAT]) },
			});
			press(hub, UP, OPTION_RIGHT_MAC, OPTION_RIGHT_MAC); // Roles → kind roles tab.
			expect(rowWith(hub, "JUDGE")).toContain("~typesafe/jev-latest");
			press(hub, DOWN, ..."jev"); // Roles → All models, then search.
			expectText(screen(hub), ["● judge"], ["No matching models"]);
		});

		test("tags the selected model's roles in the detail line, including custom roles", () => {
			const model = bundled("anthropic", "claude-sonnet-4-5");
			const selector = `${model.provider}/${model.id}`;
			const settings = {
				cycleOrder: ["smol", "custom-fast", "default"],
				modelRoles: { default: selector, "custom-fast": `${selector}:low`, smol: selector },
			};
			const { hub } = createHub([model], { scoped: true, settings });
			// Explicit :low suffix surfaces as the low thinking glyph (◔) on the chip.
			expectText(screen(hub), ["● default", "● custom-fast", "◔", "● smol"]);
		});

		test("list rows carry no role chips; only the selected model's detail line is tagged", () => {
			const { hub } = createHub([makeModel("test", "gpt-5.1-codex"), HAIKU], { scoped: true });
			// Auto-selection tags smol → haiku and slow → codex; with row chips both would appear.
			const rendered = screen(hub);
			expect(["○ smol", "○ slow"].filter(chip => rendered.includes(chip))).toHaveLength(1);
			expect(rendered).not.toContain("● smol");
		});

		test("roles view reflects auto thinking from defaultThinkingLevel and :auto suffixes", () => {
			const settings = {
				defaultThinkingLevel: AUTO_THINKING,
				modelRoles: { default: "openai/gpt-5.5", smol: "openai/gpt-5.5:auto" },
			};
			const { hub } = createHub([GPT_55], { scoped: true, settings });
			press(hub, UP);
			expectText(rowWith(hub, "DEFAULT"), ["auto"], ["inherit"]);
			expect(rowWith(hub, "SMOL")).toContain("auto");
		});

		test("thinking-only edits preserve the model and scope from the persisted role layer", () => {
			const settings = Settings.isolated({ modelRoleStorage: "project" });
			settings.setModelRole("default", "openai/gpt-5.5");
			settings.overrideModelRoles({ default: "openai/gpt-5.6" });
			const { hub, onAssign } = createHub([GPT_55, GPT_56], { scoped: true, settings });
			press(hub, UP, ENTER, "t", RIGHT, ENTER); // DEFAULT row: thinking inherit → off.
			expect(assignment(onAssign)).toMatchObject({ model: GPT_55, role: "default", scope: "global" });
		});

		test("on a model preset, thinking-only edits keep the session's model and pick no scope", () => {
			const settings = Settings.isolated({ modelRoleStorage: "project" });
			settings.setModelRole("default", "openai/gpt-5.5");
			cfgModelPresets.setEntry(settings, "p", { modelRoles: { default: "openai/gpt-5.6" } });
			settings.setSessionModelPreset({ preset: "p" });
			const { hub, onAssign } = createHub([GPT_55, GPT_56], { scoped: true, settings });
			press(hub, UP, ENTER, "t", RIGHT, ENTER); // DEFAULT row: thinking inherit → off.
			expect(assignment(onAssign)).toMatchObject({ model: GPT_56, role: "default", scope: undefined });
		});

		test("x clears a configured role back to auto-selection", () => {
			const settings = Settings.isolated({ modelRoles: { smol: "test/model-a" } });
			// Emulate the controller: clearing deletes the persisted role.
			const onUnassign = (role: string) => settings.setModelRole(role, undefined);
			const { hub } = createHub([MODEL_A], { scoped: true, settings, callbacks: { onUnassign } });
			press(hub, UP, ENTER, DOWN, "x"); // Roles rows: default → smol, clear.
			expect(settings.getModelRole("smol")).toBeUndefined();
			// No auto candidate resolves for this synthetic model, so the row reads as unassigned.
			expectText(rowWith(hub, "SMOL"), ["—"], ["model-a"]);
		});
	});

	describe("sidebar navigation", () => {
		test("Roles is a preview: arrows keep hopping and typing switches to All models", () => {
			const { hub } = createHub([PROV_A]);
			press(hub, UP);
			expect(screen(hub)).not.toContain("All available models");
			press(hub, DOWN); // continues to All models — not a role row
			expect(screen(hub)).toContain("All available models");
			press(hub, UP, "t");
			expect(screen(hub)).toContain("All available models");
		});

		test("while searching, the hop skips Roles and providers without matches", () => {
			const { hub } = createHub([makeModel("openrouter", "z-ai/glm-5.2"), makeModel("custom-provider", "other")]);
			press(hub, ..."z-ai", LEFT, DOWN); // sidebar focus; DOWN skips custom-provider (0 matches)
			expect(screen(hub)).toContain("OpenRouter ·");
			press(hub, UP, UP); // back to All models, then past Roles, wrapping to the last provider with matches
			expect(screen(hub)).toContain("OpenRouter ·");
		});

		test("keeps focus on a surviving provider when the focused entry vanishes on refresh", async () => {
			vi.useFakeTimers();
			// A keyless discoverable local endpoint starts visible ("empty"), then its on-focus
			// refresh finds it unreachable and it flips to hidden, vanishing from the list.
			let localStatus = "empty";
			const { hub } = createHub([makeModel("alpha", "m"), makeModel("beta", "m"), makeModel("gamma", "m")], {
				registry: {
					getDiscoverableProviders: () => ["delta-local"],
					getProviderDiscoveryState: id =>
						id === "delta-local" ? { optional: true, status: localStatus } : undefined,
					refreshProvider: async id => {
						if (id === "delta-local") localStatus = "unavailable";
					},
				},
			});
			press(hub, DOWN, DOWN, DOWN); // all → alpha → beta → delta-local
			expect(screen(hub)).toContain("delta-local ·");
			vi.advanceTimersByTime(200);
			await Promise.resolve();
			await Promise.resolve();
			vi.advanceTimersByTime(250);
			// Focus lands on the neighbouring provider, not back on "All models".
			expectText(screen(hub), ["gamma ·"], ["All available models"]);
		});

		test("wheel over the sidebar never changes the active scope or schedules refreshes", () => {
			vi.useFakeTimers();
			const refreshProvider = vi.fn(async () => {});
			const { hub } = createHub([PROV_A, PROV_B], { registry: { refreshProvider } });
			for (const report of ["\x1b[<65;3;10M", "\x1b[<65;3;10M", "\x1b[<64;3;10M"]) {
				press(hub, report); // SGR wheel down/up at column 3 (the sidebar)
				expect(screen(hub)).toContain("All available models");
			}
			vi.advanceTimersByTime(200); // past the 120ms provider-refresh debounce
			expect(refreshProvider).not.toHaveBeenCalled();
		});
	});

	describe("discoverable providers", () => {
		function discoveryState(provider: string, status: string, optional = true): Record<string, unknown> {
			return { provider, status, optional, stale: false, models: [] };
		}

		/** Hub whose registry exposes one discoverable provider, `lm-studio`. */
		function localHub(models: Model[] | (() => Model[]), registry: RegistryOverrides) {
			return createHub(models, { registry: { getDiscoverableProviders: () => ["lm-studio"], ...registry } });
		}

		/** Flush the constructor's freshness-check promise chain and any re-probes. */
		async function settle(): Promise<void> {
			for (let i = 0; i < 5; i++) await Bun.sleep(0);
		}

		// Optional (implicit) locals hide while idle/unavailable; explicitly configured, authed,
		// reachable-but-empty, and never-probed (fail open) providers stay visible.
		test.each([
			{ name: "idle implicit local", status: "idle", visible: false },
			{ name: "unreachable implicit local", status: "unavailable", visible: false },
			{ name: "reachable local serving zero models", status: "empty", visible: true },
			{ name: "explicitly configured unreachable provider", status: "unavailable", optional: false, visible: true },
			{ name: "unreachable local with stored auth", status: "unavailable", auth: true, visible: true },
			{ name: "provider with unknown discovery state", status: undefined, visible: true },
		])("$name visible: $visible", async ({ status, optional, auth, visible }) => {
			const { hub } = localHub([PROV_A], {
				getProviderDiscoveryState: id => (status ? discoveryState(id, status, optional) : undefined),
				hasAuth: id => auth === true && id === "lm-studio",
			});
			await settle();
			expect(screen(hub)).toContain("prov-a");
			expect(screen(hub).includes("LM Studio")).toBe(visible);
		});

		test.each([true, false])("open-time refresh re-probes a hidden local once (up: %p)", async up => {
			let serving = false;
			const refreshIfStale = vi.fn(async () => {
				serving = up;
				return true;
			});
			const { hub } = localHub(() => [PROV_A, ...(serving ? [makeModel("lm-studio", "local-model")] : [])], {
				getProviderDiscoveryState: id => discoveryState(id, serving ? "ok" : "unavailable"),
				refreshIfStale,
			});
			await settle();
			expect(refreshIfStale).toHaveBeenCalledTimes(1);
			expect(screen(hub).includes("LM Studio")).toBe(up);
			expect(screen(hub).includes("local-model")).toBe(up);
		});

		test.each([
			{
				name: "discovery succeeds with zero models",
				state: { status: "empty" },
				hints: ["Discovery succeeded but returned 0 models", "/models returns { data: [{ id }] }"],
			},
			{
				name: "the discovery endpoint returns 404",
				state: { status: "unavailable", error: "HTTP 404 from http://192.168.5.3:8085/v1/models" },
				hints: ["http://192.168.5.3:8085/v1/models returned 404", "baseUrl"],
			},
		])("shows a provider-tab hint when $name", async ({ state, hints }) => {
			const { hub } = localHub([], {
				getProviderDiscoveryState: id => ({ ...discoveryState(id, "", false), ...state }),
			});
			await Bun.sleep(0);
			press(hub, DOWN); // All models → the sole provider entry.
			await Bun.sleep(0);
			expectText(screen(hub, 200), hints);
		});
	});

	describe("quick-switch cycle, custom roles, and presets", () => {
		test("c toggles cycle membership, [ reorders, and the preview tracks the order", () => {
			const settings = Settings.isolated({});
			const onCycleOrderChange = vi.fn((order: string[]) => cfgCycleOrder.set(settings, order));
			const { hub } = createHub([MODEL_A], { scoped: true, settings, callbacks: { onCycleOrderChange } });
			// Default cycle is [smol, default, slow]; cursor on DEFAULT: remove, re-append, move earlier.
			press(hub, UP, ENTER, "c", "c", "[");
			expect(onCycleOrderChange.mock.calls).toEqual([
				[["smol", "slow"]],
				[["smol", "slow", "default"]],
				[["smol", "default", "slow"]],
			]);
			expect(rowWith(hub, "cycle:")).toMatch(/smol.*default.*slow/);
		});

		test("the + New role row names a custom role and lands the arrows on the model rows to assign it", () => {
			const { hub, onAssign } = createHub([MODEL_A, MODEL_B], { scoped: true });
			press(hub, UP, ENTER, UP, UP, ENTER); // wrap past "+ New fallback…" and the divider to "+ New role…"
			expect(footer(hub)).toContain("New role name:");
			press(hub, ..."reviewer", ENTER);
			expect(screen(hub)).toContain("Assigning reviewer");
			press(hub, DOWN, ENTER); // DOWN moves through the models, not the sidebar
			expect(onAssign).toHaveBeenCalledTimes(1);
			expect(assignment(onAssign)).toMatchObject({ role: "reviewer", selector: "test/model-b" });
		});

		test("a refused role name keeps the prompt open and says why until the name is edited", () => {
			const { hub } = createHub([MODEL_A], { scoped: true });
			press(hub, UP, ENTER, UP, UP, ENTER);
			const steps: [string[], string][] = [
				[[..."Taste Advisor", ENTER], "No spaces"],
				[[..."\x7f".repeat(13), ..."default", ENTER], 'Role "default" already exists'],
				[[..."\x7f".repeat(7), ..."1abc", ENTER], "Start with a letter"],
				[[..."\x7f".repeat(4), ..."a.b", ENTER], "Use only letters, digits, - and _"],
				[[..."\x7f".repeat(3), ENTER], "Enter a name"],
				[["x"], "letters, digits, - and _"],
			];
			for (const [keys, notice] of steps) {
				press(hub, ...keys);
				expectText(footer(hub), ["New role name:", notice]);
			}
			expect(screen(hub)).not.toContain("Assigning");
		});

		test("s saves the current setup as a named model preset", () => {
			const onSavePreset = vi.fn();
			const { hub } = createHub([MODEL_A], { scoped: true, callbacks: { onSavePreset } });
			press(hub, UP, ENTER);
			expect(footer(hub)).toContain("save preset");
			press(hub, "s");
			expect(footer(hub)).toContain("Preset name:");
			press(hub, ..."work-setup", ENTER);
			expect(onSavePreset.mock.calls).toEqual([["work-setup"]]);

			press(hub, "s", ..."1bad", ENTER); // invalid name keeps the prompt open
			expect(onSavePreset).toHaveBeenCalledTimes(1);
			expect(footer(hub)).toContain("Preset name:");

			const { hub: bareHub } = createHub([MODEL_A], { scoped: true });
			press(bareHub, UP, ENTER);
			expect(footer(bareHub)).not.toContain("save preset");
			press(bareHub, "s");
			expect(footer(bareHub)).not.toContain("Preset name:");
		});

		test("ctrl+←/→ and p/P switch between saved model presets from the Roles view", () => {
			const settings = Settings.isolated();
			const presets: Record<string, string> = { alpha: "test/model-a", beta: "test/model-b", gamma: "test/model-c" };
			for (const name in presets) {
				cfgModelPresets.setEntry(settings, name, { modelRoles: { default: presets[name] } });
			}
			settings.setSessionModelPreset({ preset: "alpha" });
			// Mirror the controller: applying a preset puts the session on it; "beta" is refused and changes nothing.
			const onSwitchPreset = vi.fn((name: string) => {
				if (name !== "beta") settings.setSessionModelPreset({ preset: name });
			});
			const { hub } = createHub([MODEL_A, MODEL_B, MODEL_C], {
				scoped: true,
				settings,
				callbacks: { onSwitchPreset },
			});
			press(hub, UP);
			expect(screen(hub)).toContain("Preset: alpha");
			// [keys, preset requested, preset shown]: the refused beta keeps alpha; the ends wrap; the
			// p/P letter twins (macOS reserves ctrl+←/→) work on the role rows.
			const steps: [string[], string, string][] = [
				[[CTRL_RIGHT], "beta", "alpha"],
				[[CTRL_RIGHT], "gamma", "gamma"],
				[[CTRL_RIGHT], "alpha", "alpha"],
				[[CTRL_LEFT], "gamma", "gamma"],
				[[ENTER, "p"], "alpha", "alpha"],
				[["P"], "gamma", "gamma"],
			];
			for (const [keys, requested, shown] of steps) {
				press(hub, ...keys);
				expect(onSwitchPreset).toHaveBeenLastCalledWith(requested);
				expect(screen(hub)).toContain(`Preset: ${shown}`);
			}
			expect(settings.getModelRole("default")).toBe("test/model-c");
			// Outside the Roles view the keys never switch presets.
			press(hub, LEFT, DOWN, CTRL_RIGHT);
			expect(onSwitchPreset).toHaveBeenCalledTimes(6);
		});
	});

	describe("assignment strips", () => {
		test("Enter opens the role strip; assigning fires onAssign and opens the thinking strip", () => {
			const { hub, onAssign } = createHub([GPT_55], { scoped: true });
			press(hub, ENTER, ENTER); // sidebar → model list → strip
			expectText(footer(hub), ["default", "retry-fallback"], ["project default", "global default"]);
			press(hub, ENTER); // assign to default (first chip)
			expect(onAssign.mock.calls).toEqual([[GPT_55, "default", ThinkingLevel.Inherit, "openai/gpt-5.5", "global"]]);
		});

		// After assigning the first chip, the thinking strip follows the model's real ladder: no invented
		// max tier, a reasoner without an effort dial still gets the always-on levels, and a model with
		// no reasoning surface (STT: first chip dictation) completes without a strip (#13111).
		test.each([
			[GPT_55, ["inherit", "xhigh"], ["max"]],
			[GPT_56, ["xhigh", "max"], ["persistent"]],
			[bundled("openai-codex", "gpt-6.3-astra"), ["max", "persistent"], ["ultra"]],
			[bundled("xai", "grok-code-fast-1"), ["inherit", "off", "auto"], ["high"]],
			[STT, [], ["inherit", "auto"]],
		])("thinking strip for %#  follows the model's ladder", (model, shown, hidden) => {
			const { hub, onAssign } = createHub([model], { scoped: true });
			press(hub, ENTER, ENTER, ENTER);
			expect(assignment(onAssign)).toMatchObject({ model, thinking: ThinkingLevel.Inherit });
			expectText(footer(hub), shown, hidden);
		});

		// #21016: the strip resolved level glyphs from the unicode table, ignoring the theme's preset.
		test("thinking strip chips draw the theme's symbol preset", async () => {
			const previous = currentTheme().symbols.preset;
			initTheme({ symbolPreset: "ascii" });
			try {
				const { hub } = createHub([GPT_56], { scoped: true });
				press(hub, ENTER, ENTER, ENTER);
				expectText(footer(hub), ["[med] medium", "[high] high"], ["◑"]);
			} finally {
				await setSymbolPreset(previous);
			}
		});

		test("t and its hint stay inert on a role row whose model cannot reason", () => {
			const settings = { modelRoles: { dictation: "local/fluid-speech-pro" } };
			const { hub } = createHub([STT], { scoped: true, settings });
			press(hub, UP, ENTER);
			for (let step = 0; step < 20 && !rowWith(hub, "❯").includes("DICTATION"); step++) press(hub, DOWN);
			expect(rowWith(hub, "❯")).toContain("DICTATION");
			expect(footer(hub)).not.toContain("t thinking");
			press(hub, "t");
			expect(footer(hub)).not.toContain("inherit");
		});

		// Accepted: the thinking strip opens and confirming its preselected level does not recommit.
		// Rejected: no thinking controls open.
		test.each([true, false])("awaits an async default assignment (accepted: %p)", async accepted => {
			const pending = Promise.withResolvers<boolean>();
			const onAssign = vi.fn(() => pending.promise);
			const { hub } = createHub([GPT_55], { scoped: true, callbacks: { onAssign } });
			press(hub, ENTER, ENTER, ENTER);
			expect(screen(hub)).toContain("Applying model");
			press(hub, ENTER); // A repeated Enter while persistence is pending is ignored.
			expect(onAssign).toHaveBeenCalledTimes(1);
			pending.resolve(accepted);
			await pending.promise;
			await Promise.resolve();
			expect(footer(hub).includes("inherit")).toBe(accepted);
			press(hub, ENTER);
			expect(onAssign).toHaveBeenCalledTimes(1);
		});

		test("hides thinking chips while a changed level is being applied", async () => {
			const thinking = Promise.withResolvers<boolean>();
			let assignments = 0;
			const onAssign = vi.fn(() => (++assignments === 1 ? true : thinking.promise));
			const { hub } = createHub([GPT_55], { scoped: true, callbacks: { onAssign } });
			press(hub, ENTER, ENTER, ENTER, RIGHT, ENTER); // assign, then inherit → off
			expect(screen(hub)).toContain("Applying model");
			expect(footer(hub)).not.toContain("inherit");
			thinking.resolve(true);
			await thinking.promise;
			await Promise.resolve();
			expect(onAssign).toHaveBeenCalledTimes(2);
		});

		// Project-storage strip chips in order; claude-haiku auto-selects smol.
		const SCOPED_CHIPS = [
			["default", "project"],
			["default", "global"],
			["smol", "project"],
			["smol", "global"],
		] as const;

		test("project storage exposes project and global role chips, including auto-selected roles", () => {
			// Nothing is stored, so every chip assigns.
			const settings = Settings.isolated({ modelRoleStorage: "project" });
			for (const [index, [role, scope]] of SCOPED_CHIPS.slice(0, 3).entries()) {
				const { hub, onAssign, onUnassign } = createHub([HAIKU], { scoped: true, settings });
				expect(screen(hub)).toContain("○ smol");
				press(hub, ENTER, ENTER);
				expectText(footer(hub), ["project default", "global default"]);
				press(hub, ...Array<string>(index).fill(DOWN), ENTER);
				expect(assignment(onAssign)).toMatchObject({ role, scope });
				expect(onUnassign).not.toHaveBeenCalled();
			}
		});

		test("shadowed global assignments unassign from the global chip", () => {
			const settings = Settings.isolated({ modelRoleStorage: "project" });
			settings.setModelRole("default", "test/a-global-role-model");
			settings.setProjectModelRole("default", "test/z-project-role-model");
			const models = [makeModel("test", "a-global-role-model"), makeModel("test", "z-project-role-model")];
			const { hub, onAssign, onUnassign } = createHub(models, { scoped: true, settings });
			// List focus, effective project model → shadowed global model, strip: project → global default.
			press(hub, "\t", DOWN, ENTER, DOWN, ENTER);
			expect(onUnassign).toHaveBeenCalledWith("default", "global");
			expect(onAssign).not.toHaveBeenCalled();
		});

		test("overlay tombstones do not hide stored scoped default assignments", async () => {
			await using root = await TempDir.create("omp-model-hub-");
			const roles = "modelRoles:\n  default: test/claude-haiku-4.5\n  smol: test/claude-haiku-4.5\n";
			await Bun.write(root.join("agent", "config.yml"), `modelRoleStorage: project\n${roles}`);
			await Bun.write(root.join("project", ".omp", "config.yml"), roles);
			await Bun.write(root.join("overlay.yml"), "modelRoles:\n  default: null\n  smol: null\n");
			const [cwd, agentDir, overlay] = ["project", "agent", "overlay.yml"].map(name => root.join(name));
			const settings = await Settings.loadReadOnly({ cwd, agentDir, configFiles: [overlay] });
			expect(settings.getModelRole("default")).toBeUndefined();
			expect(settings.getGlobalModelRole("default")).toBe("test/claude-haiku-4.5");
			expect(settings.getProjectModelRole("default")).toBe("test/claude-haiku-4.5");
			for (const [index, [role, scope]] of SCOPED_CHIPS.entries()) {
				const { hub, onAssign, onUnassign } = createHub([HAIKU], { scoped: true, settings });
				expect(screen(hub)).toContain("○ smol");
				press(hub, ENTER, ENTER, ...Array<string>(index).fill(DOWN), ENTER);
				expect(onUnassign).toHaveBeenCalledWith(role, scope);
				expect(onAssign).not.toHaveBeenCalled();
			}
		});

		/** gpt-5.5 configured via global smol (:low plus an unavailable fallback); both defaults point at @smol. */
		function aliasHub(projectSmol?: string) {
			const settings = Settings.isolated({ modelRoleStorage: "project" });
			settings.setModelRole("smol", "openai/gpt-5.5:low,missing/unavailable:high");
			settings.setModelRole("default", "@smol");
			if (projectSmol) settings.setProjectModelRole("smol", `openai/gpt-5.5:${projectSmol}`);
			settings.setProjectModelRole("default", "@smol");
			return createHub([GPT_55, GPT_56], { scoped: true, settings });
		}

		test("global assignments preserve thinking from the global role instead of the project override", () => {
			const { hub, onAssign } = aliasHub("high");
			press(hub, "\t", DOWN, ENTER, DOWN, ENTER); // gpt-5.6 strip: project → global default
			expect(assignment(onAssign)).toMatchObject({ thinking: ThinkingLevel.Low, scope: "global" });
			press(hub, ENTER); // Confirm the already committed thinking level.
			expect(onAssign).toHaveBeenCalledTimes(1);
		});

		test("project-scope alias falls back to the global role when the project role is absent", () => {
			// Assignment thinking comes from the global smol fallback (:low), not built-in priority defaults.
			const assign = aliasHub();
			press(assign.hub, "\t", DOWN, ENTER, ENTER); // gpt-5.6 strip → "project default"
			expect(assign.onAssign).toHaveBeenCalledTimes(1);
			const expected = { role: "default", thinking: ThinkingLevel.Low, scope: "project" };
			expect(assignment(assign.onAssign)).toMatchObject(expected);

			// On gpt-5.5 the project default chip is "assigned here": @smol falls back to global smol.
			const classify = aliasHub();
			press(classify.hub, "\t", ENTER, ENTER);
			expect(classify.onUnassign).toHaveBeenCalledWith("default", "project");
			expect(classify.onAssign).not.toHaveBeenCalled();
		});

		test("a chip holding this model unassigns; retry-fallback appends once; neither opens thinking", () => {
			const settings = { modelRoles: { smol: "test/model-a" } };
			const { hub, onAssign, onUnassign, onFallbackChainChange } = createHub([MODEL_A], { scoped: true, settings });
			press(hub, ENTER, ENTER, DOWN, ENTER); // strip: default → smol chip, which already holds this model
			expect(onUnassign).toHaveBeenCalledWith("smol");
			expect(footer(hub)).not.toContain("inherit");
			press(hub, ENTER, LEFT, ENTER); // LEFT wraps to the trailing retry-fallback chip
			expect(onFallbackChainChange).toHaveBeenCalledWith("default", ["test/model-a"]);
			expect(footer(hub)).not.toContain("inherit");
			press(hub, ENTER, LEFT, ENTER); // re-registering the same model is a no-op
			expect(onFallbackChainChange).toHaveBeenCalledTimes(1);
			expect(onAssign).not.toHaveBeenCalled();
		});

		test("role strip offers only roles the model can fill", () => {
			const { hub } = createHub([CHAT, makeModel("web", "perplexity", "search")], { scoped: true });
			press(hub, "\t", ..."chat-model", ENTER);
			const chatRoles = ["default", "smol", "judge", "retry-fallback"];
			expectText(footer(hub, 400), chatRoles, ["image", "web", "speech", "dictation"]);
			press(hub, ESC, ESC, ..."perplexity", ENTER); // close strip, clear query
			// Fallback chains feed chat-section roles: a search model is no chain key.
			expectText(footer(hub, 400), ["web"], ["fallbacks:", ...chatRoles]);
		});

		test("overflowing role strip scrolls left so the selected chip stays visible", () => {
			const { hub } = createHub([makeModel("test", "narrow-strip-model")], { scoped: true });
			press(hub, ENTER, ENTER);
			expect(footer(hub)).not.toContain("…"); // every chip fits at full width
			press(hub, LEFT); // wrap to the trailing retry-fallback chip
			expectText(footer(hub, 80), ["[ retry-fallback ]", "…"]);
			press(hub, RIGHT); // back on the first chip the window resets
			expect(footer(hub, 80)).toContain("[ default");
			expect(footer(hub, 80).trimStart().startsWith("…")).toBe(false);
		});
	});

	describe("fallback chains in the roles view", () => {
		/** Hub on the Roles view rows; `default` chained to `chain` when given. */
		function rolesHub(models: Model[], chains?: Record<string, string[]>, registry?: RegistryOverrides) {
			const harness = createHub(models, { scoped: true, settings: { "retry.fallbackChains": chains }, registry });
			press(harness.hub, UP, ENTER);
			return harness;
		}

		test("f on a role opens fallback assignment and Enter appends the picked model", () => {
			const { hub, onFallbackChainChange, onAssign } = rolesHub([MODEL_A]);
			press(hub, "f", ENTER); // add a fallback for default; focus already on the sole model row
			expect(onFallbackChainChange).toHaveBeenCalledWith("default", ["test/model-a"]);
			expect(onAssign).not.toHaveBeenCalled(); // no role assignment, no thinking strip
			expect(screen(hub)).toContain("↳ test/model-a");
		});

		test("] moves a chain entry with the cursor; Enter replaces it and x removes it", () => {
			const chain = { default: ["test/model-a", "test/model-b"] };
			const { hub, onFallbackChainChange } = rolesHub([MODEL_A, MODEL_B, MODEL_C], chain);
			press(hub, DOWN, "]"); // the first entry (model-a) moves later
			expect(onFallbackChainChange).toHaveBeenLastCalledWith("default", ["test/model-b", "test/model-a"]);
			press(hub, ENTER); // the cursor followed model-a: replace it
			expect(screen(hub)).toContain("Replacing fallback of");
			press(hub, ..."model-c", ENTER); // search: arrows hop scopes in assign mode
			expect(onFallbackChainChange).toHaveBeenLastCalledWith("default", ["test/model-b", "test/model-c"]);
			press(hub, "x"); // cursor landed on the replaced entry
			expect(onFallbackChainChange).toHaveBeenLastCalledWith("default", ["test/model-b"]);
			press(hub, UP, "x"); // remove the last entry
			expect(onFallbackChainChange).toHaveBeenLastCalledWith("default", []);
			expect(screen(hub)).not.toContain("↳");
		});

		test("windows the roles list so model-keyed chains past the panel height stay reachable", () => {
			// Model-keyed chains sort alphabetically after the built-in roles, which alone fill a short panel.
			const keys = ["aa-provider/head-chain", "mm-provider/mid-chain", "zz-provider/tail-chain-marker"];
			const chains = Object.fromEntries(keys.map(key => [key, ["x/y"]]));
			const { hub } = createHub([MODEL_A], { settings: { "retry.fallbackChains": chains }, terminalRows: 16 });
			press(hub, UP, ENTER);
			expectText(screen(hub, 120), ["more"], ["tail-chain-marker"]);
			press(hub, UP); // wraps to the trailing "+ New fallback…" row, scrolling to the bottom
			expect(screen(hub, 120)).toContain("tail-chain-marker");
		});

		test("clicking a roles row hits the row under the pointer", () => {
			const { hub } = createHub([MODEL_A], { scoped: true });
			press(hub, UP);
			// The fullscreen overlay paints from screen row 0, so frame index == screen row.
			const screenRow = lines(hub).findIndex(line => line.includes("DEFAULT"));
			expect(screenRow).toBeGreaterThan(0);
			const click = `\x1b[<0;61;${screenRow + 1}M`; // SGR reports are 1-based
			press(hub, click, click); // select (dive into rows), then click-again activates
			expect(screen(hub)).toContain("Assigning DEFAULT");
		});

		test.each([
			["fallbacks:model-a", 3, "test/model-a"],
			["fallbacks:test/*", 2, "test/*"],
		])("%s chip keys a new chain by the selected model", (_chip, lefts, key) => {
			const { hub, onFallbackChainChange } = createHub([MODEL_A, MODEL_B], { scoped: true });
			press(hub, ..."model-a", ENTER, ...Array<string>(lefts).fill(LEFT), ENTER);
			expect(screen(hub)).toContain(`Adding fallback for ${key}`);
			press(hub, ..."model-b", ENTER);
			expect(onFallbackChainChange).toHaveBeenLastCalledWith(key, ["test/model-b"]);
			expectText(screen(hub), [key, "↳ test/model-b"]);
		});

		test("+ New fallback… picks the protected model, then keys the chain via the strip", () => {
			const { hub, onFallbackChainChange } = rolesHub([MODEL_A, MODEL_B]);
			press(hub, UP, ENTER); // wrap to the trailing "+ New fallback…"
			expect(screen(hub)).toContain("New fallback chain");
			press(hub, ..."model-a", ENTER); // pick the protected model
			expectText(footer(hub), ["for test/model-a", "for test/*"]);
			press(hub, ENTER); // key by the exact model
			expect(screen(hub)).toContain("Adding fallback for test/model-a");
			press(hub, ..."model-b", ENTER);
			expect(onFallbackChainChange).toHaveBeenLastCalledWith("test/model-a", ["test/model-b"]);
		});

		test("model-keyed chains render below the separator and x clears the whole chain", () => {
			const { hub, onFallbackChainChange } = rolesHub([MODEL_A], { "test/*": ["test/model-a"] });
			expectText(screen(hub), ["test/*", "↳ test/model-a", "+ New fallback…"]);
			expect(screen(hub)).toMatch(/─{10,}/); // the roles/fallbacks divider
			press(hub, UP, UP, UP, "x"); // + New fallback… → entry → test/* header (separator skipped)
			expect(onFallbackChainChange).toHaveBeenLastCalledWith("test/*", []);
			expect(screen(hub)).not.toContain("↳ test/model-a");
		});

		const glm = [makeModel("openrouter", "z-ai/glm-4.7")];
		const routed = "openrouter/z-ai/glm-4.7@fireworks";
		const locked = { getAvailable: () => [MODEL_A], getAll: () => [MODEL_A, makeModel("locked", "model-x")] };
		// [entry, key, saved, models, registry]: routes (@upstream) survive, a literal @ in the id is
		// no route, locked entries resolve their ladder from the catalog, case variants save canonically.
		test.each([
			["openai/gpt-5.5", RIGHT, "openai/gpt-5.5:off", [GPT_55], {}],
			["openai/gpt-5.5:off", LEFT, "openai/gpt-5.5", [GPT_55], {}],
			[routed, RIGHT, `${routed}:off`, glm, {}],
			[`${routed}:off`, LEFT, routed, glm, {}],
			["test/model@default", RIGHT, "test/model@default:off", [makeModel("test", "model@default")], {}],
			["locked/model-x", RIGHT, "locked/model-x:off", [MODEL_A], locked],
			["OpenAI/GPT-5.5", RIGHT, "openai/gpt-5.5:off", [GPT_55], {}],
		] as const)("t on fallback entry %s saves %#", (entry, key, saved, models, registry: RegistryOverrides) => {
			const { hub, onFallbackChainChange } = rolesHub([...models], { default: [entry] }, registry);
			press(hub, DOWN); // default → its fallback entry
			expect(screen(hub)).toContain(`↳ ${entry}`);
			expect(footer(hub)).toContain("t thinking");
			press(hub, "t");
			expectText(footer(hub), ["inherit", "off"], ["auto"]);
			press(hub, key, ENTER);
			expect(onFallbackChainChange).toHaveBeenLastCalledWith("default", [saved]);
			expect(screen(hub)).toContain(`↳ ${saved}`);
			if (!saved.endsWith(":off")) expect(screen(hub)).not.toContain(`${saved}:off`);
		});

		test("wildcard fallback rows hide the thinking hint and ignore t", () => {
			const { hub, onFallbackChainChange } = rolesHub([MODEL_A], { default: ["test/*"] });
			press(hub, DOWN); // default → its wildcard entry
			expect(screen(hub)).toContain("↳ test/*");
			expect(footer(hub)).not.toContain("t thinking");
			press(hub, "t"); // inert: no strip, no chain write
			expect(onFallbackChainChange).not.toHaveBeenCalled();
			expect(footer(hub)).not.toContain("inherit");
		});
	});

	describe("mouse wheel over the body", () => {
		// SGR wheel reports: button 64 = up, 65 = down, at column 100 (the body pane).
		const wheel = (hub: LayerTerminal, button: 64 | 65, times: number) =>
			press(hub, ...Array<string>(times).fill(`\x1b[<${button};100;10M`));

		test("pans the model list without moving the selection and clamps at the ends", () => {
			const models = Array.from({ length: 40 }, (_, i) => makeModel("test", `model-${String(i).padStart(2, "0")}`));
			const { hub } = createHub(models, { scoped: true });
			press(hub, ENTER); // Sidebar → model list.
			const before = screen(hub); // establishes mouse geometry
			press(hub, ENTER); // the role strip footer (`<model-id> → …`) identifies the selection
			const initialStrip = footer(hub);
			expect(initialStrip).toContain("→");
			press(hub, ESC);

			wheel(hub, 65, 8);
			const ids = (frame: string) => Array.from(frame.matchAll(/model-\d\d/g), match => match[0]);
			expect(ids(screen(hub)).some(id => !ids(before).includes(id))).toBe(true); // rows below the fold appear
			press(hub, ENTER); // the selection did not move
			expect(footer(hub)).toBe(initialStrip);
			press(hub, ESC);

			wheel(hub, 65, 500); // clamps at the bottom instead of wrapping
			const saturated = screen(hub);
			wheel(hub, 65, 1);
			expect(screen(hub)).toBe(saturated);
			wheel(hub, 64, 500); // scrolling back up restores the original window exactly
			expect(screen(hub)).toBe(before);
		});

		test("clamps at the top of the roles view instead of wrapping to the bottom rows", () => {
			const { hub } = createHub([MODEL_A], { scoped: true });
			press(hub, UP);
			hub.render(220); // establish mouse geometry
			wheel(hub, 64, 4); // cursor stays on the first role
			press(hub, ENTER, ENTER); // dive in and activate the cursor row
			expect(screen(hub)).toContain("Assigning DEFAULT");
		});
	});

	describe("provider scopes and search", () => {
		test("search inside a provider scope keeps that provider's model (#4522) until it loses every match", () => {
			const { hub } = createHub([makeModel("openrouter", "z-ai/glm-5.2"), makeModel("custom-provider", "glm-5.2")]);
			press(hub, DOWN, DOWN); // All models → custom-provider → openrouter
			expect(screen(hub)).toContain("OpenRouter ·");
			press(hub, ..."glm-5.2", ENTER);
			expect(footer(hub)).toContain("z-ai/glm-5.2 →");
			press(hub, ESC, ..."-missing"); // close the strip; the scope then falls back to All models
			expectText(screen(hub), ["All available models", "No matching models"]);
		});

		test("providers with matches float to the top while searching; Escape clears the query before closing", () => {
			const models = [makeModel("aaa-provider", "different-model"), makeModel("zzz-provider", "target-model")];
			const { hub, onCancel } = createHub(models);
			// Sidebar cell = the first `│`-delimited column; body rows may also mention providers.
			const aaaFirst = (): boolean => {
				const cells = lines(hub).map(line => line.split("│")[1] ?? "");
				const indexOf = (provider: string) => cells.findIndex(cell => cell.includes(provider));
				return indexOf("aaa-provider") < indexOf("zzz-provider");
			};
			expect(aaaFirst()).toBe(true);
			press(hub, ..."target");
			expect(aaaFirst()).toBe(false);
			press(hub, ESC); // clearing the query restores the alphabetical order
			expect(aaaFirst()).toBe(true);
			expect(onCancel).not.toHaveBeenCalled();
			press(hub, ESC);
			expect(onCancel).toHaveBeenCalledTimes(1);
		});

		test("left/right arrows switch between the sidebar and the model list", () => {
			const { hub } = createHub([PROV_A, PROV_B]);
			press(hub, RIGHT, DOWN); // list mode: DOWN moves the selection, scope stays
			expect(screen(hub)).toContain("All available models");
			press(hub, LEFT, DOWN); // sidebar: DOWN hops to the first provider
			expect(screen(hub)).toContain("prov-a ·");
		});

		test("catalog providers without credentials appear locked and forward to login", () => {
			const { hub, onLoginRequest } = createHub([makeModel("anthropic", "claude-locked-test")], {
				registry: { getAvailable: () => [] },
			});
			press(hub, DOWN); // All models → locked anthropic (separator skipped)
			expectText(screen(hub), ["Anthropic has no credentials configured", "claude-locked-test"]);
			press(hub, ENTER);
			expect(onLoginRequest).toHaveBeenCalledWith("anthropic");
			expect(screen(hub)).not.toContain("All available models");
			press(hub, "t"); // typing switches to All models
			expect(screen(hub)).toContain("All available models");
		});
	});

	// Real waits: the hub debounces provider refreshes with a real 120ms setTimeout and the
	// fetch completion is a promise chain — fake timers cannot drive the mixed path.
	describe("provider refresh lifecycle", () => {
		const CREDENTIALS = { refreshCommandCredentials: true };

		test("a fresh catalog opens without discovery; providers auto-refresh once per process; F5 re-fetches", async () => {
			const refreshProvider = vi.fn<ModelRegistry["refreshProvider"]>(async () => {});
			const refreshIfStale = vi.fn(async () => false);
			const onCatalogRefreshed = vi.fn(async () => undefined);
			const registry = {
				refreshProvider,
				refreshIfStale,
				getProviderDiscoveryState: () => ({
					provider: "prov-a",
					status: "cached",
					models: [PROV_A.id],
					fetchedAt: Date.now(),
				}),
			};
			const { hub } = createHub([PROV_A], { registry, callbacks: { onCatalogRefreshed } });
			await Bun.sleep(0);
			expect(refreshIfStale).toHaveBeenCalledTimes(1);
			expect(onCatalogRefreshed).not.toHaveBeenCalled(); // the session scope is not reloaded
			press(hub, DOWN); // All models → prov-a, schedules the refresh
			await Bun.sleep(140);
			expect(refreshProvider.mock.calls).toEqual([["prov-a", "online"]]);
			press(hub, UP, DOWN); // revisiting must not re-fetch (lifetime guard)
			await Bun.sleep(140);
			expect(refreshProvider).toHaveBeenCalledTimes(1);
			press(hub, F5);
			await Bun.sleep(140);
			expect(refreshProvider).toHaveBeenCalledTimes(2);
			expect(refreshProvider).toHaveBeenLastCalledWith("prov-a", "online", CREDENTIALS);
		});

		test("F5 during the hover debounce upgrades the pending catalog refresh", async () => {
			const refreshProvider = vi.fn(async () => {});
			const { hub } = createHub([PROV_A], { registry: { refreshProvider } });
			press(hub, DOWN, F5); // F5 before the 120ms debounce fires
			await Bun.sleep(40);
			expect(refreshProvider).toHaveBeenCalledTimes(1);
			expect(refreshProvider).toHaveBeenCalledWith("prov-a", "online", CREDENTIALS);
			await Bun.sleep(140);
			expect(refreshProvider).toHaveBeenCalledTimes(1);
		});

		test.each([
			["queues a credential re-mint", []],
			["still re-mints after navigating away", [UP]],
		])("F5 while a catalog refresh is in flight %s", async (_name, after) => {
			const gate = Promise.withResolvers<void>();
			const refreshProvider = vi.fn<ModelRegistry["refreshProvider"]>(() => gate.promise);
			const { hub } = createHub([PROV_A, PROV_B], { registry: { refreshProvider } });
			press(hub, DOWN); // All models → prov-a
			await Bun.sleep(140);
			expect(refreshProvider.mock.calls).toEqual([["prov-a", "online"]]);
			expect(screen(hub)).toContain("refreshing model list");
			press(hub, F5, ...after);
			expect(refreshProvider).toHaveBeenCalledTimes(1);

			gate.resolve();
			await Bun.sleep(0);
			expect(refreshProvider).toHaveBeenCalledTimes(2);
			expect(refreshProvider).toHaveBeenLastCalledWith("prov-a", "online", CREDENTIALS);
			await Bun.sleep(0);
			expect(screen(hub)).not.toContain("refreshing model list");
		});
	});
});

describe("ModelHub fork behaviors", () => {
	afterEach(() => {
		vi.useRealTimers();
		resetProviderAutoRefreshGuard();
		for (const hub of openHubs.splice(0)) hub.dispose();
		vi.restoreAllMocks();
	});

	const forkHub = ({ models, ...options }: HubOptions & { models: Model[] | (() => Model[]) }) =>
		createHub(models, options);

	test("refreshes an open model hub after session provider restrictions change", () => {
		let forbidden: readonly string[] = [];
		const { hub } = forkHub({
			models: [
				makeModel("restricted-provider", "restricted-example"),
				makeModel("allowed-provider", "allowed-example"),
			],
			forbiddenProviders: () => forbidden,
		});
		hub.handleInput("restricted-example");
		expect(normalize(hub.render(140))).toContain("restricted-provider");
		// The next input re-reads the restrictions (Tab twice: focus away and back).
		forbidden = ["restricted-provider"];
		hub.handleInput("\t");
		hub.handleInput("\t");
		expect(normalize(hub.render(140))).not.toContain("restricted-provider");
		forbidden = [];
		hub.handleInput("\t");
		hub.handleInput("\t");
		expect(normalize(hub.render(140))).toContain("restricted-provider");
	});

	test("a cached state with no models is not advertised as a cached list", () => {
		// The bug: `clawn-vuln · 0 models` under "Using cached model list from
		// less than a minute ago. Press F5 to refresh." — a list the provider
		// cannot serve, with recovery left to a manual refresh.
		const model = makeModel("populated", "m1");
		const { hub } = forkHub({
			models: [model],
			registry: {
				getDiscoverableProviders: () => ["populated", "clawn-vuln"],
				getProviderDiscoveryState: providerId =>
					providerId === "clawn-vuln"
						? {
								provider: "clawn-vuln",
								status: "cached",
								optional: false,
								stale: true,
								fetchedAt: Date.now() - 30_000,
								models: [],
							}
						: undefined,
			},
		});

		const lines = hub
			.render(220)
			.map(line => stripVTControlCharacters(line))
			.join("\n");
		expect(lines).not.toContain("Using cached model list");
	});

	test("bulk F5 re-arms an empty-provider retry whose timer expired during the batch", async () => {
		const gate = Promise.withResolvers<void>();
		const attemptedAt = Date.now() - 29_500;
		const refreshProvider = vi.fn(
			async (_provider: string, _strategy?: string, options?: { catalogOnly?: boolean }) => {
				if (options?.catalogOnly) await gate.promise;
			},
		);
		const { hub } = forkHub({
			models: [makeModel("populated", "m")],
			registry: {
				refreshProvider,
				getDiscoverableProviders: () => ["empty"],
				getProviderDiscoveryState: () => ({ status: "unavailable", optional: false, attemptedAt }),
			},
		});
		try {
			// Let initial hydration arm the retry before starting the manual batch.
			await Bun.sleep(20);
			hub.handleInput("\x1b[15~");
			await waitForCondition(() => refreshProvider.mock.calls.length === 2);
			await Bun.sleep(600);
			expect(refreshProvider).toHaveBeenCalledTimes(2);
			gate.resolve();
			await waitForCondition(() => refreshProvider.mock.calls.some(call => call[0] === "empty" && !call[2]));
		} finally {
			gate.resolve();
			hub.dispose();
		}
	});

	test("[ and ] reorder fallback rows while slash leaves the chain unchanged", () => {
		const first = makeModel("test", "fallback-one");
		const second = makeModel("test", "fallback-two");
		const settings = Settings.isolated({});
		cfgRetryFallbackChains.override(settings, {
			default: ["test/fallback-one", "test/fallback-two"],
		});
		const { hub, onFallbackChainChange } = forkHub({
			models: [first, second],
			scoped: true,
			settings,
		});

		hub.handleInput(UP); // All models → Roles
		hub.handleInput("\n"); // dive into rows

		hub.handleInput(DOWN); // default → its first fallback

		// "/" is bound to nothing here: pressing it must not be the
		// documented way to reorder (this is what the user reported).
		hub.handleInput("/");
		expect(onFallbackChainChange).not.toHaveBeenCalled();

		hub.handleInput("]");
		expect(onFallbackChainChange).toHaveBeenLastCalledWith("default", ["test/fallback-two", "test/fallback-one"]);

		hub.handleInput("[");
		expect(onFallbackChainChange).toHaveBeenLastCalledWith("default", ["test/fallback-one", "test/fallback-two"]);
	});

	test("role edits re-resolve roles without recomposing the catalog during navigation", async () => {
		const models = Array.from({ length: 8000 }, (_, i) => ({
			...makeModel(`perf-${i % 20}`, `model-${i}`),
			reasoning: true,
		}));
		const settings = Settings.isolated({});
		const getAll = vi.fn(() => models);
		const getAvailable = vi.fn(() => models);
		const onAssign = vi.fn((_model: Model, role: string, _level: unknown, selector: string) => {
			settings.setModelRole(role, selector);
		});
		const { hub } = forkHub({ models, settings, registry: { getAll, getAvailable }, callbacks: { onAssign } });
		await Bun.sleep(0);
		hub.handleInput("\n");
		hub.handleInput("\n");
		hub.handleInput("\n"); // Sidebar → list → role strip → assign.
		expect(onAssign).toHaveBeenCalledTimes(1);
		expect(footerLine(hub.render(220))).toContain("inherit");
		hub.handleInput(ESC);
		hub.handleInput(LEFT);
		hub.handleInput(UP);
		expect(normalize(hub.render(220))).toContain(settings.getModelRole("default")!);
		hub.handleInput(DOWN); // Roles → All models.
		getAll.mockClear();
		for (let index = 0; index < 20; index++) {
			hub.handleInput(DOWN);
			hub.render(220);
		}
		expect(getAll).not.toHaveBeenCalled();
	});

	test("shows measured speed on role rows and their fallback entries", () => {
		const a = makeModel("test", "model-a");
		const b = makeModel("test", "model-b");
		const storage = {
			getModelUsageOrder: () => [],
			getModelPerf: () =>
				new Map([
					["test/model-a", { samples: 8, tps: 118.4, ttftMs: 900 }],
					["test/model-b", { samples: 4, tps: 42, ttftMs: null }],
				]),
		} as unknown as AgentStorage;
		const settings = Settings.isolated(
			{
				modelRoles: { default: "test/model-b" },
				"retry.fallbackChains": {
					default: ["test/model-a", "test/model-a@edge:off", "test/*"],
					"test/model-b": ["test/model-a"],
				},
			},
			{ storage },
		);
		const { hub } = forkHub({ models: [a, b], scoped: true, settings });

		enterRolesView(hub);
		const lines = hub.render(220).map(line => stripVTControlCharacters(line));
		// The assigned role row carries its own model's speed…
		expect(lines.find(line => line.includes("test/model-b") && !line.includes("↳"))).toContain("42t/s");
		// …and every chain entry carries the fallback model's speed.
		expect(lines.find(line => line.includes("↳ test/model-a"))).toContain("118t/s");
		for (const line of lines.filter(line => line.includes("↳ test/model-a"))) {
			expect(line).toContain("118t/s");
		}
		// Routing and effort edits must not hide the underlying model's speed.
		expect(lines.find(line => line.includes("↳ test/model-a@edge:off"))).toContain("118t/s");
		expect(lines.find(line => line.includes("↳ test/*"))).not.toContain("t/s");
	});

	test("changing a chain root preserves entries and focuses the renamed chain", () => {
		const models = ["old", "new", "taken"].map(id => makeModel("test", id));
		const chain = ["test/fallback@edge:high", "other/*"];
		const settings = Settings.isolated({
			"retry.fallbackChains": { "test/old": chain, "test/taken": ["other/keep"] },
		});
		const { hub } = forkHub({ models, scoped: true, settings });
		enterRolesView(hub);
		for (let i = 0; i < 6; i++) hub.handleInput(UP);
		hub.handleInput("r");
		for (const ch of "taken") hub.handleInput(ch);
		hub.handleInput("\n");
		expect(cfgRetryFallbackChains.get(settings)).toEqual({
			"test/old": chain,
			"test/taken": ["other/keep"],
		});
		hub.handleInput(ESC);
		hub.handleInput("r");
		for (const ch of "new") hub.handleInput(ch);
		hub.handleInput("\n");
		expect(cfgRetryFallbackChains.get(settings)).toEqual({
			"test/new": chain,
			"test/taken": ["other/keep"],
		});
		hub.handleInput("x");
		expect(cfgRetryFallbackChains.get(settings)).toEqual({ "test/taken": ["other/keep"] });
	});

	test("coalesces background discovery without re-resolving unchanged roles or clearing search", async () => {
		const models = [makeModel("quiet", "search-target")];
		let notify = () => {};
		const settings = Settings.isolated({});
		const getModelPerf = vi.fn(() => new Map());
		vi.spyOn(settings, "getStorage").mockReturnValue({
			getModelUsageOrder: () => [],
			getModelPerf,
		} as unknown as AgentStorage);
		const { hub } = forkHub({
			models,
			settings,
			registry: {
				onModelsUpdated: listener => {
					notify = listener;
					return () => {};
				},
			},
		});
		hub.handleInput("search");
		getModelPerf.mockClear();
		for (let i = 0; i < 100; i++) notify();
		expect(getModelPerf).not.toHaveBeenCalled();
		await Bun.sleep(300);
		expect(getModelPerf).not.toHaveBeenCalled();
		expect(normalize(hub.render(220))).toContain("search-target");
		expect(normalize(hub.render(220))).toContain("🔍 > search");
		models.push(makeModel("quiet", "search-arrival"));
		notify();
		await waitForCondition(() => normalize(hub.render(220)).includes("search-arrival"));
		expect(getModelPerf).toHaveBeenCalledTimes(1);
	});

	test("F5 on All models refreshes providers concurrently, survives failure, and ignores duplicate F5", async () => {
		const models = Array.from({ length: 6 }, (_, index) => makeModel(`batch-${index}`, "old"));
		const gates = new Map(models.map(model => [model.provider, Promise.withResolvers<void>()]));
		let active = 0;
		let peak = 0;
		const refreshProvider = vi.fn(
			async (
				providerId: string,
				_strategy?: string,
				options?: { refreshCommandCredentials?: boolean; catalogOnly?: boolean },
			) => {
				expect(options).toEqual({ catalogOnly: true });
				active++;
				peak = Math.max(peak, active);
				try {
					await gates.get(providerId)!.promise;
					if (providerId === "batch-0") throw new Error("mock discovery failed");
					models.push(makeModel(providerId, "new"));
				} finally {
					active--;
				}
			},
		);
		const { hub } = forkHub({ models: () => models, registry: { refreshProvider } });
		try {
			expect(normalize(hub.render(220))).toContain("F5 refresh all providers");
			hub.handleInput("\x1b[15~");
			await waitForCondition(() => refreshProvider.mock.calls.length === 4);
			expect(active).toBe(4);
			hub.handleInput("\x1b[15~");
			gates.get("batch-0")!.resolve();
			await waitForCondition(() => refreshProvider.mock.calls.length === 5);
			gates.get("batch-1")!.resolve();
			await waitForCondition(() => refreshProvider.mock.calls.length === 6);
			await waitForCondition(() => normalize(hub.render(220)).includes("batch-1/new"));
			for (const gate of gates.values()) gate.resolve();
			await waitForCondition(() => !normalize(hub.render(220)).includes("Refreshing providers"));
			expect(refreshProvider).toHaveBeenCalledTimes(6);
			expect(peak).toBe(4);
		} finally {
			for (const gate of gates.values()) gate.resolve();
			hub.dispose();
		}
	});

	test("bulk refresh yields to input and coalesces registry update bursts", async () => {
		const models = Array.from({ length: 40 }, (_, index) => makeModel(`burst-${index}`, "m"));
		let notify: () => void = () => {};
		const getAll = vi.fn(() => models);
		const gate = Promise.withResolvers<void>();
		const refreshProvider = vi.fn(async () => {
			await gate.promise;
			notify();
		});
		const { hub, onCancel } = forkHub({
			models,
			registry: {
				getAll,
				refreshProvider,
				onModelsUpdated: listener => {
					notify = listener;
					return () => {};
				},
			},
		});
		try {
			hub.handleInput("\x1b[15~");
			await waitForCondition(() => refreshProvider.mock.calls.length === 4);
			getAll.mockClear();
			for (let i = 0; i < 100; i++) notify();
			// Event subscribers must not enumerate/rebuild the catalog inline.
			expect(getAll).not.toHaveBeenCalled();
			let serviced = false;
			const input = setTimeout(() => {
				serviced = true;
				hub.handleInput(ESC);
			}, 0);
			gate.resolve();
			await waitForCondition(() => refreshProvider.mock.calls.length === 40);
			expect(serviced).toBe(true);
			expect(onCancel).toHaveBeenCalledTimes(1);
			await waitForCondition(() => getAll.mock.calls.length > 0);
			expect(getAll.mock.calls.length).toBeLessThan(10);
			clearTimeout(input);
		} finally {
			gate.resolve();
			hub.dispose();
		}
	});

	test("closing All models refresh stops queued providers and scoped lists do not refresh", async () => {
		const gate = Promise.withResolvers<void>();
		const models = Array.from({ length: 6 }, (_, index) => makeModel(`close-${index}`, "m"));
		const refreshProvider = vi.fn(async () => {
			await gate.promise;
		});
		const { hub } = forkHub({ models, registry: { refreshProvider } });
		hub.handleInput("\x1b[15~");
		await waitForCondition(() => refreshProvider.mock.calls.length === 4);
		hub.dispose();
		gate.resolve();
		// Drains the owned provider workers without using timer delays.
		for (let i = 0; i < 20; i++) await Promise.resolve();
		expect(refreshProvider).toHaveBeenCalledTimes(4);
		const scopedRefresh = vi.fn(async () => {});
		const scoped = forkHub({ models, scoped: true, registry: { refreshProvider: scopedRefresh } }).hub;
		scoped.handleInput("\x1b[15~");
		await Promise.resolve();
		expect(scopedRefresh).not.toHaveBeenCalled();
	});

	test("does not immediately duplicate a fresh empty startup discovery", async () => {
		const now = vi.spyOn(Date, "now").mockReturnValue(3_000_000);
		const refreshProvider = vi.fn(async () => {});
		const { hub } = forkHub({
			models: [],
			registry: {
				refreshProvider,
				getDiscoverableProviders: () => ["prov-fresh-empty"],
				getProviderDiscoveryState: () => ({
					provider: "prov-fresh-empty",
					status: "empty",
					models: [],
					fetchedAt: 3_000_000,
					attemptedAt: 3_000_000,
				}),
			},
		});
		await Bun.sleep(140);
		expect(refreshProvider).not.toHaveBeenCalled();

		// Explicit F5 remains an immediate escape hatch from the cooldown.
		hub.handleInput(DOWN);
		hub.handleInput("\x1b[15~");
		await Bun.sleep(140);
		expect(refreshProvider).toHaveBeenCalledTimes(1);
		now.mockRestore();
	});

	test("limits an always-empty provider to two automatic attempts", async () => {
		const now = vi.spyOn(Date, "now").mockReturnValue(4_000_000);
		let state = { provider: "prov-always-empty", status: "cached", models: [] as string[], fetchedAt: 0 };
		const refreshProvider = vi.fn(async () => {
			state = { ...state, status: "empty", fetchedAt: Date.now() };
		});
		const registryInstance = makeRegistry(() => [], {
			refreshProvider,
			getDiscoverableProviders: () => ["prov-always-empty"],
			getProviderDiscoveryState: () => state,
		});
		const first = forkHub({ models: [], registryInstance }).hub;
		await waitForCondition(() => refreshProvider.mock.calls.length === 1);
		first.dispose();

		now.mockReturnValue(4_031_000);
		const second = forkHub({ models: [], registryInstance }).hub;
		await waitForCondition(() => refreshProvider.mock.calls.length === 2);
		second.dispose();

		now.mockReturnValue(4_062_000);
		forkHub({ models: [], registryInstance });
		await Bun.sleep(140);
		expect(refreshProvider).toHaveBeenCalledTimes(2);
	});

	test("refreshes every zero-model discoverable provider on open without entering them", async () => {
		const models: Model[] = [makeModel("prov-populated", "already-present")];
		const states = new Map<string, { provider: string; status: string; models: string[] }>([
			["prov-zero-a", { provider: "prov-zero-a", status: "cached", models: [] }],
			["prov-zero-b", { provider: "prov-zero-b", status: "cached", models: [] }],
		]);
		const refreshProvider = vi.fn(async (providerId: string) => {
			const model = makeModel(providerId, `${providerId}-live`);
			models.push(model);
			states.set(providerId, { provider: providerId, status: "ok", models: [model.id] });
		});
		const { hub } = forkHub({
			models: () => models,
			registry: {
				refreshProvider,
				getDiscoverableProviders: () => ["prov-populated", "prov-zero-a", "prov-zero-b"],
				getProviderDiscoveryState: providerId => states.get(providerId),
			},
		});

		await waitForCondition(() => normalize(hub.render(220)).includes("All models 3"));
		expect(refreshProvider.mock.calls.map(call => call[0]).sort()).toEqual(["prov-zero-a", "prov-zero-b"]);
		const rendered = normalize(hub.render(220));
		expect(rendered).toContain("All models 3");
		expect(rendered).toContain("prov-zero-a-live");
		expect(rendered).toContain("prov-zero-b-live");
	});

	test("keeps an All-models search live while bulk discovery arrives", async () => {
		const models: Model[] = [];
		const gate = Promise.withResolvers<void>();
		const refreshProvider = vi.fn(async () => {
			await gate.promise;
			models.push(makeModel("prov-search", "needle-arrived"));
		});
		const { hub } = forkHub({
			models: () => models,
			registry: {
				refreshProvider,
				getDiscoverableProviders: () => ["prov-search"],
			},
		});
		hub.handleInput("needle");
		await waitForCondition(() => refreshProvider.mock.calls.length === 1);
		expect(normalize(hub.render(220))).not.toContain("needle-arrived");

		gate.resolve();
		await waitForCondition(() => normalize(hub.render(220)).includes("needle-arrived"));
		const rendered = normalize(hub.render(220));
		expect(rendered).toContain("needle-arrived");
		expect(rendered).toContain("All models 1");
		expect(rendered).toContain("prov-search 1");
	});

	test("does not share same-name provider guards across independent registries", async () => {
		const refreshA = vi.fn(async () => {});
		const refreshB = vi.fn(async () => {});
		const registryA = makeRegistry(() => [], {
			refreshProvider: refreshA,
			getDiscoverableProviders: () => ["same-provider"],
		});
		const registryB = makeRegistry(() => [], {
			refreshProvider: refreshB,
			getDiscoverableProviders: () => ["same-provider"],
		});
		forkHub({ models: [], registryInstance: registryA });
		forkHub({ models: [], registryInstance: registryB });

		await waitForCondition(() => refreshA.mock.calls.length === 1 && refreshB.mock.calls.length === 1);
		expect(refreshA).toHaveBeenCalledWith("same-provider", "online");
		expect(refreshB).toHaveBeenCalledWith("same-provider", "online");
	});

	test("caps automatic zero-provider discovery at four concurrent requests", async () => {
		const providerIds = Array.from({ length: 7 }, (_, index) => `prov-bulk-${index}`);
		const gate = Promise.withResolvers<void>();
		let active = 0;
		let maxActive = 0;
		const refreshProvider = vi.fn(async () => {
			active += 1;
			maxActive = Math.max(maxActive, active);
			await gate.promise;
			active -= 1;
		});
		forkHub({
			models: [],
			registry: { refreshProvider, getDiscoverableProviders: () => providerIds },
		});

		await waitForCondition(() => refreshProvider.mock.calls.length === 4);
		expect(maxActive).toBe(4);
		expect(refreshProvider).toHaveBeenCalledTimes(4);
		gate.resolve();
		await waitForCondition(() => refreshProvider.mock.calls.length === providerIds.length);
		expect(maxActive).toBe(4);
	});

	test("waits for startup background discovery before hydration and empty-provider fetch", async () => {
		// The contract is the ORDER: startup discovery settles, then the hub
		// hydrates, then empty providers are probed. The hydration strategy is
		// `online` — an offline hydration would serve a zero-model cache row as
		// if it were a model list and never resurface a revived local (#2761).
		const models: Model[] = [];
		const discovered = makeModel("prov-startup", "model-from-startup");
		const background = Promise.withResolvers<void>();
		const order: string[] = [];
		const refreshProvider = vi.fn(async () => {
			order.push("provider-online");
		});
		const { hub } = forkHub({
			models: () => models,
			registry: {
				awaitBackgroundRefresh: async () => {
					order.push("background-wait");
					await background.promise;
					order.push("background-done");
				},
				refreshIfStale: async () => {
					order.push("refreshIfStale");
					return true;
				},
				refreshProvider,
				getDiscoverableProviders: () => ["prov-startup"],
			},
		});
		hub.handleInput(DOWN);
		await Bun.sleep(140);
		expect(refreshProvider).not.toHaveBeenCalled();
		expect(order).toEqual(["background-wait"]);

		models.push(discovered);
		background.resolve();
		await waitForCondition(() => normalize(hub.render(220)).includes("model-from-startup"));
		expect(order).toEqual(["background-wait", "background-done", "refreshIfStale"]);
		expect(refreshProvider).not.toHaveBeenCalled();
		expect(normalize(hub.render(220))).toContain("model-from-startup");
	});

	test("retains the nonempty once-per-process guard after close and reopen", async () => {
		const model = makeModel("prov-warm", "model-warm");
		const refreshProvider = vi.fn(async () => {});
		const registryInstance = makeRegistry(() => [model], { refreshProvider });
		const { hub } = forkHub({ models: [model], registryInstance });
		hub.handleInput(DOWN);
		await Bun.sleep(140);
		expect(refreshProvider).toHaveBeenCalledTimes(1);
		hub.dispose();

		const { hub: reopened } = forkHub({ models: [model], registryInstance });
		reopened.handleInput(DOWN);
		await Bun.sleep(140);
		expect(refreshProvider).toHaveBeenCalledTimes(1);
	});

	test("does not let unrelated model updates cancel an explicit F5 refresh", async () => {
		const model = makeModel("prov-force", "model-a");
		let notifyModelsUpdated: (() => void) | undefined;
		const refreshProvider = vi.fn(async () => {});
		const { hub } = forkHub({
			models: [model],
			registry: {
				refreshProvider,
				getProviderDiscoveryState: () => ({
					provider: "prov-force",
					status: "ok",
					models: [model.id],
				}),
				onModelsUpdated: listener => {
					notifyModelsUpdated = listener;
					return () => {
						notifyModelsUpdated = undefined;
					};
				},
			},
		});
		hub.handleInput(DOWN);
		await Bun.sleep(140);
		expect(refreshProvider).toHaveBeenCalledTimes(1);
		hub.handleInput("\x1b[15~");
		notifyModelsUpdated?.();
		await Bun.sleep(140);
		expect(refreshProvider).toHaveBeenCalledTimes(2);
	});

	test("updates an open zero-model provider when a background registry refresh settles", async () => {
		const models: Model[] = [];
		let state = {
			provider: "prov-background",
			status: "cached",
			models: [] as string[],
			fetchedAt: Date.now(),
		};
		let notifyModelsUpdated: (() => void) | undefined;
		const refreshProvider = vi.fn(async () => {});
		const { hub } = forkHub({
			models: () => models,
			registry: {
				refreshProvider,
				getDiscoverableProviders: () => ["prov-background"],
				getProviderDiscoveryState: () => state,
				onModelsUpdated: listener => {
					notifyModelsUpdated = listener;
					return () => {
						notifyModelsUpdated = undefined;
					};
				},
			},
		});
		hub.handleInput(DOWN);
		expect(normalize(hub.render(220))).toContain("refreshing model list");

		const discovered = makeModel("prov-background", "arrived-in-background");
		models.push(discovered);
		state = { ...state, status: "ok", models: [discovered.id] };
		notifyModelsUpdated?.();
		await waitForCondition(() => normalize(hub.render(220)).includes("arrived-in-background"));

		const rendered = normalize(hub.render(220));
		expect(rendered).toContain("prov-background · 1 model");
		expect(rendered).toContain("arrived-in-background");
		await Bun.sleep(140);
		expect(refreshProvider).not.toHaveBeenCalled();
		hub.handleInput("\x1b[15~");
		await Bun.sleep(140);
		expect(refreshProvider).toHaveBeenCalledTimes(1);
	});

	test("retries an empty cached provider after the hub is closed and reopened", async () => {
		const discovered = makeModel("prov-empty", "model-live");
		const models: Model[] = [];
		const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
		let state = {
			provider: "prov-empty",
			status: "cached",
			models: [] as string[],
			fetchedAt: Date.now(),
		};
		const refreshProvider = vi.fn(async () => {
			if (refreshProvider.mock.calls.length === 1) {
				state = { ...state, status: "cached", models: ["unusable-cache-row"] };
				return;
			}
			models.push(discovered);
			state = { ...state, status: "ok", models: [discovered.id] };
		});
		const registryInstance = makeRegistry(() => models, {
			refreshProvider,
			getDiscoverableProviders: () => ["prov-empty"],
			getProviderDiscoveryState: () => state,
		});
		const { hub } = forkHub({ models: () => models, registryInstance });

		hub.handleInput(DOWN);
		await Bun.sleep(140);
		expect(refreshProvider).toHaveBeenCalledTimes(1);
		expect(normalize(hub.render(220))).toContain("Using cached model list");

		hub.dispose();
		const { hub: reopened } = forkHub({ models: () => models, registryInstance });
		reopened.handleInput(DOWN);
		await Bun.sleep(140);
		expect(refreshProvider).toHaveBeenCalledTimes(1);
		expect(normalize(reopened.render(220))).toContain("Press F5 to refresh");

		now.mockReturnValue(1_031_000);
		reopened.handleInput(UP);
		reopened.handleInput(DOWN);
		await Bun.sleep(140);
		expect(refreshProvider).toHaveBeenCalledTimes(2);
		await waitForCondition(() => normalize(reopened.render(220)).includes("model-live"));
		const rendered = normalize(reopened.render(220));
		expect(rendered).toContain("model-live");
		expect(rendered).not.toContain("Live refresh is still pending");
	});

	test("does not duplicate an empty-provider request when hub reopens while fetch is in flight", async () => {
		const models: Model[] = [];
		const discovered = makeModel("prov-inflight", "model-from-first-request");
		let state = { provider: "prov-inflight", status: "cached", models: [] as string[], fetchedAt: Date.now() };
		const gate = Promise.withResolvers<void>();
		const listeners = new Set<() => void>();
		const refreshProvider = vi.fn(async () => {
			await gate.promise;
			models.push(discovered);
			state = { ...state, status: "ok", models: [discovered.id] };
			for (const listener of listeners) listener();
		});
		const registryInstance = makeRegistry(() => models, {
			refreshProvider,
			getDiscoverableProviders: () => ["prov-inflight"],
			getProviderDiscoveryState: () => state,
			onModelsUpdated: listener => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
		});
		const { hub } = forkHub({ models: () => models, registryInstance });
		hub.handleInput(DOWN);
		await Bun.sleep(140);
		expect(refreshProvider).toHaveBeenCalledTimes(1);
		hub.dispose();

		const { hub: reopened } = forkHub({ models: () => models, registryInstance });
		reopened.handleInput(DOWN);
		await Bun.sleep(140);
		expect(refreshProvider).toHaveBeenCalledTimes(1);

		gate.resolve();
		await waitForCondition(() => normalize(reopened.render(220)).includes("model-from-first-request"));
		expect(normalize(reopened.render(220))).toContain("model-from-first-request");
	});

	test("retries after a rejected refresh leaves the provider empty", async () => {
		const models: Model[] = [];
		const now = vi.spyOn(Date, "now").mockReturnValue(2_000_000);
		const discovered = makeModel("prov-reject", "model-after-retry");
		let state = { provider: "prov-reject", status: "cached", models: [] as string[], fetchedAt: Date.now() };
		const refreshProvider = vi.fn(async () => {
			if (refreshProvider.mock.calls.length === 1) throw new Error("injected network failure");
			models.push(discovered);
			state = { ...state, status: "ok", models: [discovered.id] };
		});
		const registryInstance = makeRegistry(() => models, {
			refreshProvider,
			getDiscoverableProviders: () => ["prov-reject"],
			getProviderDiscoveryState: () => state,
		});
		const { hub } = forkHub({ models: () => models, registryInstance });
		hub.handleInput(DOWN);
		await Bun.sleep(140);
		expect(refreshProvider).toHaveBeenCalledTimes(1);

		hub.dispose();
		now.mockReturnValue(2_031_000);
		const { hub: reopened } = forkHub({ models: () => models, registryInstance });
		reopened.handleInput(DOWN);
		await Bun.sleep(140);
		expect(refreshProvider).toHaveBeenCalledTimes(2);
		await waitForCondition(() => normalize(reopened.render(220)).includes("model-after-retry"));
		expect(normalize(reopened.render(220))).toContain("model-after-retry");
	});

	test("replaces cached zero models after a delayed live refresh completes", async () => {
		const discovered = makeModel("prov-delayed", "model-after-refresh");
		const models: Model[] = [];
		let state = {
			provider: "prov-delayed",
			status: "cached",
			models: [] as string[],
			fetchedAt: Date.now(),
		};
		const gate = Promise.withResolvers<void>();
		const { hub } = forkHub({
			models: () => models,
			registry: {
				refreshProvider: async () => {
					await gate.promise;
					models.push(discovered);
					state = { ...state, status: "ok", models: [discovered.id] };
				},
				getDiscoverableProviders: () => ["prov-delayed"],
				getProviderDiscoveryState: () => state,
			},
		});

		hub.handleInput(DOWN);
		await Bun.sleep(140);
		expect(normalize(hub.render(220))).toContain("Live refresh is still pending");
		gate.resolve();
		await waitForCondition(() => normalize(hub.render(220)).includes("model-after-refresh"));
		const rendered = normalize(hub.render(220));
		expect(rendered).toContain("model-after-refresh");
		expect(rendered).not.toContain("Live refresh is still pending");
	});
});
