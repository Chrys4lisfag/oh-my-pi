import type { SkillsSettings } from "./settings";
import type { Skill } from "./skills";

export function isSkillAdvertisementVisible(
	skill: Pick<Skill, "name" | "description" | "hide">,
	settings: SkillsSettings | undefined,
	model: string | undefined,
): boolean {
	return skill.hide !== true && isSkillAvailable(skill, settings, model);
}

export function isSkillAvailable(
	skill: Pick<Skill, "name" | "description">,
	settings: SkillsSettings | undefined,
	model: string | undefined,
): boolean {
	if (!model || !settings?.hideForModels?.some(value => matchesSubstring(model, value))) return true;
	return !settings.hideKeywords?.some(
		value => matchesSubstring(skill.name, value) || matchesSubstring(skill.description, value),
	);
}

function matchesSubstring(text: string, value: string): boolean {
	const needle = value.trim().toLowerCase();
	return needle.length > 0 && text.toLowerCase().includes(needle);
}
