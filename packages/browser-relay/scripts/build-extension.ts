/**
 * Builds the omp extension. `bun scripts/build-extension.ts` writes `dist/extension/`, the GitHub release ZIP, and the
 * CLI's embedded copy for `omp browser-relay install`; `--embedded` writes only the embedded copy. That copy is
 * generated, not committed: `bun install` writes it for source checkouts, and binary and npm builds embed it through
 * {@link generateEmbeddedExtension}.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import {
	stampRelayExtensionManifest,
	stampRelayExtensionScript,
} from "../../coding-agent/src/tools/browser/relay/protocol";

const root = path.resolve(import.meta.dir, "..");
const source = path.join(root, "extension");
const dist = path.join(root, "dist");
/** Where the CLI reads the embedded copy in a source checkout (see extension-files.ts). */
const embeddedFile = path.resolve(root, "../coding-agent/src/tools/browser/relay/extension.generated.json");

if (import.meta.main) {
	if (process.argv.includes("--embedded")) {
		await generateEmbeddedExtension();
		console.log(`Generated ${embeddedFile}`);
	} else {
		await buildRelease();
	}
}

/**
 * Bundle the unstamped extension and write it to `extension.generated.json` as `{ build, files }`, binary files
 * base64-encoded. Returns the JSON text written.
 */
export async function generateEmbeddedExtension(): Promise<string> {
	const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "omp-relay-extension-"));
	try {
		await bundleExtension(scratch);
		return (await writeEmbedded(scratch)).json;
	} finally {
		await fs.rm(scratch, { recursive: true, force: true });
	}
}

/** `dist/extension/`, the pre-stamped release ZIP, and the embedded copy. */
async function buildRelease(): Promise<void> {
	const distExtension = path.join(dist, "extension");
	await fs.rm(dist, { recursive: true, force: true });
	await bundleExtension(distExtension);
	const { build } = await writeEmbedded(distExtension);
	// Only the release ZIP is pre-stamped. CLI installs stamp their own version with this build.
	const manifest = path.join(distExtension, "manifest.json");
	const background = path.join(distExtension, "background.js");
	const { version: ompVersion } = await Bun.file(path.join(root, "../coding-agent/package.json")).json();
	const [unstampedManifest, unstampedScript] = await Promise.all([
		Bun.file(manifest).text(),
		Bun.file(background).text(),
	]);
	await Promise.all([
		Bun.write(manifest, stampRelayExtensionManifest(unstampedManifest, ompVersion)),
		Bun.write(background, stampRelayExtensionScript(unstampedScript, ompVersion, build)),
	]);
	const zipPath = path.join(dist, "omp-browser-relay-extension.zip");
	const packaged = await packageExtension(distExtension, zipPath);
	if (!packaged.ok) {
		console.error("could not package the extension; tried:");
		for (const line of packaged.tried) console.error(`  ${line}`);
		process.exit(1);
	}
	console.log(`Built:\n  ${distExtension}\n  ${zipPath} (via ${packaged.via})\n  ${embeddedFile}`);
}

/** Bundle the extension's scripts and copy its static files into `outDir`, unstamped. */
async function bundleExtension(outDir: string): Promise<void> {
	await fs.mkdir(outDir, { recursive: true });
	await Promise.all([
		bundle(outDir, "background.ts", "background", "iife"),
		bundle(outDir, "panel/main.tsx", "panel", "esm"),
		bundle(outDir, "overlay/main.ts", "overlay", "iife"),
		bundle(outDir, "teach/recorder.ts", "recorder", "iife"),
		bundle(outDir, "offscreen/main.ts", "offscreen", "iife"),
	]);

	const staticFiles = [
		"manifest.json",
		"panel.html",
		"offscreen.html",
		...new Bun.Glob("icons/*.png").scanSync({ cwd: source }),
	];
	await Promise.all([
		...staticFiles.map(name => Bun.write(path.join(outDir, name), Bun.file(path.join(source, name)))),
		Bun.write(path.join(outDir, "LICENSE"), Bun.file(path.resolve(root, "../../LICENSE"))),
	]);
	for (const name of ["panel.css", "icons/omp-16.png", "icons/omp-32.png", "icons/omp-48.png", "icons/omp-128.png"]) {
		if (!(await Bun.file(path.join(outDir, name)).exists())) throw new Error(`Missing extension file: ${name}`);
	}
}

/** Write the unstamped extension in `extensionDir` to {@link embeddedFile}; returns its build id and the JSON text. */
async function writeEmbedded(extensionDir: string): Promise<{ build: string; json: string }> {
	const names = [...new Bun.Glob("**/*").scanSync({ cwd: extensionDir, dot: true })]
		.map(name => name.replaceAll(path.sep, "/"))
		.sort();
	const files: Record<string, string | { base64: string }> = {};
	for (const name of names) {
		const file = Bun.file(path.join(extensionDir, name));
		const isText = name === "LICENSE" || /\.(?:css|html|js|json|map|svg|txt)$/.test(name);
		files[name] = isText ? await file.text() : { base64: Buffer.from(await file.arrayBuffer()).toBase64() };
	}
	const build = await buildId(extensionDir, names);
	const json = JSON.stringify({ build, files });
	await Bun.write(embeddedFile, json);
	return { build, json };
}

/** First 16 hex chars of SHA-256 over each unstamped file's name and bytes, in `names` order. */
async function buildId(extensionDir: string, files: readonly string[]): Promise<string> {
	const hasher = new Bun.CryptoHasher("sha256");
	for (const name of files) {
		hasher.update(`${name}\0`);
		hasher.update(new Uint8Array(await Bun.file(path.join(extensionDir, name)).arrayBuffer()));
		hasher.update("\0");
	}
	return hasher.digest("hex").slice(0, 16);
}

async function bundle(outDir: string, entry: string, name: string, format: "iife" | "esm"): Promise<void> {
	const result = await Bun.build({
		entrypoints: [path.join(source, entry)],
		outdir: outDir,
		target: "browser",
		format,
		naming: { entry: `${name}.[ext]` },
		minify: name === "panel",
		define: { "process.env.NODE_ENV": JSON.stringify("production") },
	});
	if (!result.success) throw new AggregateError(result.logs, `Failed to bundle ${entry}`);
	if (!(await Bun.file(path.join(outDir, `${name}.js`)).exists())) {
		throw new Error(`Bundling ${entry} did not produce ${name}.js`);
	}
}

/**
 * Package `extensionDir` into `archivePath` with whatever archiver the host has.
 *
 * `zip` is not present on a stock Windows box (nor on many minimal Linux
 * images), which failed the whole workspace build here rather than just this
 * artifact. Tried in order: Info-ZIP, 7-Zip, then PowerShell's
 * `Compress-Archive`. All three produce a flat zip rooted at the extension
 * directory, which is what Chrome expects.
 */
async function packageExtension(
	extensionDir: string,
	archivePath: string,
): Promise<{ ok: true; via: string } | { ok: false; tried: string[] }> {
	await fs.rm(archivePath, { force: true });
	const attempts: Array<{ via: string; run: () => Promise<{ exitCode: number; stderr: string }> }> = [
		{
			via: "zip",
			run: async () => {
				const r = await $`zip -qr ${archivePath} .`.cwd(extensionDir).nothrow().quiet();
				return { exitCode: r.exitCode, stderr: r.stderr.toString() };
			},
		},
		{
			via: "7z",
			run: async () => {
				const r = await $`7z a -tzip -bso0 -bsp0 ${archivePath} .`.cwd(extensionDir).nothrow().quiet();
				return { exitCode: r.exitCode, stderr: r.stderr.toString() };
			},
		},
		{
			via: "Compress-Archive",
			run: async () => {
				const r =
					await $`powershell -NoProfile -NonInteractive -Command ${`Compress-Archive -Path '${extensionDir}\\*' -DestinationPath '${archivePath}' -Force`}`
						.nothrow()
						.quiet();
				return { exitCode: r.exitCode, stderr: r.stderr.toString() };
			},
		},
	];
	const tried: string[] = [];
	for (const attempt of attempts) {
		let result: { exitCode: number; stderr: string };
		try {
			result = await attempt.run();
		} catch (error) {
			// A missing binary rejects instead of exiting non-zero.
			tried.push(`${attempt.via}: ${error instanceof Error ? error.message : String(error)}`);
			continue;
		}
		if (result.exitCode === 0 && (await Bun.file(archivePath).exists())) {
			return { ok: true, via: attempt.via };
		}
		tried.push(`${attempt.via}: exit ${result.exitCode}${result.stderr ? ` ${result.stderr.trim()}` : ""}`);
	}
	return { ok: false, tried };
}
