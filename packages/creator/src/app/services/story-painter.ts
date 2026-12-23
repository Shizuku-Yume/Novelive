import { randomUUID } from 'node:crypto'
import sharp from 'sharp'
import type { CommandInput } from '../../contract'
import { compileArtPrompt, runDeterministicImageChecks } from '../../crew/tools'
import { DomainProjectError } from '../../domain/project'
import {
	guestFaces,
	parsePicture,
	personPrompt,
	picturePrompt,
	placePrompt,
	type StoryShelf,
	type StorySource,
} from '../../domain/story'

type Request = Pick<
	CommandInput<'story.paint'>,
	'role' | 'beats' | 'now' | 'looks' | 'target'
>
type Reference = Parameters<
	typeof compileArtPrompt
>[0]['references'][number] & {
	bytes: Buffer
}

interface Tools {
	source: StorySource
	shelf: StoryShelf
	/** 作品素材的原图。 */
	read: (path: string) => Promise<Buffer>
	ask: (prompt: string) => Promise<string>
	draw: (request: {
		prompt: string
		references: Buffer[]
		transparent?: boolean
	}) => Promise<Buffer>
}

/** 立绘和正式素材用同一画幅，站在一起才对得上。 */
const portraitSize = { width: 1024, height: 1536 }

/** 画下这一幕、这个地方或这个人，存进这部作品的故事里。 */
export async function paintStory(
	{ source: { world, assets }, shelf, read, ask, draw }: Tools,
	{ role, beats, now, looks, target }: Request,
) {
	const byId = new Map(assets.map((a) => [a.id, a]))
	const refer = async (
		assetId: string | undefined,
		role: Reference['role'],
		label: string,
	): Promise<Reference[]> => {
		const path = assetId && byId.get(assetId)?.filePath
		// 补画的地方和人不在作品素材里，从这部作品的故事里取。
		const extra = assetId && shelf.pictureFile(assetId.split('/')[0])
		if (path) return [{ path, role, label, bytes: await read(path) }]
		if (extra && (await shelf.exists(extra)))
			return [{ path: extra, role, label, bytes: await shelf.readFile(extra) }]
		return []
	}
	const first = (...kinds: string[]) =>
		kinds.flatMap((kind) => assets.find((a) => a.kind === kind) ?? [])[0]?.id
	const style = world.bible.style.map((x) => x.description).join('\n')
	const sketch = async (prompt: string) => {
		const { people, stature, ...slots } = parsePicture(await ask(prompt))
		if (!slots.subject)
			throw new DomainProjectError('conflict', '没想好怎么画，请再试一次。')
		return { people, stature, slots }
	}
	const save = async (id: string, bytes: Buffer) =>
		shelf.savePicture(id, await sharp(bytes).webp({ quality: 90 }).toBuffer())

	if (target?.kind === 'place') {
		const { slots } = await sketch(placePrompt(role, beats, now))
		const references = await refer(
			first('location', 'variant', 'cg'),
			'style',
			'style reference',
		)
		const bytes = await draw({
			prompt: compileArtPrompt({
				kind: 'location',
				description: slots.subject,
				style,
				slots,
				references,
			}),
			references: references.map((r) => r.bytes),
		})
		const id = `place-${randomUUID().slice(0, 8)}`
		await save(id, bytes)
		const extras = await shelf.extras()
		extras.places[id] = now.where ?? slots.subject
		await shelf.addExtras(extras)
		return { id, kind: 'location' as const }
	}

	if (target?.kind === 'face') {
		const { characterId, face } = target
		const person = (await shelf.extras()).people[characterId]
		const cue = guestFaces[face]
		if (!person || !cue)
			throw new DomainProjectError('not_found', '这个人没有可以换的表情。')
		const base = await shelf.readFile(shelf.pictureFile(characterId))
		let issue = ''
		for (let attempt = 0; attempt < 2; attempt++) {
			const checked = await runDeterministicImageChecks(
				await draw({
					prompt: compileArtPrompt({
						kind: 'expression',
						description: person.name,
						style,
						slots: {
							subject: person.name,
							pose: 'fixed',
							mood: '',
							expressionCue: cue,
						},
						references: [{ path: '', role: 'identity', label: person.name }],
						retryNote: issue,
					}),
					references: [base],
					transparent: true,
				}),
				portraitSize,
				{
					transparent: true,
					base: await sharp(base).png().toBuffer(),
				},
			)
			if (checked.ok) {
				await save(`${characterId}-${face}`, checked.png)
				// 画的这会儿可能又补画了别人，画完再读一遍。
				const extras = await shelf.extras()
				const { faces = [] } = extras.people[characterId]
				extras.people[characterId].faces = [...new Set([...faces, face])]
				await shelf.addExtras(extras)
				return { id: characterId, kind: 'character' as const, face }
			}
			issue = checked.issue
		}
		throw new DomainProjectError('conflict', issue)
	}

	if (target?.kind === 'person') {
		const card = world.bible.character.find((c) => c.id === target.characterId)
		const drawn = world.bible.character.filter((c) =>
			looks.some((id) => id.split('/')[0] === c.id),
		)
		const { slots, stature } = await sketch(
			personPrompt(
				role,
				beats,
				target.name,
				[card?.identity, card?.appearance?.description]
					.filter(Boolean)
					.join('；'),
				drawn.map((c) => `${c.name}（${c.appearance?.description ?? ''}）`),
			),
		)
		const references = await refer(
			first('character', 'cg'),
			'style',
			'style reference',
		)
		let issue = ''
		for (let attempt = 0; attempt < 2; attempt++) {
			const checked = await runDeterministicImageChecks(
				await draw({
					prompt: compileArtPrompt({
						kind: 'character',
						description: slots.subject,
						style,
						slots,
						references,
						retryNote: issue,
					}),
					references: references.map((r) => r.bytes),
					transparent: true,
				}),
				portraitSize,
				{
					transparent: true,
					cutAtKnees: (stature ?? 1) >= 0.5,
				},
			)
			// 取景有点偏也能上台，抠不干净的才重画。
			if (checked.ok || (checked.usable && attempt)) {
				if (!checked.png) break
				const id = target.characterId ?? `guest-${randomUUID().slice(0, 8)}`
				await save(id, checked.png)
				const extras = await shelf.extras()
				extras.people[id] = {
					name: target.name,
					...(stature ? { stature } : {}),
				}
				await shelf.addExtras(extras)
				return { id, kind: 'character' as const }
			}
			issue = checked.issue
		}
		throw new DomainProjectError('conflict', `${issue}可以再画一次。`)
	}

	const cast = world.bible.character.flatMap((c) => {
		const look = looks.find((id) => id.split('/')[0] === c.id)
		return look ? [{ id: c.id, name: c.name, look, card: c }] : []
	})
	const guests = Object.entries((await shelf.extras()).people).flatMap(
		([id, { name }]) => {
			const look = looks.find((l) => l.split('/')[0] === id)
			return look && !cast.some((c) => c.id === id)
				? [{ id, name, look, card: undefined }]
				: []
		},
	)
	const present = [...cast, ...guests]
	const { slots, people } = await sketch(
		picturePrompt(
			role,
			beats,
			now,
			byId.get(now.background ?? '')?.description || now.where || '',
			present,
		),
	)
	const drawn = present.filter((c) => people.includes(c.id)).slice(0, 3)
	// 现成的插画最能说明这部作品怎么画；没有就看眼前的场景。
	const sample = first('cg') ?? now.background
	const references = (
		await Promise.all([
			refer(sample, 'style', 'style reference'),
			sample === now.background
				? []
				: refer(now.background, 'location', 'place where this happens'),
			...drawn.map((c) => refer(c.look, 'identity', `design of ${c.name}`)),
		])
	).flat()
	const bytes = await draw({
		prompt: compileArtPrompt({
			kind: 'cg',
			description: slots.subject,
			style,
			slots,
			references,
			characters: drawn.flatMap((c) => c.card ?? []),
		}),
		references: references.map((r) => r.bytes),
	})
	const id = `story-${randomUUID()}`
	await save(id, bytes)
	return { id, kind: 'cg' as const }
}
