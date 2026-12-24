import type {
	BibleAssetDto,
	CommandInput,
	CommandOutput,
} from '@novelive/creator/contract'
import { call } from '../source'
export type Archive = CommandOutput<'bibleAssets.list'> & { revision: number }
export type Art = BibleAssetDto
export type Scope = Pick<
	CommandInput<'bibleAssets.list'>,
	'workId' | 'volumeId' | 'throughChapterId'
>
export const image = (path?: string) =>
	path ? window.novelive.resourceUrl(path) : undefined

export async function readArchive(scope: Scope) {
	const [{ revision }, data, world] = await Promise.all([
		call('crew.overview', { workId: scope.workId }),
		call('bibleAssets.list', { ...scope, limit: 200 }),
		call('bibleAssets.list', { ...scope, domain: 'world', limit: 1 }),
	])
	data.outline = world.outline
	while (data.nextCursor) {
		const page = await call('bibleAssets.list', {
			...scope,
			limit: 200,
			cursor: data.nextCursor,
		})
		for (const key of Object.keys(page.bible) as Array<
			keyof Archive['bible']
		>) {
			Object.assign(data.provenance[key], page.provenance[key])
			for (const item of page.bible[key])
				(data.bible[key] as { id: string }[]).push(item)
		}
		data.assets.push(...page.assets)
		data.conflicts.push(...page.conflicts)
		data.citations = [...(data.citations ?? []), ...(page.citations ?? [])]
		data.nextCursor = page.nextCursor
	}
	// 接口按编号翻页；看的人要按书里出现的先后。
	const { character, location, timeline, foreshadowing } = data.bible
	character.sort(inOrder((c) => c.firstSeenChapter))
	location.sort(inOrder((l) => l.firstSeenChapter))
	timeline.sort(inOrder((e) => e.chapterId))
	foreshadowing.sort(inOrder((f) => f.plantedChapter))
	// 造型照设定里换装的先后，不按编号字母。
	const looks = new Map(
		character.flatMap((c) =>
			(c.costumes ?? []).map((x, i) => [`${c.id}/${x.id}`, i] as const),
		),
	)
	const place = ({ assetId }: Art) => {
		const [owner, look] = assetId.split('/')
		return { owner, at: looks.get(`${owner}/${look}`) ?? Infinity }
	}
	data.assets.sort((a, b) => {
		const [x, y] = [place(a), place(b)]
		if (x.owner !== y.owner) return x.owner < y.owner ? -1 : 1
		return x.at === y.at
			? a.assetId.localeCompare(b.assetId, 'en')
			: x.at - y.at
	})
	const drawn = new Set(
		data.assets.flatMap((a) => (a.currentContent ? place(a).owner : [])),
	)
	location.sort((a, b) => Number(drawn.has(b.id)) - Number(drawn.has(a.id)))
	return { ...data, revision }
}

function inOrder<T>(chapter: (entry: T) => string | undefined) {
	return (a: T, b: T) =>
		(chapter(a) ?? '~').localeCompare(chapter(b) ?? '~', 'en', {
			numeric: true,
		})
}

export type Original = NonNullable<
	CommandOutput<'canvas.get'>['illustrations']
>[number]
/** 保留下来的原书插图；看得出画的是谁的排前面。 */
export async function readOriginals(workId: string): Promise<Original[]> {
	const { illustrations = [] } = await call('canvas.get', {
		workId,
		kind: 'illustrations',
	})
	return illustrations
		.filter((x) => x.keep && x.cachePath)
		.sort((a, b) => Number(!!b.subjects?.length) - Number(!!a.subjects?.length))
}

export async function readArt(scope: Scope, asset: Art) {
	const assetId = asset.assetId
	const result = await call('bibleAssets.get', {
		...scope,
		assetId,
		limit: 200,
	})
	while (result.nextCursor) {
		const page = await call('bibleAssets.get', {
			...scope,
			assetId,
			cursor: result.nextCursor,
			limit: 200,
		})
		result.candidateGroupIds.push(...page.candidateGroupIds)
		result.nextCursor = page.nextCursor
	}
	const groups = await Promise.all(
		result.candidateGroupIds.map(async (groupId) => {
			const key = { workId: scope.workId, assetId, groupId }
			const group = await call('bibleAssets.candidates', { ...key, limit: 200 })
			while (group.nextCursor) {
				const page = await call('bibleAssets.candidates', {
					...key,
					limit: 200,
					cursor: group.nextCursor,
				})
				group.candidates.push(...page.candidates)
				group.nextCursor = page.nextCursor
			}
			return group.candidates.filter((c) => c.state === 'pending')
		}),
	)
	return { ...result, candidates: groups.flat() }
}
export type Detail = Awaited<ReturnType<typeof readArt>>
export async function upload(
	art: Art,
	file: File,
	kind: 'full_body' | 'face' | 'other' | 'formal',
	note: string,
) {
	const reader = new FileReader()
	const dataBase64 = await new Promise<string>((resolve, reject) => {
		reader.onload = () => resolve(String(reader.result).split(',')[1])
		reader.onerror = () => reject(reader.error)
		reader.readAsDataURL(file)
	})
	const args = {
		workId: art.workId,
		assetId: art.assetId,
		targetRevision: art.revision,
		filename: file.name,
		dataBase64,
		note: note.trim() || undefined,
	}
	if (kind === 'formal') {
		const update = await call('bibleAssets.replaceUpload', args)
		if (!('asset' in update)) throw new Error('Asset write not applied')
	} else
		await call('bibleAssets.uploadReference', { ...args, referenceKind: kind })
}
