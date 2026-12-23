import type { CommandInput, CommandOutput } from '@novelive/creator/contract'
import type { Target } from '../series'

export type Inspection = CommandOutput<'import.inspect'>
export type Encoding = CommandInput<'import.inspect'>['encoding']
export type Stage = 'read' | 'parse' | 'build' | 'copy'
export type Draft = {
	paths: string[]
	folder: string
	title: string
	series: string
	ownership: 'single' | 'join' | 'new'
	target?: Target
	order?: number
	adaptation: 'balanced' | 'faithful' | 'condensed'
	language: string
	preset: string
	requirements: string
	style?: string
	encoding?: Encoding
}

export const blank: Draft = {
	paths: [],
	folder: '',
	title: '',
	series: '',
	ownership: 'single',
	adaptation: 'balanced',
	language: 'zh-CN',
	preset: 'default',
	requirements: '',
}
export const choose = () => window.novelive.pickFiles('source')
export const folder = () => window.novelive.pickFolder()
export const pathFor = (file: File) => window.novelive.filePathForFile?.(file)
export const preflight = () =>
	window.novelive.call('config.preflight', {}).promise
export const series = async (id: string) => {
	const item = (
		await window.novelive.call('library.list', {}).promise
	).works.find((w) => w.workId === id)
	if (!item?.project) throw new Error('Missing series')
	const view = await window.novelive.call('crew.series', { workId: id }).promise
	return {
		projectDir: item.project.directory,
		title: view.title,
		seriesId: view.seriesId,
		workId: id,
		volumeCount: view.totals.volumes,
		works: view.totals.works,
	}
}
export async function settings() {
	const [config, presets, library] = await Promise.all([
		window.novelive.call('config.get', {}).promise,
		window.novelive.call('workflow.presets.list', {}).promise,
		window.novelive.call('styleLibrary.list', {}).promise,
	])
	if ('configError' in config) throw new Error('Invalid configuration')
	const defaults = config.creationDefaults
	const styles = await Promise.all(
		library.styles
			.filter((style) => style.status === 'ready')
			.map(async (item) => {
				const file = item.references[0]?.file
				if (!file) return { name: item.name, id: item.id }
				const src = await window.novelive.call('styleLibrary.readFile', {
					styleId: item.id,
					file,
				}).promise
				return {
					name: item.name,
					id: item.id,
					url: `data:${src.mimeType};base64,${src.bytesBase64}`,
				}
			}),
	)
	return {
		projectDir: config.projectDir,
		defaults,
		presets: presets.presets.map((p) => p.name),
		styles,
	}
}
export function inspect(paths: string[], encoding?: Encoding) {
	return window.novelive.call('import.inspect', {
		sourcePath: paths[0],
		sourcePaths: paths,
		...(encoding ? { encoding } : {}),
	})
}
export const forget = (parseRef: string) =>
	window.novelive.call('import.discardParse', { parseRef }).promise
export function create(
	d: Draft,
	parseRef: string | undefined,
	requestId: string,
	progress: (step: Stage) => void,
) {
	const target = d.ownership === 'join' ? d.target : undefined
	const folder = target?.projectDir ?? d.folder.trim()
	const off = window.novelive.on('event', ({ event }) => {
		if (event.type === 'import.progress' && event.payload.projectDir === folder)
			progress(event.payload.stage)
	})
	const request = window.novelive.call('import.file', {
		...(parseRef
			? { parseRef }
			: {
					sourcePath: d.paths[0],
					sourcePaths: d.paths,
					...(d.encoding ? { encoding: d.encoding } : {}),
				}),
		seriesId: requestId,
		folder,
		title: d.ownership === 'new' ? d.series.trim() : d.title.trim(),
		...(d.title.trim() ? { workTitle: d.title.trim() } : {}),
		language: d.language,
		creation: {
			adaptation: d.adaptation,
			language: d.language,
			workflowPreset: d.preset,
			requirements: d.requirements,
		},
		visualIdea: { references: [], ...(d.style ? { styleId: d.style } : {}) },
		...(target
			? {
					join: { projectDir: target.projectDir, seriesId: target.seriesId },
					...(d.order ? { readingOrder: d.order } : {}),
				}
			: { readingOrder: 1 }),
	})
	return {
		promise: request.promise.finally(off),
		cancel: () => request.cancel(),
	}
}
export const resume = (projectDir: string) =>
	window.novelive.call('import.resume', { projectDir }).promise
export const discard = (projectDir: string) =>
	window.novelive.call('import.discard', { projectDir }).promise
export async function finish(
	value: Extract<CommandOutput<'import.file'>, { status: 'ready' }>,
) {
	const result = await window.novelive.call('import.revise', {
		projectDir: value.projectDir,
		layout: value.layout,
		selectedIllustrations: value.selectedIllustrations,
		visualIdea: value.visualIdea,
	}).promise
	if (result.status !== 'ready') throw result
	return result.workId
}
export async function start(workId: string, title: string) {
	const view = await window.novelive.call('crew.series', { workId }).promise
	const work = view.volumes
		.flatMap((v) => v.works)
		.find((w) => w.workId === workId)
	if (!work) throw new Error('Missing work')
	if (title && title !== work.title)
		await window.novelive.call('work.rename', {
			workId,
			title,
			expectedOutlineRevision: work.outlineRevision,
		}).promise
	await window.novelive.call('crew.start', { workId }).promise
	return {
		workId,
		title: title || work.title,
		imported: false,
		published: 0,
		chapters: work.chapters.length,
	}
}
