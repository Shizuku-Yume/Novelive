import { createHash } from 'node:crypto'
import sharp from 'sharp'
import type { CommandInput, CommandOutput } from '../../contract'
import { resolveInheritedAssetRegistry } from '../assets'
import { type DomainProject, DomainProjectError } from '../project'
import { readRun, type StoryShelf } from '../story'

type Preview = CommandOutput<'story.sidePreview'>
type Kind = Preview['images'][number]['kind']
type Selected = CommandInput<'story.sideCreate'>
type Stage = {
	cg?: string | null
	background?: { assetId: string } | null
	sprites?: Record<string, { assetId: string }>
}
// 存档其余部分（包括记事、真名表、其他选项）不是番外的来源。
type Beat = {
	name?: string
	text: string
	picture?: string
	private?: boolean
	inner?: boolean
	characterId?: string
	stage?: Stage
}
const oneLine = (text: string) =>
	text.replace(/[\r\n\u2028\u2029]+/g, ' ').trim()
const invalid = () =>
	new DomainProjectError('conflict', '选段或画面已变，请重新预览。')

/** 只取当时显示的称呼和画面，不用现在的身份倒推旧台词。 */
export async function excerpt(
	project: DomainProject,
	shelf: StoryShelf,
	input: CommandInput<'story.sidePreview'>,
	approval?: Selected,
) {
	const { workId, runId, start, end } = input
	const work = project.store.getWork(workId)
	const run = await readRun(shelf, runId)
	const { beats } = run.state as { beats: Beat[] }
	if (!work || start > end || end >= beats.length || end - start >= 65536)
		throw invalid()
	const refs: { kind: Kind; id: string }[] = []
	const ids = new Map<string, number>()
	const add = (kind: Kind, id: string) => {
		const key = `${kind}:${id}`
		let n = ids.get(key)
		if (n === undefined) {
			n = refs.length
			ids.set(key, n)
			refs.push({ kind, id })
		}
		return n
	}
	let stage: Stage | undefined
	for (let i = start - 1; i >= 0 && !stage; i--) stage = beats[i].stage
	const lines: Preview['lines'] = []
	for (let i = start; i <= end; i++) {
		const beat = beats[i]
		stage = beat.stage ?? stage
		const name = beat.name && oneLine(beat.name)
		const text = oneLine(beat.text)
		if (!text) throw invalid()
		const images: number[] = []
		const picture = beat.picture || stage?.cg
		if (picture) images.push(add('cg', picture))
		else {
			if (stage?.background)
				images.push(add('background', stage.background.assetId))
			// 不复制整台人，只允许这一句发言者实际在台上的立绘。
			const sprite =
				name &&
				beat.characterId &&
				Object.values(stage?.sprites ?? {}).find(
					(s) => s?.assetId.split('/')[0] === beat.characterId,
				)
			if (sprite) images.push(add('portrait', sprite.assetId))
		}
		lines.push({
			index: i,
			...(name ? { name } : {}),
			...(beat.private ? { private: true } : {}),
			...(beat.inner && name ? { inner: true } : {}),
			text,
			images,
		})
	}
	const selected = new Set(approval?.lines)
	const kept = approval ? lines.filter((l) => selected.has(l.index)) : lines
	const needed = new Set(kept.flatMap((l) => l.images))
	const approved = new Set(approval?.images)
	if (
		approval &&
		(!kept.length ||
			kept.length !== selected.size ||
			[...approved].some((i) => !needed.has(i)))
	)
		throw invalid()
	const images: Preview['images'] = []
	const copies = new Map<number, Buffer>()
	const hash = createHash('sha256').update(
		JSON.stringify([workId, input.version, runId, lines]),
	)
	if (refs.length) {
		const { registry } = await resolveInheritedAssetRegistry(project, {
			level: 'work',
			workId,
			volumeId: work.volumeId,
		})
		const paths = new Map(
			registry.entries
				.filter((e) => e.status === 'drawn')
				.map((e) => [e.id, e.path]),
		)
		const extras = await shelf.extras()
		const pictures = new Set(await shelf.pictures())
		function local(kind: Kind, id: string) {
			if (kind === 'cg' && pictures.has(id)) return id
			if (
				kind === 'background' &&
				/^[\w-]+$/.test(id) &&
				Object.hasOwn(extras.places, id)
			)
				return id
			const match = /^([\w-]+)\/story\/([\w-]+)$/.exec(id)
			if (
				kind !== 'portrait' ||
				!match ||
				!Object.hasOwn(extras.people, match[1])
			)
				return
			const [, person, face] = match
			if (face === 'neutral') return person
			if (extras.people[person].faces?.includes(face))
				return `${person}-${face}`
		}
		for (const [index, { kind, id }] of refs.entries()) {
			const extra = local(kind, id)
			const path = extra ? shelf.pictureFile(extra) : paths.get(id)
			const reader = extra ? shelf : project
			hash.update(kind)
			if (!path || !(await reader.exists(path))) {
				if (approved.has(index)) throw invalid()
				images.push({ kind })
				continue
			}
			const data = await reader.readFile(path)
			hash.update(createHash('sha256').update(data).digest())
			if (approval) {
				// 不把图片里的注释、生成参数或路径带到新作品。
				if (approved.has(index))
					copies.set(
						index,
						await sharp(data).rotate().webp({ quality: 95 }).toBuffer(),
					)
				images.push({ kind })
			} else {
				const thumb = await sharp(data)
					.rotate()
					.resize(480, 360, { fit: 'inside', withoutEnlargement: true })
					.webp()
					.toBuffer()
				images.push({ kind, thumbnail: thumb.toString('base64') })
			}
		}
	}
	const fingerprint = hash.digest('hex')
	if (approval && approval.fingerprint !== fingerprint) throw invalid()
	return { preview: { lines: kept, images, fingerprint }, copies }
}

export interface Excerpt {
	preview: Preview
	copies: Map<number, Buffer>
}
