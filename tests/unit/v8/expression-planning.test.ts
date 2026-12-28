import { formatVersion, projectFiles } from '@novelive/format/model'
import { assert, expect, it, vi } from 'vitest'
import {
	type AssetPoolInspectInput,
	type AssetPoolTask,
	ConcurrentAssetPool,
	type StepExecutionContext,
} from '../../../packages/creator/src/crew'
import { assetBrief } from '../../../packages/creator/src/crew/workflow/steps/brief'
import { executeAssetBatch } from '../../../packages/creator/src/crew/workflow/steps/paint'
import {
	type DomainProject,
	registerPainterCandidate,
} from '../../../packages/creator/src/domain'
import { replayScenario } from '../../fixtures/crew-decisions'
import {
	adoptStyledCharacter,
	picture,
	volumeId,
	workId,
} from '../../fixtures/v8-k6'

const scope = { level: 'work' as const, workId, volumeId }
const coat = 'rin/coat/neutral'
const dress = 'rin/dress/neutral'
const style = projectFiles.style(scope)
const setStyle = (project: DomainProject, description: string) =>
	project.write(style, {
		formatVersion,
		entries: [{ id: 'ink', description, status: 'confirmed' }],
	})

async function batchFixture(project: DomainProject, concurrency = 4) {
	await setStyle(project, '淡墨')
	await project.write(projectFiles.character(scope, 'rin'), {
		formatVersion,
		entries: [
			{
				id: 'rin',
				name: '小凛',
				aliases: [],
				status: 'confirmed',
				costumes: [
					{ id: 'coat', description: '黑风衣' },
					{ id: 'dress', description: '白裙' },
				],
			},
		],
	})
	const task = (baseAssetId: string, face: string, promptSummary: string) => {
		const assetId = baseAssetId.replace(/neutral$/, face)
		project.store.upsertAsset({
			workId,
			assetId,
			kind: 'expression',
			baseAssetId,
			scopeId: workId,
			scopeLevel: 'work',
			status: 'pending',
			filePath: `assets/${assetId}.webp`,
			metadata: { characterId: 'rin' },
		})
		return {
			assetId,
			baseAssetId,
			kind: 'expression' as const,
			characterId: 'rin',
			promptSummary,
		}
	}
	const imageData = await picture('red')
	const prompts = new Map<string, string>()
	const inspected = new Map<string, string>()
	const firstInspection = Promise.withResolvers<void>()
	const ctx = {
		project,
		assetPool: new ConcurrentAssetPool(concurrency),
		options: {
			inspectAsset: async ({ task, versionId }: AssetPoolInspectInput) => {
				inspected.set(task.assetId, versionId)
				if (task.assetId.endsWith('/surprised')) await setStyle(project, '重彩')
				firstInspection.resolve()
				return { approved: true }
			},
		},
		runRoleTurn: async ({
			paintAssetId,
			prompt,
			session,
		}: Parameters<StepExecutionContext['runRoleTurn']>[0]) => {
			assert(paintAssetId)
			prompts.set(
				paintAssetId,
				typeof prompt === 'string' ? prompt : prompt.text,
			)
			if (paintAssetId.endsWith('/sad')) {
				await firstInspection.promise
				throw new Error('单张绘制失败')
			}
			await registerPainterCandidate(project, {
				workId,
				volumeId,
				assetId: paintAssetId,
				kind: 'expression',
				sessionId: session.sessionId,
				imageData,
				baseAssetId:
					project.store.getAsset(workId, paintAssetId)?.baseAssetId ??
					undefined,
				styleRef: project.store.getAsset(workId, 'main_visual')?.currentContent,
			})
		},
	} as unknown as StepExecutionContext
	return {
		task,
		prompts,
		inspected,
		run: (...tasks: AssetPoolTask[]) =>
			executeAssetBatch(ctx, {
				workId,
				volumeId,
				tasks,
				maxRetries: 0,
				inspectEnabled: true,
			}),
	}
}

it('同造型并发读设定，逐张保留表情和验收；不等最后一张，也不连带失败', () =>
	replayScenario(async (h, project) => {
		await adoptStyledCharacter(h, project, coat, 'blue', 'rin')
		const { task, prompts, inspected, run } = await batchFixture(project)
		await project.write(projectFiles.character(scope, 'bo'), {
			formatVersion,
			entries: [{ id: 'bo', name: '阿博', aliases: [], status: 'confirmed' }],
		})
		const tasks = [
			task(coat, 'smile', '对阿博微笑'),
			task(coat, 'angry', '怒视'),
			task(coat, 'shy', '垂眼'),
			task(coat, 'sad', '落泪'),
		]
		const reads = vi.spyOn(project, 'readOptional')
		const result = await run(...tasks)
		// 会话标题、画师派单各读一次；不合并候选或等待整批验收。
		expect(
			reads.mock.calls.filter(([file]) => file.path === style.path),
		).toHaveLength(2)
		reads.mockRestore()
		expect(result.approvedAssetIds.sort()).toEqual(
			tasks
				.slice(0, 3)
				.map((t) => t.assetId)
				.sort(),
		)
		expect(result.placeholderAssetIds).toEqual([tasks[3].assetId])
		expect(new Set(inspected.values()).size).toBe(3)
		expect(inspected.has(tasks[3].assetId)).toBe(false)
		expect(prompts.get(tasks[0].assetId)).toContain('角色 bo「阿博」')
		expect(prompts.get(tasks[1].assetId)).not.toContain('阿博')
		for (const t of tasks) {
			const prompt = prompts.get(t.assetId)
			expect(prompt).toContain(t.promptSummary)
			expect(prompt?.endsWith(await assetBrief(project, scope, t))).toBe(true)
		}
	}))

it('换造型与下一批改画风时，表情只引用对应的常态和当前设定', () =>
	replayScenario(async (h, project) => {
		const { currentContent } = await adoptStyledCharacter(
			h,
			project,
			coat,
			'blue',
			'rin',
		)
		assert(currentContent)
		await adoptStyledCharacter(h, project, dress, 'white', 'rin')
		const { task, prompts, run } = await batchFixture(project)
		await h.call('bibleAssets.setCostumeFacing', {
			workId,
			volumeId,
			facing: {
				assetId: coat,
				contentId: currentContent.contentId,
				direction: 'right',
				asymmetric: true,
			},
		})
		const left = task(coat, 'smile', '微笑')
		const right = task(dress, 'smile', '微笑')
		const missing = task('rin/hat/neutral', 'smile', '微笑')
		const result = await run(left, right, missing)
		expect(result.approvedAssetIds.sort()).toEqual([
			left.assetId,
			right.assetId,
		])
		expect(result.placeholderAssetIds).toEqual([missing.assetId])
		expect(prompts.has(missing.assetId)).toBe(false)
		expect(prompts.get(left.assetId)).toContain('黑风衣')
		expect(prompts.get(left.assetId)).toContain(
			'朝画面右侧；有左右不对称的细节',
		)
		expect(prompts.get(right.assetId)).not.toContain('现用立绘')
		expect(prompts.get(right.assetId)).toContain('白裙')
		expect(prompts.get(right.assetId)).not.toContain('黑风衣')
		await setStyle(project, '厚涂')
		const next = task(coat, 'angry', '怒视')
		await run(next, task(coat, 'shy', '垂眼'))
		expect(prompts.get(next.assetId)).toContain('厚涂')
		expect(prompts.get(next.assetId)).not.toContain('淡墨')
	}))

it('同一批里后领到画位的表情要看到已改过的画风', () =>
	replayScenario(async (h, project) => {
		await adoptStyledCharacter(h, project, coat, 'blue', 'rin')
		const { task, prompts, run } = await batchFixture(project, 1)
		const first = task(coat, 'surprised', '惊讶')
		const second = task(coat, 'smile', '微笑')
		await run(first, second)
		expect(prompts.get(first.assetId)).toContain('淡墨')
		expect(prompts.get(second.assetId)).toContain('重彩')
		expect(prompts.get(second.assetId)).not.toContain('淡墨')
	}))
