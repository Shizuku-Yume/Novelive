import type {
	CommandInput,
	StoryRun,
	StoryStep,
} from '@novelive/creator/contract'
import { type CompiledScene, compileScript } from '@novelive/format/script'
import type { Run, RunState } from './run'

/** 自己的工程，或导入的作品包（带 `version`）。 */
export type StoryWork = Pick<CommandInput<'story.world'>, 'workId' | 'version'>

/** 事件按 `streamId` 认领：每次请求各收各的。 */
function streamed<K extends 'story.view' | 'story.turn'>(
	command: K,
	input: Omit<CommandInput<K>, 'streamId'>,
	listen: (streamId: string) => () => void,
) {
	const streamId = crypto.randomUUID()
	const off = listen(streamId)
	const request = window.novelive.call(command, {
		...input,
		streamId,
	} as CommandInput<K>)
	return { ...request, promise: request.promise.finally(off) }
}

export const api = {
	world: (work: StoryWork) => window.novelive.call('story.world', work),
	hooks: (work: StoryWork) => window.novelive.call('story.hooks', work),
	runs: async (work: StoryWork) =>
		(await window.novelive.call('story.runs', work).promise).runs,
	async load(work: StoryWork, runId: string): Promise<Run> {
		const run = await window.novelive.call('story.load', { ...work, runId })
			.promise
		return { runId, role: run.role, state: run.state as RunState }
	},
	save: (work: StoryWork, run: StoryRun) =>
		window.novelive.call('story.save', { ...work, run }).promise,
	paint: (input: CommandInput<'story.paint'>) =>
		window.novelive.call('story.paint', input).promise,
	remove: (work: StoryWork, runId: string) =>
		window.novelive.call('story.remove', { ...work, runId }).promise,

	/** 一章编译好的剧本；素材另由世界数据提供。 */
	async chapter(work: StoryWork, chapterId: string): Promise<CompiledScene[]> {
		const installed = window.novelive.host.installed
		const { script, chapter, registry, speakers, customMarks } =
			await (work.version && installed
				? installed.chapter(work.workId, work.version, chapterId)
				: window.novelive.call('production.playerChapter', {
						workId: work.workId,
						chapterId,
					}).promise)
		let id = 0
		const result = compileScript(script, {
			makeId: (bytes) => (++id).toString(16).padStart(bytes * 2, '0'),
			paragraphIds: chapter.paragraphIds,
			sceneIds: chapter.sceneIds,
			assets: registry.entries,
			speakers,
			customMarks: Object.keys(customMarks),
			playback: true,
		})
		if (!result.ok)
			throw new Error(result.diagnostics.map((d) => d.message).join('\n'))
		return result.scenes
	},

	async view(
		input: Omit<CommandInput<'story.view'>, 'streamId'>,
		onLine: (lineId: string, text: string) => void,
	) {
		const { promise } = streamed('story.view', input, (streamId) =>
			window.novelive.on('event', ({ event }) => {
				if (event.type === 'story.view' && event.payload.streamId === streamId)
					onLine(event.payload.lineId, event.payload.text)
			}),
		)
		return (await promise).lines
	},

	turn: (
		input: Omit<CommandInput<'story.turn'>, 'streamId'>,
		onStep: (step: StoryStep) => void,
	) =>
		streamed('story.turn', input, (streamId) =>
			window.novelive.on('event', ({ event }) => {
				if (event.type === 'story.step' && event.payload.streamId === streamId)
					onStep(event.payload.step)
			}),
		),
}
