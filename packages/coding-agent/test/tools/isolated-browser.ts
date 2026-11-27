import { afterAll, beforeAll, beforeEach, spyOn } from "bun:test";
import * as path from "node:path";
import { removeWithRetries, withTimeout } from "@oh-my-pi/pi-utils";
import { Process } from "@oh-my-pi/pi-natives";
import { launchHeadlessBrowser, type LaunchHeadlessResult } from "../../src/tools/browser/launch";
import * as shared from "../../src/tools/browser/shared-daemon";
import * as supervisor from "../../src/tools/browser/tab-supervisor";
import type { UnitLease } from "../../src/tools/browser/unit-lease";

/** Keep page-behavior suites off the user's persistent global profile; visibility has its own smoke. */
export function isolateBrowserOpens(): void {
	let fixture: Promise<LaunchHeadlessResult> | undefined;
	const install = () => {
		spyOn(shared, "ensureSharedBrowser").mockImplementation(async () => {
			fixture ??= launchHeadlessBrowser({ headless: true });
			const { wsEndpoint, userDataDir } = await fixture;
			if (!userDataDir) throw new Error("Isolated Chromium requires a disposable profile");
			return {
				wsEndpoint,
				daemonName: "isolated-browser",
				projectDir: userDataDir,
				runtimeDir: path.join(userDataDir, "test-runtime"),
				// The disposable Chromium is closed by this fixture, not by a daemon lease.
				lease: { release: async () => {} } as unknown as UnitLease,
			};
		});
		spyOn(supervisor, "showManagedTab").mockResolvedValue(undefined);
	};
	beforeAll(install);
	beforeEach(install);
	afterAll(async () => {
		try {
			await supervisor.releaseAllTabs({ kill: false });
			if (fixture) {
				const { browser, userDataDir } = await fixture;
				const pid = browser.process()?.pid;
				const children = pid === undefined ? [] : (Process.fromPid(pid)?.children() ?? []);
				try {
					await withTimeout(browser.close(), 3_000, "Isolated Chromium did not close");
				} catch (error) {
					if (pid === undefined) throw error;
					await Process.fromPid(pid)?.terminate({ group: true, gracefulMs: 1_000, timeoutMs: 2_000 });
				}
				await Promise.all(children.map(child => child.terminate({ group: true, gracefulMs: 0, timeoutMs: 2_000 })));
				if (userDataDir) await removeWithRetries(userDataDir);
			}
		} finally {
			spyOn(shared, "ensureSharedBrowser").mockRestore();
			spyOn(supervisor, "showManagedTab").mockRestore();
		}
	}, 30_000);
}
