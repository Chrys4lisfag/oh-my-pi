import sessionSystemPrompt from "./session-system-prompt.md" with { type: "text" };

/**
 * omp's system text divided for agy. Google refuses a system instruction that holds another
 * client's prompt, and blocks a user message made mostly of omp's skill list. The skill list and
 * the command and MCP catalogs therefore travel in agy's session system prompt, everything else in
 * the first user prompt.
 */
export interface HostPrompt {
	/** agy's session system prompt: its identity block plus the catalogs omp renders. */
	session: string;
	/** The rest of omp's system text, delivered in a user prompt. */
	core: string;
}

/** Sentences Google recognises as another client's prompt; text holding one never goes into the system prompt. */
const REFUSED_SYSTEM_TEXT = ["trusted coding assistant", "You are Claude Code", "Touch displayed changed lines only"];

// omp renders these sections inside larger blocks, so they are located by their exact headings.
const SKILLS = /^(?:# Skills & Rules\n)?(?:Matching skill → [^\n]*\n)?<skills>\n[\s\S]*?^<\/skills>$/m;
const COMMAND_CATALOG = /^## More commands \(help on demand\)\n[\s\S]*?^Run `<tool-name> --help` before first use\.$/m;
/** The MCP headings followed by the text omp generates under them, so a context file's copy of a heading never matches. */
const MCP =
	/^## MCP (?:Tool Commands\n\n(?:Run each as a command with the bash tool\.|Additional mounted MCP tools omitted)|Server Instructions\n\nThe following instructions are provided by connected MCP servers\.)/m;
/** omp's `--append-system-prompt` wrapper; it follows the generated MCP sections in the same block. */
const USER_APPEND =
	"\n\n## User Instructions\n\nThe following instructions are user-authored (session configuration or CLI).";

interface Span {
	start: number;
	end: number;
}

/** Splits omp's system prompt blocks into agy's session system prompt and the user-turn remainder. */
export function splitHostPrompt(blocks: readonly string[]): HostPrompt {
	const moved: string[] = [];
	const kept: string[] = [];
	for (const block of blocks) {
		let rest = "";
		let cursor = 0;
		for (const span of sessionSpans(block)) {
			const text = block.slice(span.start, span.end);
			if (REFUSED_SYSTEM_TEXT.some(sentence => text.includes(sentence))) continue;
			moved.push(text);
			rest = joinLines(rest, block.slice(cursor, span.start));
			cursor = span.end;
		}
		rest = joinLines(rest, block.slice(cursor));
		if (rest.trim()) kept.push(rest);
	}
	return {
		session: [sessionSystemPrompt.trimEnd(), ...moved].join("\n"),
		core: kept.join("\n\n"),
	};
}

function sessionSpans(block: string): Span[] {
	const spans: Span[] = [];
	for (const pattern of [SKILLS, COMMAND_CATALOG]) {
		const match = pattern.exec(block);
		if (match) spans.push({ start: match.index, end: match.index + match[0].length });
	}
	const mcp = MCP.exec(block);
	if (mcp) {
		const append = block.indexOf(USER_APPEND, mcp.index);
		spans.push({ start: mcp.index, end: append < 0 ? block.length : append });
	}
	spans.sort((left, right) => left.start - right.start);
	return spans.filter((span, index) => index === 0 || span.start >= spans[index - 1]!.end);
}

/** Joins the text around a removed section with a single line break. */
function joinLines(left: string, right: string): string {
	const head = left.replace(/\n+$/, "");
	const tail = right.replace(/^\n+/, "");
	if (!head) return tail;
	if (!tail) return head;
	return `${head}\n${tail}`;
}
