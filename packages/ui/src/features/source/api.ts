import type {
	Command,
	CommandInput,
	CommandOutput,
	SourceCitation,
} from '@novelive/creator/contract'
export const call = <K extends Command>(name: K, input: CommandInput<K>) =>
	window.novelive.call(name, input).promise
export type Paragraph = CommandOutput<'bibleAssets.sourcePage'>['items'][number]
export type Hit = CommandOutput<'source.resolveCitation'>['highlights'][number]
export type Series = CommandOutput<'crew.series'>
export type Position = { workId: string; chapterId: string }
export const chapterKey = ({ workId, chapterId }: Position) =>
	workId + ':' + chapterId
export function directory(series: Series) {
	return series.volumes.map((volume) => ({
		...volume,
		chapters: volume.works.flatMap((work) =>
			work.chapters.map((ch) => ({
				...ch,
				workId: work.workId,
				chapterId: chapterKey({ workId: work.workId, chapterId: ch.chapterId }),
				original: ch.chapterId,
				numberLabel: String(ch.readingOrder).padStart(2, '0'),
			})),
		),
	}))
}
export async function resolved(workId: string, citation: SourceCitation) {
	return call('source.resolveCitation', { workId, citation })
}
