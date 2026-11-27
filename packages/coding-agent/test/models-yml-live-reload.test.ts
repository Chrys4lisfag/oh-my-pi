/**
 * Regression: edit `models.yml`, open `/models` — the new provider is missing;
 * close the menu and open it again — now it is there.
 *
 * The registry only re-read `models.yml` as part of `refresh()`, which is async
 * and gated behind full discovery, while the hub paints synchronously from the
 * snapshot it already has. The first open therefore showed the config as it was
 * at startup; by the second open the async refresh had landed.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createModelBrowserSource } from "@oh-my-pi/pi-coding-agent/modes/model-browser-source";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelHub } from "../src/ui/overlays/pickers/model-hub";
import { initTheme } from "../src/ui/theme/service";
import { mountLayer } from "./helpers/layer-terminal";

function providerBlock(id: string, host: string): string {
	return [
		`  ${id}:`,
		`    baseUrl: "https://${host}/v1"`,
		"    api: openai-completions",
		"    auth: none",
		"    discovery:",
		"      type: openai-models-list",
		"",
	].join("\n");
}

describe("models.yml edits without restarting omp", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelsYml: string;
	let registry: ModelRegistry;

	beforeEach(async () => {
		initTheme();
		tempDir = TempDir.createSync("@pi-models-yml-live-");
		modelsYml = path.join(tempDir.path(), "models.yml");
		await Bun.write(modelsYml, `providers:\n${providerBlock("first-vuln", "first.example")}`);
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		registry = new ModelRegistry(authStorage, modelsYml, {
			cacheDbPath: path.join(tempDir.path(), "models.db"),
			// Never let discovery reach the network in this test.
			fetch: (async () =>
				new Response(JSON.stringify({ data: [] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				})) as unknown as typeof fetch,
		});
	});

	afterEach(() => {
		authStorage?.close();
		tempDir.removeSync();
	});

	async function addSecondProvider(): Promise<void> {
		const current = await Bun.file(modelsYml).text();
		await Bun.write(modelsYml, current + providerBlock("second-vuln", "second.example"));
	}

	/** Paints the hub's first frame, before any async discovery the hub starts can land. */
	function firstHubPaint(): string {
		const hub = mountLayer(
			() =>
				ModelHub({
					source: createModelBrowserSource(Settings.isolated({})),
					registry,
					scopedModels: [],
					callbacks: { onAssign: () => {}, onUnassign: () => {}, onLoginRequest: () => {}, onCancel: () => {} },
					terminalRows: () => 40,
				}),
			{ columns: 220, rows: 40 },
		);
		try {
			return hub.text();
		} finally {
			hub.dispose();
		}
	}

	it("reloadConfigFromDisk picks up a new provider without any network work", async () => {
		expect(registry.getDiscoverableProviders()).toContain("first-vuln");
		expect(registry.getDiscoverableProviders()).not.toContain("second-vuln");

		await addSecondProvider();
		expect(registry.reloadConfigFromDisk()).toBe(true);
		expect(registry.getDiscoverableProviders()).toContain("second-vuln");
		// Idempotent: an unchanged fingerprint is a no-op, so opening the hub
		// repeatedly does not re-parse or re-emit model updates.
		expect(registry.reloadConfigFromDisk()).toBe(false);
	});

	it("shows a provider added while omp was running on the FIRST hub open", async () => {
		await addSecondProvider();

		// First paint only — no awaiting the async discovery that used to be
		// the only thing that re-read the file.
		expect(firstHubPaint()).toContain("second-vuln");
	});

	it("forces the first hub paint to reload even when an edit preserves mtime", async () => {
		// Establish an exactly representable timestamp and make it the registry's
		// baseline; fs.utimes rounds sub-millisecond values on Windows.
		const fixedSeconds = Math.floor(Date.now() / 1000) - 10;
		fs.utimesSync(modelsYml, fixedSeconds, fixedSeconds);
		expect(registry.reloadConfigFromDisk({ force: true })).toBe(true);
		const before = fs.statSync(modelsYml);
		await addSecondProvider();
		// Reproduce atomic/editor save behavior that defeats an mtime-only gate.
		fs.utimesSync(modelsYml, before.atime, before.mtime);
		expect(fs.statSync(modelsYml).mtimeMs).toBe(before.mtimeMs);

		expect(firstHubPaint()).toContain("second-vuln");
	});
});
