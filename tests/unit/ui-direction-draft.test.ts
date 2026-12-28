import { defaultWorkSettings, formatVersion } from '@novelive/format/model'
import { expect, it } from 'vitest'
import {
	adoptArtDraft,
	enqueue,
	flushDraft,
	withArt,
} from '../../packages/ui/src/features/script/Drafts'
import {
	compile,
	type Editor,
	readScene,
} from '../../packages/ui/src/features/script/document'

const at = { workId: 'work', chapterId: 'chapter' }
const original = {
	sceneId: '12345678',
	sourceIds: ['p0001'],
	nvs: 'scene 门口\nsource p0001\n@cg cg-door\n: 门开了。 #0001\n: 门外无人。 #0002',
}

it('compiles a candidate alongside existing art without leaking it into the original replay', () => {
	const registry = (id: string): Editor['registry'] => ({
		formatVersion,
		entries: [
			{ id, path: `${id}.webp`, status: 'drawn', type: 'cg', aliases: [] },
		],
	})
	const editor: Editor = {
		editorId: 'preview',
		chapter: {
			...at,
			title: '门口',
			revision: '1',
			paragraphs: [{ id: 'p0001', text: '门开了。门外无人。' }],
			scenes: [original],
			markSuggestions: [],
		},
		registry: registry('cg-door'),
		speakerNames: {},
		settings: defaultWorkSettings(),
		settingsRevision: '1',
	}
	const changed = readScene({
		...original,
		nvs: original.nvs.replace(': 门外无人。', '@cg cg-empty\n: 门外无人。'),
	})
	const preview = withArt(editor, registry('cg-empty'))
	expect(
		compile(preview, [changed])[0].beats.map((beat) => beat.line?.id),
	).toEqual(['0001', '0002'])
	expect(() => compile(editor, [changed])).toThrow()
	expect(editor.registry.entries.map(({ id }) => id)).toEqual(['cg-door'])
})

it('blocks adoption when the draft becomes stale while a previous save is pending', async () => {
	const saving = Promise.withResolvers<void>()
	let stale = false
	enqueue(
		at,
		async () => {
			await saving.promise
			stale = true
		},
		(cause) => {
			throw cause
		},
	)
	const adoption = adoptArtDraft(
		at,
		{
			...at,
			planId: 'plan',
			revision: '1',
			baseRevision: 1,
			basis: 'original',
			scenes: [original],
			sceneId: original.sceneId,
			fromLineId: '0001',
			toLineId: '0002',
			groups: [],
		},
		() => {
			if (stale) throw new Error('draft changed')
		},
	)
	const result = expect(adoption).rejects.toThrow('draft changed')
	saving.resolve()
	await flushDraft(at)
	await result
})
