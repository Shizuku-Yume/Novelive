import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile } from '@earendil-works/pi-schema'
import { projectFiles } from '@novelive/format/model'
import { expect, it } from 'vitest'
import { createAllCrewTools } from '../../../packages/creator/src/crew'
import { makeProject } from '../../fixtures/crew-decisions'
import { scope } from '../../fixtures/work-packages/series'

it('同类设定串行写入：拒绝越权，中间字段错误保留前后成功项，只记一张回执', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nl-f18-'))
	const project = await makeProject(join(root, 'project'))
	const { workId, volumeId } = scope
	try {
		const tool = (role: 'archivist' | 'writer') => {
			const { sessionId } = project.store.createSession({
				workId,
				role,
				anchorKind: 'bible',
				anchorId: workId,
				title: '核对术语',
				origin: 'user',
			})
			const write = createAllCrewTools({
				project,
				workId,
				volumeId,
				role,
				sessionId,
			}).find((t) => t.name === 'bible_write')
			if (!write) throw new Error('未注册设定写入工具')
			return { write, sessionId }
		}
		const first = {
			id: 'moon',
			original: 'Moon',
			written: '月亮',
			category: 'term',
		}
		const last = {
			id: 'sun',
			original: 'Sun',
			written: '太阳',
			category: 'term',
		}
		const args = {
			collection: 'glossary',
			entries: [first, { id: 'fog', original: 'Fog' }, last],
		}
		const doc = projectFiles.glossary(scope)
		const revision = project.store.getWork(workId)?.revision ?? 0
		expect((await tool('writer').write.execute('deny', args)).isError).toBe(
			true,
		)
		expect(await project.readOptional(doc)).toBeUndefined()
		const { write, sessionId } = tool('archivist')
		expect(compile(write.parameters).check(args)).toBe(true)
		const result = await write.execute('terms', args)
		expect(result.details).toMatchObject({
			items: [
				{
					entryId: 'moon',
					ok: true,
					changed: true,
					workRevision: revision + 1,
				},
				{
					entryId: 'fog',
					ok: false,
					errorMessage: expect.stringContaining('译名'),
				},
				{ entryId: 'sun', ok: true, changed: true, workRevision: revision + 2 },
			],
		})
		const text = result.content
			.map((b) => (b.type === 'text' ? b.text : ''))
			.join('')
		expect(text).toMatch(/第2项.*fog.*written/)
		expect(text).not.toContain(first.written)
		expect((await project.read(doc)).entries).toMatchObject([first, last])
		const repeat = await write.execute('same', {
			...args,
			entries: [first, last],
		})
		expect(repeat.details).toMatchObject({
			changed: false,
			workRevision: revision + 2,
		})
		expect(project.store.listProposals(workId, { sessionId })).toMatchObject([
			{ status: 'executed', targetRevision: revision + 2 },
		])
		expect(
			project.store
				.listSessionEntries(sessionId)
				.filter((e) => e.kind === 'card'),
		).toHaveLength(1)
	} finally {
		project.close()
		await rm(root, { recursive: true, force: true })
	}
})
