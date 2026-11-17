import { prompt } from "@oh-my-pi/pi-utils";
import type { Settings } from "../../config/settings";
import type { EvalPreludeDefinition } from "../../eval/preludes";
import userSessionGuidance from "../../prompts/system/browser-user-session.md" with { type: "text" };
import x11Guidance from "../../prompts/system/browser-x11.md" with { type: "text" };
import browserCoreDescription from "../../prompts/tools/browser-core.md" with { type: "text" };
import browserDescription from "../../prompts/tools/browser.md" with { type: "text" };
import type { ToolSession } from "../../sdk";
// @ts-expect-error Bun imports this JavaScript source as text instead of evaluating its module shape.
import browserJavascript from "./prelude.js" with { type: "text" };
import browserPython from "./prelude.py" with { type: "text" };
import { isLoopbackRelayUrl } from "./relay/daemon";
import { cfgBrowserCdpUrl, cfgBrowserEnabled, cfgBrowserRelayUrl } from "./settings";

/** Render host-specific input guidance without assuming the browser runs beside omp. */
export function browserDocumentation(settings: Settings, platform: NodeJS.Platform = process.platform): string {
	return prompt.render(browserDescription, { x11Guidance: browserX11Guidance(settings, platform) });
}

function browserX11Guidance(settings: Settings, platform: NodeJS.Platform = process.platform): string | undefined {
	const remoteBrowser = [cfgBrowserCdpUrl.get(settings), cfgBrowserRelayUrl.get(settings)].some(
		url => typeof url === "string" && url.trim() !== "" && !isLoopbackRelayUrl(url.trim()),
	);
	return platform === "linux" || remoteBrowser ? x11Guidance.trim() : undefined;
}

/** Build the browser eval facade after an eval runtime first requests preludes. */
export function createBrowserPreludeDefinition(
	session: ToolSession,
	host: Pick<EvalPreludeDefinition, "invoke" | "status">,
): EvalPreludeDefinition {
	return {
		name: "browser",
		// Settings can change after this session's definition is built.
		get documentation() {
			return browserDocumentation(session.settings);
		},
		firstCallDocumentation: browserCoreDescription,
		get guidance() {
			return prompt.render(userSessionGuidance, { x11: browserX11Guidance(session.settings) }).trim();
		},
		javascript: browserJavascript,
		python: browserPython,
		exports: ["browser"],
		approval: "exec",
		enabled: () => cfgBrowserEnabled.get(session.settings),
		invoke: host.invoke,
		status: host.status,
	};
}
