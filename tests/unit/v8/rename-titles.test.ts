import { projectFiles } from '@novelive/format/model'
import { expect, it } from 'vitest'
import { createSourceEditVolumesTool } from '../../../packages/creator/src/crew/tools/source/edit-volumes'
import { replayScenario } from '../../fixtures/crew-decisions'
import { chapterId, ref, volumeId, workId } from '../../fixtures/v8-k6'

it('外文书一次译好书名和章名，工程文件与目录一致', () =>
	replayScenario(async (h, p) => {
		const { session } = await h.call('session.open', {
			workId,
			role: 'archivist',
			anchorKind: 'volume',
			anchorId: volumeId,
		})
		const tool = createSourceEditVolumesTool({
			project: p,
			workId,
			volumeId,
			role: 'archivist',
			sessionId: session.sessionId,
		})
		const was = p.store.getWork(workId)?.title ?? ''
		await p.write(projectFiles.series, {
			...(await p.read(projectFiles.series)),
			title: was,
		})
		const rename = (titles: { chapterId: string; title: string }[]) =>
			tool.execute('rename', {
				action: 'rename_chapters',
				workTitle: '麦琪的礼物',
				titles,
			})
		expect(
			(await rename([{ chapterId, title: '第一章' }])).details,
		).toMatchObject({ ok: true })
		expect(p.store.getWork(workId)?.title).toBe('麦琪的礼物')
		expect((await p.read(projectFiles.series)).title).toBe('麦琪的礼物')
		expect(p.store.getChapter(workId, chapterId)?.title).toBe('第一章')
		expect((await p.read(projectFiles.chapter(ref))).title).toBe('第一章')
		expect(
			(await rename([{ chapterId: 'ch9999', title: '不存在' }])).details,
		).toMatchObject({ ok: false })
	}))
