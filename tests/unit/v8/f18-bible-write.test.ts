import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile } from '@earendil-works/pi-schema'
import { formatVersion, projectFiles } from '@novelive/format/model'
import { expect, it } from 'vitest'
import { createAllCrewTools } from '../../../packages/creator/src/crew'
import { resolveInheritedBible } from '../../../packages/creator/src/domain/bible'
import { makeProject } from '../../fixtures/crew-decisions'
import { scope, volume, work, workB } from '../../fixtures/work-packages/series'

it('设定修改与裁决只继承到目标层，作品专属覆盖不回写系列或分卷', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nl-bible-scope-'))
	const project = await makeProject(join(root, 'project'))
	const { workId, volumeId } = scope
	try {
		const series = { level: 'series' } as const
		const book = { level: 'volume', volumeId } as const
		const sibling = { ...scope, workId: workB }
		await project.write(projectFiles.volume(volumeId), {
			...volume,
			formatVersion,
		})
		await project.write(projectFiles.work(volumeId, workB), {
			...work,
			formatVersion,
			workId: workB,
			chapterIds: [],
		})
		project.store.upsertWork({ workId: workB, volumeId, title: work.title })
		const { sessionId } = project.store.createSession({
			workId,
			role: 'producer',
			anchorKind: 'bible',
			anchorId: workId,
			title: '核对地点',
			origin: 'user',
		})
		const ctx = {
			project,
			workId,
			volumeId,
			sessionId,
			role: 'producer' as const,
		}
		const tools = (context: Parameters<typeof createAllCrewTools>[0]) => {
			const all = createAllCrewTools(context)
			const write = all.find((t) => t.name === 'bible_write')
			const resolve = all.find((t) => t.name === 'bible_resolve_conflict')
			if (!write || !resolve) throw new Error('未注册设定工具')
			return { write, resolve }
		}
		const { write, resolve } = tools(ctx)
		const gate = {
			id: 'gate',
			name: '门',
			description: '系列的门',
			status: 'confirmed' as const,
		}
		const local = {
			...gate,
			description: '本作私有信息',
			originalName: '私有原名',
		}
		const seriesDoc = projectFiles.location(series, gate.id)
		const workDoc = projectFiles.location(scope, gate.id)
		await project.write(seriesDoc, { formatVersion, entries: [gate] })
		await project.write(workDoc, { formatVersion, entries: [local] })
		const patch = {
			collection: 'location',
			targetScope: 'series',
			entry: { id: 'gate', name: '西门' },
		}
		const saved = await write.execute('rename', patch)
		expect(saved.details).toMatchObject({
			ok: true,
			scopeLevel: 'series',
			summaryText: expect.stringContaining('西门'),
		})
		const west = { ...gate, name: '西门' }
		expect((await project.read(seriesDoc)).entries).toEqual([west])
		expect((await resolveInheritedBible(project, scope)).location).toEqual([
			local,
		])
		expect((await resolveInheritedBible(project, sibling)).location).toEqual([
			west,
		])
		const keep = {
			collection: 'location',
			targetScope: 'series',
			entryId: 'gate',
			resolution: 'keep_existing',
			reason: '保留原记录',
		}
		const kept = await resolve.execute('keep', keep)
		expect(kept.details).toMatchObject({
			ok: true,
			scopeLevel: 'series',
			summaryText: expect.stringContaining('西门'),
		})
		expect((await project.read(seriesDoc)).entries).toEqual([west])
		const volumeDoc = projectFiles.location(book, gate.id)
		const volumeGate = { ...west, description: '本卷的门' }
		const batch = await write.execute('volume', {
			collection: 'location',
			targetScope: 'volume',
			entries: [{ id: 'gate', description: volumeGate.description }],
		})
		expect(batch.details).toMatchObject({ ok: true, scopeLevel: 'volume' })
		expect((await project.read(volumeDoc)).entries).toEqual([volumeGate])
		const merged = await resolve.execute('merge', {
			...keep,
			targetScope: 'volume',
			resolution: 'merge',
			mergedEntry: { name: '北门' },
		})
		expect(merged.details).toMatchObject({
			ok: true,
			scopeLevel: 'volume',
			summaryText: expect.stringContaining('北门'),
		})
		expect((await resolveInheritedBible(project, sibling)).location).toEqual([
			{ ...volumeGate, name: '北门' },
		])
		expect((await project.read(seriesDoc)).entries).toEqual([west])
		expect((await project.read(workDoc)).entries).toEqual([local])
		expect(
			JSON.stringify(project.store.listSessionEntries(sessionId)),
		).not.toMatch(/本作私有信息|私有原名/)
		const characters = await write.execute('characters', {
			collection: 'character',
			entries: [
				{ id: 'mei', name: '小梅' },
				{ id: 'lan', name: '小兰' },
			],
		})
		expect(characters.details).toMatchObject({ ok: true, scopeLevel: 'work' })
		const revision = project.store.getWork(workId)?.revision
		const receipts = project.store.listProposals(workId)
		const privateDoc = projectFiles.location(scope, 'secret')
		await project.write(privateDoc, {
			formatVersion,
			entries: [{ ...local, id: 'secret' }],
		})
		for (const targetScope of ['series', 'volume']) {
			expect(
				(
					await resolve.execute('missing', {
						...keep,
						targetScope,
						entryId: 'secret',
					})
				).isError,
			).toBe(true)
			expect(
				(
					await write.execute('incomplete', {
						...patch,
						targetScope,
						entry: { id: 'secret', name: '密门' },
					})
				).isError,
			).toBe(true)
		}
		const relation = {
			id: 'friends',
			from: '小梅',
			to: '小兰',
			description: '好友',
		}
		expect(
			(
				await write.execute('relation', {
					collection: 'relation',
					targetScope: 'series',
					entry: relation,
				})
			).isError,
		).toBe(true)
		expect(
			(
				await resolve.execute('adopt', {
					...keep,
					collection: 'relation',
					entryId: relation.id,
					resolution: 'adopt_incoming',
					incomingEntry: relation,
				})
			).isError,
		).toBe(true)
		expect(
			await project.readOptional(projectFiles.relations(series)),
		).toBeUndefined()
		for (const wrong of [{ volumeId: 'vol-b' }, { workId: workB }]) {
			const invalid = tools({ ...ctx, ...wrong })
			expect(
				(await invalid.write.execute('wrong', { ...patch, entry: gate }))
					.isError,
			).toBe(true)
			expect((await invalid.resolve.execute('wrong', keep)).isError).toBe(true)
		}
		expect(
			await project.readOptional(projectFiles.location(series, 'secret')),
		).toBeUndefined()
		expect(
			await project.readOptional(projectFiles.location(book, 'secret')),
		).toBeUndefined()
		expect((await project.read(seriesDoc)).entries).toEqual([west])
		expect(project.store.getWork(workId)?.revision).toBe(revision)
		expect(project.store.listProposals(workId)).toEqual(receipts)
	} finally {
		project.close()
		await rm(root, { recursive: true, force: true })
	}
})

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
