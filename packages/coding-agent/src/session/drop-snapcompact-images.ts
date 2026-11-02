import { escapeArchiveText } from "./compact-merge";
import { prompt } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import summaryTemplate from "../prompts/system/drop-snapcompact-images.md" with { type: "text" };
import type { CompactionEntry, SessionEntry } from "./session-entries";

export interface SnapcompactImageReplacement {
	entry: CompactionEntry;
	archive: snapcompact.Archive;
	summary: string;
	preserveData: Record<string, unknown> | undefined;
}

export function planDropSnapcompactImages(
	branch: readonly SessionEntry[],
	artifactId?: string,
): { replacements: SnapcompactImageReplacement[]; imagesDropped: number } {
	const replacements: SnapcompactImageReplacement[] = [];
	let imagesDropped = 0;
	for (const entry of branch) {
		if (entry.type !== "compaction") continue;
		const archive = snapcompact.getPreservedArchive(entry.preserveData);
		if (!archive) continue;
		const count = archive.frames.length + (archive.withoutThinking?.archive.frames.length ?? 0);
		if (count === 0) continue;
		imagesDropped += count;
		const edges = snapcompact.archiveSourceText({ ...archive, text: undefined, frames: [] });
		replacements.push({
			entry,
			archive,
			summary: prompt.render(summaryTemplate, {
				edges: edges ? escapeArchiveText(edges) : undefined,
				artifactId,
			}),
			preserveData: snapcompact.stripPreservedArchive(entry.preserveData),
		});
	}
	return { replacements, imagesDropped };
}

export function snapcompactImagesRecovery(
	sessionId: string,
	replacements: readonly SnapcompactImageReplacement[],
	resolveFrameData: (data: string) => snapcompact.LazyFrameData | undefined,
): string {
	const frames = replacements.flatMap(({ entry, archive }) => {
		const views = [
			{ variant: "main", archive },
			...(archive.withoutThinking ? [{ variant: "withoutThinking", archive: archive.withoutThinking.archive }] : []),
		];
		return views.flatMap(view =>
			view.archive.frames.map((frame, index) => {
				const data = resolveFrameData(frame.data)?.read();
				if (!data || data.startsWith("blob:")) {
					throw new Error(`Cannot save Snapcompact recovery: missing frame ${entry.id}/${view.variant}/${index}.`);
				}
				return { entryId: entry.id, variant: view.variant, index, frame: { ...frame, data } };
			}),
		);
	});
	return JSON.stringify(
		{
			kind: "snapcompact-images-recovery",
			version: 1,
			sessionId,
			entries: replacements.map(({ entry }) => entry),
			frames,
		},
		null,
		2,
	);
}
