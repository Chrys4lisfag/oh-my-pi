import { describe, expect, it } from "bun:test";
import { YAML } from "bun";
import { decodeMessageEdit, encodeMessageEdit, MessageEditDocumentError } from "../../src/session/session-edit-codec";

describe("message edit documents", () => {
	it("uses exact Markdown for plain and single-block text", () => {
		const text = "# Heading\n\n```ts\n  const x = 1;\n```\n";
		expect(encodeMessageEdit(text)).toEqual({ document: text, extension: ".md" });
		const original = [{ type: "text", text, signature: "private" }];
		const encoded = encodeMessageEdit(original);
		expect(encoded).toEqual({ document: text, extension: ".md" });
		expect(decodeMessageEdit(original, encoded.extension, "changed")).toEqual([{ ...original[0], text: "changed" }]);
	});

	it.each([
		"  indented first\nnext",
		"   ",
		"",
		"\n",
		"\n\n",
		"text\n",
		"text\n\n",
		"\n  x",
		"Text:\n\n```js\n  const a = 1;\n```",
		"a\r\nb",
		"\tindent",
	])("round-trips text exactly: %j", text => {
		const original = [
			{ type: "text", text },
			{ type: "image", data: "private-image", mimeType: "image/png" },
		];
		const encoded = encodeMessageEdit(original);
		expect(decodeMessageEdit(original, encoded.extension, encoded.document)).toEqual(original);
		expect(encoded.document).not.toContain("private-image");
	});

	it("edits thinking, text and tool arguments without exposing opaque content", () => {
		const original = [
			{ type: "thinking", thinking: "Reason\ncarefully", thinkingSignature: "secret-signature" },
			{ type: "text", text: "# Reply\n\nParagraph", metadata: { private: true } },
			{
				type: "toolCall",
				id: "call-1",
				name: "read",
				arguments: { path: "file.ts", count: 2 },
				signature: "private",
			},
			{ type: "image", mimeType: "image/png", data: "private-image" },
			{ type: "futureBlock", encrypted: "opaque" },
		];
		const encoded = encodeMessageEdit(original);
		expect(encoded.document).toContain("thinking: |2-");
		expect(encoded.document).not.toContain("secret-signature");
		expect(encoded.document).not.toContain("private-image");
		const edited = encoded.document
			.replace("carefully", "differently")
			.replace("Paragraph", "Changed")
			.replace("file.ts", "other.ts");
		const result = decodeMessageEdit(original, ".yml", edited);
		expect(result).toEqual([
			{ ...original[0], thinking: "Reason\ndifferently" },
			{ ...original[1], text: "# Reply\n\nChanged" },
			{ ...original[2], arguments: { path: "other.ts", count: 2 } },
			original[3],
			original[4],
		]);
	});

	it("rejects duplicate keys and unknown YAML tags before applying edits", () => {
		const original = [
			{ type: "text", text: "hello" },
			{ type: "toolCall", id: "call", name: "read", arguments: { path: "file.ts" } },
		];
		const encoded = encodeMessageEdit(original);
		const invalid = [
			encoded.document.replace("version: 1", "version: 1\nversion: 1"),
			encoded.document.replace("type: text", "type: text\n    type: text"),
			encoded.document.replace("arguments:", "arguments:\n      duplicate: 1\n      duplicate: 2"),
			encoded.document.replace("version: 1", "version: !invalid 1"),
			encoded.document.replace("text: |2-", "text: !invalid |2-"),
		];
		for (const document of invalid) {
			expect(() => decodeMessageEdit(original, ".yml", document)).toThrow(MessageEditDocumentError);
		}
	});

	it("rejects malformed, deleted, reordered and invented fields", () => {
		const original = [
			{ type: "text", text: "hello" },
			{ type: "image", data: "private" },
		];
		const encoded = encodeMessageEdit(original);
		const invalid = [
			"not YAML: [",
			"ignored: anything",
			encoded.document.replace("version: 1", "version: 2"),
			encoded.document.replace("index: 1", "index: 0"),
			`${encoded.document}invented: true\n`,
			encoded.document.replace("type: opaque", "type: text"),
			encoded.document.replace("type: opaque", "type: opaque\n    data: hacked"),
		];
		const parsed = YAML.parse(encoded.document) as { version: number; parts: unknown[] };
		parsed.parts.pop();
		invalid.push(YAML.stringify(parsed));
		for (const text of invalid)
			expect(() => decodeMessageEdit(original, ".yml", text)).toThrow(MessageEditDocumentError);
	});
});
