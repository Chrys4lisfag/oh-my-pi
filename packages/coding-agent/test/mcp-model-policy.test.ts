import { describe, expect, it } from "bun:test";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Api, Model, ModelSpec } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Type } from "@sinclair/typebox";
import { Settings } from "../src/config/settings";
import { readMcpResource } from "../src/internal-urls/mcp-protocol";
import { parseInternalUrl } from "../src/internal-urls/parse";
import type { MCPManagerApi } from "../src/mcp/manager";
import { isMcpServerAllowed } from "../src/mcp/model-policy";
import { cfgMcpDisableForModels, cfgMcpDisabledForMatchingModels } from "../src/mcp/settings";
import { SessionManager } from "../src/session/session-manager";
import { SessionTools, type SessionToolsHost } from "../src/session/session-tools";
import type { ToolCommandState } from "../src/tools/tool-commands";

function policySettings(): Settings {
	const settings = Settings.isolated();
	cfgMcpDisableForModels.set(settings, ["restricted"]);
	cfgMcpDisabledForMatchingModels.set(settings, ["alpha"]);
	return settings;
}

/** A catalog-built model, so identity-derived prompt facts resolve as in a real session. */
function testModel(id: string): Model {
	return buildModel({
		id,
		name: id,
		provider: "test",
		api: "openai-completions",
		baseUrl: "",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 1024,
	} as ModelSpec<Api>) as Model;
}

function fixture(settings = policySettings(), commandsEnabled = false) {
	let model = testModel("ordinary");
	let calls = 0;
	const agent = new Agent();
	const host: SessionToolsHost = {
		agent,
		settings,
		sessionManager: SessionManager.inMemory(),
		effectiveExtensionRoots: () => ({}) as never,
		modelRegistry: {} as never,
		extensionRunner: () => undefined,
		clientBridge: () => undefined,
		agentKind: () => "main",
		isDisposed: () => false,
		isStreaming: () => false,
		steeringArrivalSignal: () => new AbortController().signal,
		steeringArrivalPromote: () => false,
		queuedMessageCount: () => 0,
		planModeEnabled: () => false,
		model: () => model,
		memoryBackendSession: () => ({}) as never,
		forcedSeq: () => 0,
		headFoldAllowed: () => true,
		onHeadFolded: () => {},
		persistedHead: () => undefined,
		clearMemoryPromotionSnapshot: () => {},
		captureMemoryPromotionSnapshot: () => {},
		emitNotice: () => {},
		mcpStartupMount: () => false,
		notifyCommandMetadataChanged: () => {},
		localProtocolOptions: () => ({}),
		evalPreludes: () => [],
		sessionAgents: () => [],
		waitForUser: dialog => dialog(),
	};
	const registry = new Map<string, AgentTool>();
	let toolCommands: ToolCommandState | undefined;
	if (commandsEnabled) {
		// `bash` hosts tool commands; discoverable MCP tools mount as commands inside it.
		registry.set("bash", {
			name: "bash",
			label: "bash",
			description: "bash",
			parameters: Type.Object({}),
			execute: async () => ({ content: [] }),
		});
		agent.setTools([...registry.values()]);
		toolCommands = {
			tools: registry,
			mountedNames: new Set(),
			builtInNames: new Set(["bash"]),
			isActive: name => tools.getActiveToolNames().includes(name),
		};
	}
	const tools: SessionTools = new SessionTools(host, {
		toolRegistry: registry,
		builtInToolNames: commandsEnabled ? ["bash"] : [],
		toolCommands,
		baseSystemPrompt: [],
		rebuildSystemPrompt: async names => ({ systemPrompt: [names.join(",")] }),
	});
	const tool = {
		name: "mcp__alpha_run",
		label: "Run",
		description: "Run",
		parameters: Type.Object({}),
		mcpServerName: "alpha",
		mcpToolName: "run",
		loadMode: "discoverable" as const,
		execute: async () => {
			calls++;
			return { content: [{ type: "text" as const, text: "ok" }] };
		},
	};
	return {
		agent,
		tools,
		tool,
		calls: () => calls,
		switchModel: (id: string) => {
			model = testModel(id);
		},
	};
}

describe("model-scoped MCP exclusions", () => {
	it("does not announce revoked tool command mounts after a fresh transcript and model switch", async () => {
		const f = fixture(policySettings(), true);
		await f.tools.refreshMCPTools([f.tool]);
		expect(f.tools.getMountedToolCommandNames()).toContain(f.tool.name);
		expect(
			f.tools.peekPendingToolCommandMountNotice({ baseCatalogDelivered: false, baseRoutesDelivered: false })?.notice
				?.details?.added,
		).toContain(f.tool.name);
		f.switchModel("restricted");
		f.tools.resetAnnouncedMounts();
		// Projection must enforce the new policy before asynchronous reconciliation.
		expect(
			f.tools.peekPendingToolCommandMountNotice({ baseCatalogDelivered: false, baseRoutesDelivered: false })?.notice,
		).toBeUndefined();
		await f.tools.reconcileHead();
		expect(
			f.tools.peekPendingToolCommandMountNotice({ baseCatalogDelivered: false, baseRoutesDelivered: false })?.notice,
		).toBeUndefined();
		expect(f.tools.getMountedToolCommandNames()).not.toContain(f.tool.name);
	});
	it("uses literal model substrings and exact configured server names", () => {
		const settings = policySettings();
		expect(isMcpServerAllowed(settings, "test/RESTRICTED-model", "alpha")).toBe(false);
		expect(isMcpServerAllowed(settings, "test/ordinary", "alpha")).toBe(true);
		expect(isMcpServerAllowed(settings, "test/restricted", "Alpha")).toBe(true);
		expect(isMcpServerAllowed(settings, undefined, "alpha")).toBe(true);
		cfgMcpDisableForModels.set(settings, [" "]);
		expect(isMcpServerAllowed(settings, "test/restricted", "alpha")).toBe(true);
	});

	it("removes registry, eval and advertised access on fallback and restores selection", async () => {
		const f = fixture();
		await f.tools.refreshMCPTools([f.tool]);
		const retained = f.agent.state.tools.find(tool => tool.name === f.tool.name)!;
		expect(f.tools.getToolForEvalBridge(f.tool.name)).toBeDefined();
		f.switchModel("restricted");
		await f.tools.reconcileHead();
		expect(f.tools.getAllToolNames()).not.toContain(f.tool.name);
		expect(f.tools.getActiveToolNames()).not.toContain(f.tool.name);
		expect(f.tools.getToolByName(f.tool.name)).toBeUndefined();
		expect(f.tools.getToolForEvalBridge(f.tool.name)).toBeUndefined();
		expect(() => retained.execute("retained", {}, undefined)).toThrow("unavailable");
		expect(f.calls()).toBe(0);
		await f.tools.refreshMCPTools([f.tool]);
		expect(f.tools.getToolByName(f.tool.name)).toBeUndefined();
		f.switchModel("ordinary");
		await f.tools.reconcileHead();
		expect(f.tools.getActiveToolNames()).toContain(f.tool.name);
		expect(f.tools.getToolForEvalBridge(f.tool.name)).toBeDefined();
	});

	it("restores tools discovered while the initial model is excluded", async () => {
		const f = fixture();
		f.switchModel("restricted");
		await f.tools.refreshMCPTools([f.tool]);
		expect(f.tools.getAllToolNames()).not.toContain(f.tool.name);
		f.switchModel("ordinary");
		await f.tools.reconcileHead();
		expect(f.tools.getActiveToolNames()).toContain(f.tool.name);
	});

	it("reconciles settings changes without affecting another session", async () => {
		const settings = policySettings();
		const first = fixture(settings);
		const second = fixture(settings);
		first.switchModel("restricted");
		await first.tools.refreshMCPTools([first.tool]);
		await second.tools.refreshMCPTools([second.tool]);
		expect(first.tools.getToolByName(first.tool.name)).toBeUndefined();
		expect(second.tools.getToolByName(second.tool.name)).toBeDefined();
		cfgMcpDisabledForMatchingModels.set(settings, []);
		await first.tools.proposeHeadRefresh();
		expect(first.tools.getActiveToolNames()).toContain(first.tool.name);
		cfgMcpDisabledForMatchingModels.set(settings, ["alpha"]);
		await first.tools.proposeHeadRefresh();
		expect(first.tools.getToolByName(first.tool.name)).toBeUndefined();
		expect(second.tools.getToolByName(second.tool.name)).toBeDefined();
	});

	it("denies MCP and exact skill resource fallback without issuing a read", async () => {
		let reads = 0;
		const manager = {
			getConnectedServers: () => ["alpha"],
			getServerResources: () => ({ resources: [{ uri: "skill://server-guide", name: "Guide" }], templates: [] }),
			ensureServerResources: async () => {},
			waitForPendingConnections: async () => {},
			readServerResource: async () => {
				reads++;
				return { contents: [{ uri: "skill://server-guide", text: "guide" }] };
			},
		} as unknown as MCPManagerApi;
		const url = parseInternalUrl("skill://server-guide");
		await expect(readMcpResource(manager, url, { exact: true, isServerAllowed: () => false })).rejects.toThrow(
			"unavailable",
		);
		expect(reads).toBe(0);
		expect((await readMcpResource(manager, url, { exact: true, isServerAllowed: () => true }))?.content).toBe(
			"guide",
		);
		expect(reads).toBe(1);
	});

	it("reads an allowed server when an excluded server advertises the same URI", async () => {
		const reads: string[] = [];
		const manager = {
			getConnectedServers: () => ["alpha", "beta"],
			getServerResources: () => ({ resources: [{ uri: "skill://shared", name: "Shared" }], templates: [] }),
			ensureServerResources: async () => {},
			waitForPendingConnections: async () => {},
			readServerResource: async (name: string) => {
				reads.push(name);
				return { contents: [{ uri: "skill://shared", text: "allowed" }] };
			},
		} as unknown as MCPManagerApi;
		const result = await readMcpResource(manager, parseInternalUrl("skill://shared"), {
			exact: true,
			isServerAllowed: name => name !== "alpha",
		});
		expect(result?.content).toBe("allowed");
		expect(reads).toEqual(["beta"]);
	});
});
