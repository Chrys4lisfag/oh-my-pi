import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { AgentSession } from "../src/session/agent-session";
import type { AuthStorage } from "../src/session/auth-storage";
import { compactMergeHistoryBlocks, getCompactMergeArchive } from "../src/session/compact-merge-archive";
import { planCompactMerge } from "../src/session/compact-merge";
import { buildSessionContext } from "../src/session/session-context";
import { convertToLlm } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";
import { closeSessionIndex } from "../src/session/session-index";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
const imageData = Buffer.concat([
	Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6Y9sAAAAASUVORK5CYII=",
		"base64",
	),
	Buffer.alloc(2000),
]).toString("base64");
function images(messages: AgentMessage[]): string[] {
	return convertToLlm(messages).flatMap(message =>
		Array.isArray(message.content)
			? message.content.flatMap(block => (block.type === "image" ? [block.data] : []))
			: [],
	);
}

describe("compact merge media retention", () => {
	let root: string;
	let auth: AuthStorage;
	let session: AgentSession;
	let previous: SettingsTestState;
	beforeEach(async () => {
		previous = beginSettingsTest();
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-merge-media-"));
		setAgentDir(root);
		auth = createInMemoryAuthStorage();
		session = new AgentSession({
			agent: new Agent({
				initialState: { model: getBundledModel("openai", "gpt-4.1")!, systemPrompt: ["test"], tools: [] },
			}),
			sessionManager: SessionManager.create(root, path.join(root, "sessions")),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(auth, path.join(root, "models.yml")),
		});
	});
	afterEach(async () => {
		await session.dispose();
		auth.close();
		closeSessionIndex();
		closeModelCache();
		restoreSettingsTestState(previous);
		await fs.rm(root, { recursive: true, force: true });
	});
	async function seed() {
		const manager = session.sessionManager;
		const call = createAssistantMessage("Screenshot from retained partial turn");
		call.stopReason = "toolUse";
		call.content.push({ type: "toolCall", id: "old-image-call", name: "read", arguments: { path: "image.png" } });
		manager.appendMessage(call);
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "old-image-call",
			toolName: "read",
			isError: false,
			content: [
				{ type: "text", text: "Tool screenshot" },
				{ type: "image", data: imageData, mimeType: "image/png" },
			],
			timestamp: 2,
		});
		for (let i = 0; i < 100; i++) {
			manager.appendMessage({ role: "user", content: `old request ${i}`, timestamp: 3 + i * 2 });
			manager.appendMessage(createAssistantMessage("old answer " + i));
		}
		manager.appendMessage({ role: "user", content: "Newest short follow-up", timestamp: 300 });
		session.agent.replaceMessages(manager.buildSessionContext().messages);
		await manager.ensureOnDisk();
		await manager.flush();
	}
	it("packs a tool image preceding the first retained user turn and preserves it after restart and another merge", async () => {
		await seed();
		const manager = session.sessionManager;
		const ids = manager.getEntries().map(entry => entry.id);
		expect(images(session.messages)).toEqual([imageData]);
		const result = await session.compactMerge(40);
		expect(result.changed).toBe(true);
		expect(result.afterMessages).toBeLessThanOrEqual(40);
		expect(images(session.messages)).toEqual([imageData]);
		for (const id of ids) expect(manager.getEntry(id)).toBeDefined();
		const reopened = await SessionManager.open(session.sessionFile!);
		try {
			expect(images(reopened.buildSessionContext().messages)).toEqual([imageData]);
			const raw = await Bun.file(session.sessionFile!).text();
			expect(raw).toContain("blob:sha256:");
			const compaction = reopened.getBranch().findLast(entry => entry.type === "compaction");
			if (compaction?.type !== "compaction") throw new Error("missing compaction");
			const archive = getCompactMergeArchive(compaction.preserveData)!;
			const savedImage = archive.blocks.find(block => block.type === "image");
			expect(savedImage?.type).toBe("image");
			for (let i = 0; i < 40; i++) {
				reopened.appendMessage({ role: "user", content: `next ${i}`, timestamp: 400 + i * 2 });
				reopened.appendMessage(createAssistantMessage("next answer"));
			}
			reopened.appendMessage({ role: "user", content: "Current follow-up", timestamp: 600 });
			const next = planCompactMerge({
				branch: reopened.getBranch(),
				tokenizer: new Tokenizer(session.model),
				targetMessages: 40,
				resolveFrameData: data => reopened.resolveImageDataForContext(data),
			});
			expect(next.result.changed).toBe(true);
			const hydrated = compactMergeHistoryBlocks(next.preserveData, data =>
				reopened.resolveImageDataForContext(data),
			);
			expect(hydrated?.flatMap(block => (block.type === "image" ? [block.data] : []))).toEqual([imageData]);
			expect(images(buildSessionContext(reopened.getBranch(), reopened.getLeafId()).messages)).toEqual([imageData]);
		} finally {
			await reopened.close();
		}
	});
	it("lets the message budget outrank the preferred recent-token tail without dropping the newest turn", async () => {
		const manager = session.sessionManager;
		manager.appendMessage({ role: "user", content: "Long agentic turn", timestamp: 1 });
		for (let i = 0; i < 100; i++) manager.appendMessage(createAssistantMessage("Historical result " + i));
		const latest = manager.appendMessage({ role: "user", content: "Short newest request", timestamp: 300 });
		const plan = planCompactMerge({
			branch: manager.getBranch(),
			tokenizer: new Tokenizer(session.model),
			targetMessages: 20,
		});
		expect(plan.result.changed).toBe(true);
		expect(plan.firstKeptEntryId).toBe(latest);
		expect(plan.result.afterMessages).toBeLessThanOrEqual(20);
		expect(plan.summary).toContain("Historical result");
	});
	it("persists long packed text without truncation and externalizes its source images", async () => {
		const manager = session.sessionManager;
		const leaf = manager.appendMessage({ role: "user", content: "Latest request", timestamp: 1 });
		const longText = "Original archived text\\n".repeat(30000) + "ARCHIVE_END";
		const id = manager.appendCompaction("Archive", undefined, leaf, 100, {
			preserveData: {
				compactMergeArchive: {
					version: 1,
					blocks: [
						{ type: "text", text: longText },
						{ type: "image", data: imageData, mimeType: "image/png" },
					],
				},
			},
		});
		await manager.ensureOnDisk();
		await manager.flush();
		const raw = await Bun.file(manager.getSessionFile()!).text();
		expect(raw).toContain("blob:sha256:");
		expect(raw).not.toContain(imageData);
		const reopened = await SessionManager.open(manager.getSessionFile()!);
		try {
			const entry = reopened.getEntry(id);
			if (entry?.type !== "compaction") throw new Error("Missing archived entry");
			const blocks = compactMergeHistoryBlocks(entry.preserveData, data =>
				reopened.resolveImageDataForContext(data),
			);
			expect(blocks).toEqual([
				{ type: "text", text: longText },
				{ type: "image", data: imageData, mimeType: "image/png" },
			]);
		} finally {
			await reopened.close();
		}
	});
	it("rejects missing archive image blobs rather than replacing them with text", () => {
		const data = "blob:sha256:" + "a".repeat(64);
		const preserveData = {
			compactMergeArchive: { version: 1, blocks: [{ type: "image", data, mimeType: "image/png" }] },
		};
		expect(compactMergeHistoryBlocks(preserveData)?.[0]).toEqual({ type: "image", data, mimeType: "image/png" });
		expect(() => compactMergeHistoryBlocks(preserveData, () => undefined)).toThrow("unavailable");
	});
});
