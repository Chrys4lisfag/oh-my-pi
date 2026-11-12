import type { Settings } from "../config/settings";
import { cfgMcpDisableForModels, cfgMcpDisabledForMatchingModels } from "./settings";

export function isMcpServerAllowed(settings: Settings, model: string | undefined, server: string): boolean {
	if (!model || !cfgMcpDisabledForMatchingModels.get(settings).includes(server)) return true;
	const selector = model.toLowerCase();
	return !cfgMcpDisableForModels.get(settings).some(value => {
		const pattern = value.trim().toLowerCase();
		return pattern.length > 0 && selector.includes(pattern);
	});
}

export function isMcpToolAllowed(
	settings: Settings,
	model: string | undefined,
	tool: { readonly name?: string; readonly mcpServerName?: unknown },
): boolean {
	return typeof tool.mcpServerName !== "string" || isMcpServerAllowed(settings, model, tool.mcpServerName);
}

/** Guard retained request snapshots as well as newly resolved tools. */
export function guardMcpTool<T extends { readonly mcpServerName?: unknown; execute: (...args: never[]) => unknown }>(
	tool: T,
	allowed: (server: string) => boolean,
): T {
	if (typeof tool.mcpServerName !== "string") return tool;
	const server = tool.mcpServerName;
	return new Proxy(tool, {
		get(target, property) {
			if (property !== "execute") return Reflect.get(target, property, target);
			return (...args: never[]) => {
				if (!allowed(server)) throw new Error(`MCP server "${server}" is unavailable for the current model.`);
				return target.execute(...args);
			};
		},
	});
}
