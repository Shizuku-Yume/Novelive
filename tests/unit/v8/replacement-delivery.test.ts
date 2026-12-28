import { existsSync, mkdirSync, renameSync, rmdirSync } from 'node:fs'
import { join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import { expect, it, vi } from 'vitest'
import { createTextReplaceTool } from '../../../packages/creator/src/crew/tools/replace'
import {
	DomainProject,
	reconcileAuditedWrites,
} from '../../../packages/creator/src/domain/project'
import { publishChapter } from '../../../packages/creator/src/domain/publication'
import { replayScenario } from '../../fixtures/crew-decisions'
import { kernelSse } from '../../fixtures/kernel-sse'
import { chapterId, ref, sceneId, volumeId, workId } from '../../fixtures/v8-k6'

const producer = {
	workId,
	role: 'producer',
	anchorKind: 'work',
	anchorId: workId,
} as const
const rain = { find: '雨声', replace: '雷声' }
const second = { ...ref, chapterId: 'ch-2' }
const secondPath = projectFiles.scene(second, sceneId)
const glossary = projectFiles.glossary({ level: 'work', volumeId, workId })

// 读稿、校验均正常，直到提案写入时才让真实文件系统拒绝覆盖该路径。
function blockDelivery(p: DomainProject, path: string) {
	const file = join(p.root, path)
	const backup = `${file}.bak`
	p.database.function('block_delivery', () => {
		if (existsSync(file)) renameSync(file, backup)
		mkdirSync(file, { recursive: true })
		return null
	})
	p.database.exec(`CREATE TEMP TRIGGER block_replace AFTER INSERT ON proposal
		WHEN NEW.action_kind='text_replace' BEGIN SELECT block_delivery(); END`)
	return () => {
		rmdirSync(file)
		if (existsSync(backup)) renameSync(backup, file)
	}
}

it('术语表未交付时保留已提交的提案和命中数，恢复只补写待交付文件', () =>
	replayScenario(async (h, p) => {
		const { session } = await h.call('session.open', producer)
		const restore = blockDelivery(p, glossary.path)
		const tool = createTextReplaceTool({
			project: p,
			workId,
			volumeId,
			role: 'producer',
			sessionId: session.sessionId,
		})
		const result = await tool.execute('replace', rain)
		const [proposal] = p.store.listProposals(workId)
		expect(proposal).toMatchObject({
			status: 'executed',
			actionKind: 'text_replace',
		})
		expect(result.details).toMatchObject({
			proposalId: proposal.proposalId,
			count: 2,
			hits: 2,
			chapterIds: [chapterId, second.chapterId],
			pendingMaterialization: { chapterIds: [], bible: true, fileCount: 1 },
		})
		expect(JSON.stringify(result.content)).toContain('术语表待恢复')
		expect(JSON.stringify(result.content)).not.toContain('已记入术语表')
		expect(JSON.stringify(proposal.summary)).not.toContain('已记入术语表')
		restore()
		expect(await reconcileAuditedWrites(p)).toBe(1)
		expect((await p.read(glossary)).entries).toMatchObject([
			{ original: '雨声', written: '雷声' },
		])
		expect(await reconcileAuditedWrites(p)).toBe(0)
		expect(p.store.listProposals(workId)).toEqual([proposal])
	}))

it.each(['第二章写入', '第一章发布', '共享设定写入'])(
	'%s失败不会丢掉已提交的章节，也不把未交付的修订发布给玩家',
	(failure) =>
		replayScenario(
			async (h, p) => {
				for (const chapter of [ref, second])
					expect((await publishChapter(p, chapter, 'production')).changed).toBe(
						true,
					)
				const { session } = await h.call('session.open', producer)
				const address = { workId, sessionId: session.sessionId }
				const initial = p.store.listChapters(workId)
				const publication = failure === '第一章发布'
				const bible = failure === '共享设定写入'
				const target = publication
					? projectFiles.chapter(ref).path
					: bible
						? glossary.path
						: secondPath
				// 会话使用自己的连接；在它首次读稿时安装临时触发器。
				let restore: (() => void) | undefined
				const read = DomainProject.prototype.readFile
				const reads = vi
					.spyOn(DomainProject.prototype, 'readFile')
					.mockImplementation(function (this: DomainProject, path) {
						if (this.root === p.root && path === secondPath)
							restore ??= blockDelivery(this, target)
						return read.call(this, path)
					})
				try {
					await h.call('session.send', { ...address, text: '把雨声改为雷声。' })
					await h.settled()
				} finally {
					reads.mockRestore()
				}
				restore?.()
				const { entries } = await h.call('session.get', address)
				const activity = JSON.stringify(entries.map((entry) => entry.activity))
				expect(activity).toContain(
					publication ? '重新发布失败' : '已提交，待恢复',
				)
				expect(activity).not.toContain('没有找到')
				expect(
					p.store
						.listProposals(workId)
						.filter((proposal) => proposal.actionKind === 'text_replace'),
				).toMatchObject([{ status: 'executed', actionKind: 'text_replace' }])
				for (const [index, chapter] of p.store.listChapters(workId).entries()) {
					expect(chapter.revision).toBe(initial[index].revision + 1)
					const refreshed = !bible && (publication ? index === 1 : index === 0)
					const live = p.database
						.prepare(
							`SELECT p.chapter_revision FROM chapter c JOIN chapter_publication p ON p.publication_id=c.publication_id WHERE c.chapter_id=?`,
						)
						.get(chapter.chapterId)
					expect(live?.chapter_revision).toBe(
						refreshed ? chapter.revision : initial[index].revision,
					)
				}
				if (!publication && !bible) {
					expect((await p.readFile(secondPath)).toString()).toContain('雨声')
					expect((await p.read(glossary)).entries[0].written).toBe('雷声')
				}
				expect(await reconcileAuditedWrites(p)).toBe(publication ? 0 : 1)
				expect((await p.readFile(secondPath)).toString()).toContain('雷声')
			},
			() => ({
				offlineTurn(n) {
					if (n === 1) return kernelSse('text_replace', rain)
				},
			}),
		),
)
