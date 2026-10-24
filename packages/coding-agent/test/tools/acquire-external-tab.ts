import {
	acquireBrowser,
	type BrowserKind,
	holdBrowser,
	releaseBrowser,
} from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import { acquireTab, type AcquireTabOptions } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";

export async function acquireExternalTab(
	name: string,
	kind: Exclude<BrowserKind, { kind: "headless" }>,
	options: AcquireTabOptions,
) {
	const browser = await acquireBrowser(kind, { cwd: process.cwd(), signal: options.signal });
	holdBrowser(browser);
	let acquired = false;
	try {
		const result = await acquireTab(name, browser, options);
		acquired = true;
		return result;
	} finally {
		await releaseBrowser(browser, {
			kill: !acquired && "subprocess" in browser && browser.subprocess !== undefined,
		});
	}
}
