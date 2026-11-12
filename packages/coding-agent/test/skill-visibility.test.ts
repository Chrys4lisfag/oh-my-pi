import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import { SkillDescriptionCatalog } from "@oh-my-pi/pi-coding-agent/extensibility/skill-descriptions";
import {
	isSkillAdvertisementVisible,
	isSkillAvailable,
} from "@oh-my-pi/pi-coding-agent/extensibility/skill-visibility";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { buildSystemPrompt } from "@oh-my-pi/pi-coding-agent/system-prompt";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { SkillProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/skill-protocol";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

const skill: Skill = {
	name: "release-helper",
	description: "Deploy with literal [release]* instructions",
	filePath: "/skills/release-helper/SKILL.md",
	baseDir: "/skills/release-helper",
	source: "test",
};

afterEach(() => {
	vi.restoreAllMocks();
});

describe("skill advertisement visibility", () => {
	it("matches case-insensitive literal substrings in model id, provider/id, name and description", () => {
		expect(
			isSkillAdvertisementVisible(skill, { hideForModels: ["MODEL"], hideKeywords: ["HELPER"] }, "vendor/model-x"),
		).toBe(false);
		expect(
			isSkillAdvertisementVisible(
				skill,
				{ hideForModels: ["VENDOR/MODEL"], hideKeywords: ["[RELEASE]*"] },
				"vendor/model-x",
			),
		).toBe(false);
		expect(
			isSkillAdvertisementVisible(
				skill,
				{ hideForModels: ["vendor"], hideKeywords: ["release.*"] },
				"vendor/model-x",
			),
		).toBe(true);
		expect(
			isSkillAdvertisementVisible(
				skill,
				{ hideForModels: ["model.*"], hideKeywords: ["release"] },
				"vendor/model-x",
			),
		).toBe(true);
	});

	it("requires both lists, a matching model, and nonempty entries", () => {
		for (const settings of [
			undefined,
			{},
			{ hideKeywords: ["release"] },
			{ hideForModels: ["model"] },
			{ hideForModels: ["other"], hideKeywords: ["release"] },
			{ hideForModels: ["", " "], hideKeywords: ["release"] },
			{ hideForModels: ["model"], hideKeywords: ["", " "] },
		]) {
			expect(isSkillAdvertisementVisible(skill, settings, "vendor/model")).toBe(true);
		}
		expect(
			isSkillAdvertisementVisible(skill, { hideForModels: ["model"], hideKeywords: ["release"] }, undefined),
		).toBe(true);
		expect(isSkillAdvertisementVisible({ ...skill, hide: true }, {}, "other")).toBe(false);
	});

	it("keeps manual hiding advertisement-only but denies matching model keywords", () => {
		const manual = { ...skill, hide: true };
		expect(isSkillAvailable(manual, {}, "vendor/model")).toBe(true);
		expect(isSkillAdvertisementVisible(manual, {}, "vendor/model")).toBe(false);
		expect(isSkillAvailable(manual, { hideForModels: ["model"], hideKeywords: ["helper"] }, "vendor/model")).toBe(
			false,
		);
	});

	it("isolates URI denial, completions and unknown-name inventories by the calling model", async () => {
		const allowed = { ...skill, name: "allowed", description: "Ordinary workflow" };
		const skills = [skill, allowed];
		let model = "vendor/claude";
		const policy = { hideForModels: ["claude"], hideKeywords: ["release"] };
		const session = {
			skills,
			isSkillAvailable: (entry: Skill) => isSkillAvailable(entry, policy, model),
			skillRediscoveryHost: () => ({ skills }),
		} as unknown as ToolSession;
		const context = { skills, session };
		const handler = new SkillProtocolHandler();
		for (const uri of ["skill://release-helper", "skill://release-helper/SKILL.md"]) {
			await expect(handler.resolve(parseInternalUrl(uri), context)).rejects.toThrow(
				"Skill unavailable for the active model",
			);
			await expect(handler.locate(parseInternalUrl(uri), context, { create: true })).rejects.toThrow(
				"Skill unavailable for the active model",
			);
		}
		await expect(handler.locate(parseInternalUrl("skill://missing"), context, { localOnly: true })).rejects.toThrow(
			"Available: allowed",
		);
		expect((await handler.complete("", context)).map(entry => entry.value)).toEqual(["allowed"]);
		expect((await handler.complete("", { skillCompletions: [allowed] })).map(entry => entry.value)).toEqual([
			"allowed",
		]);
		model = "vendor/other";
		expect((await handler.complete("", context)).map(entry => entry.value)).toEqual(["release-helper", "allowed"]);
		expect(skills).toHaveLength(2);
	});

	it("filters original descriptions before compression even with the model display disabled", async () => {
		const catalog = new SkillDescriptionCatalog();
		const render = spyOn(catalog, "render");
		const { systemPrompt } = await buildSystemPrompt({
			cwd: process.cwd(),
			contextFiles: [],
			activeRepoContext: null,
			workspaceTree: { rootPath: process.cwd(), rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			systemPromptTemplate: "{{#each skills}}{{name}}: {{description}}{{/each}}",
			skills: [skill, { ...skill, name: "visible", description: "Safe instructions" }],
			skillDescriptions: catalog,
			skillsSettings: { hideForModels: ["model"], hideKeywords: ["[release]*"] },
			model: "vendor/model",
			includeModelInPrompt: false,
			toolNames: ["read"],
		});
		expect(render).toHaveBeenCalledWith([expect.objectContaining({ name: "visible" })]);
		expect(systemPrompt.join("\n")).toContain("visible");
		expect(systemPrompt.join("\n")).not.toContain("release-helper");
	});
});
