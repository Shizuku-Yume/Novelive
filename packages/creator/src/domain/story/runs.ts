import {
	type StoryRun,
	type StoryRunHead,
	storyRunPreview,
} from '../../contract/story'
import { DomainProjectError } from '../project'
import type { StoryShelf } from './shelf'

const file = (runId: string) => `${runId}.json`

export async function readRun(
	shelf: StoryShelf,
	runId: string,
): Promise<StoryRun> {
	const run = await shelf.read<StoryRun>(file(runId))
	if (!run) throw new DomainProjectError('not_found', '找不到这条走法。', runId)
	return run
}

/** 走过的线，最近的在前。 */
export async function listRuns(shelf: StoryShelf): Promise<StoryRunHead[]> {
	const runs = await Promise.all(
		(await shelf.names())
			.filter((name) => /^[0-9a-f-]{36}\.json$/.test(name))
			.map((name) => readRun(shelf, name.slice(0, -5))),
	)
	return runs
		.map(({ state, ...head }) => {
			// 旧存档的 last 可能是私语。只重算列表，不回写回放记录。
			const saved = state as {
				beats?: Parameters<typeof storyRunPreview>[0]
				from?: StoryRunHead['from']
				routeFinished?: true
			}
			return {
				...head,
				last: storyRunPreview(saved?.beats ?? [], head.diverged),
				from: saved?.from,
				finished: saved?.routeFinished,
			}
		})
		.sort((a, b) => b.updatedAt - a.updatedAt)
}

export const saveRun = (shelf: StoryShelf, run: StoryRun) =>
	shelf.write(file(run.runId), run)

/** 删掉一条走法；只有它用到的插图一起删，岔出去的别的线还在用的留下。 */
export async function removeRun(shelf: StoryShelf, runId: string) {
	await shelf.remove(file(runId))
	const pictures = await shelf.pictures()
	if (!pictures.length) return
	const left = await Promise.all(
		(await listRuns(shelf)).map((run) =>
			shelf.read(file(run.runId)).then(JSON.stringify),
		),
	)
	for (const id of pictures)
		if (!left.some((text) => text?.includes(id)))
			await shelf.remove(`${id}.webp`)
}
