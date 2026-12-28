import { assert, expect, it } from 'vitest'
import { toolActivities } from '../../../packages/creator/src/app/handlers/tool-activity'
import {
	activityRow,
	activityTitle,
} from '../../../packages/ui/src/features/sessions/activity-copy'
import { failureDisplay } from '../../../packages/ui/src/features/sessions/failureDisplay'
import { humanizeError } from '../../../packages/ui/src/format/errors'
import { i18n } from '../../../packages/ui/src/i18n'

const context = {
	chapter: () => 'Moon',
	asset: () => 'Bridge',
	candidate: () => undefined,
}

it('keeps partial, unchanged and failed outcomes distinct after switching the language of a saved activity', async () => {
	const result = toolActivities.art_direct(
		{
			chapterId: 'chapter',
			summary: '待绘制',
			scenes: [
				{ sceneId: 'sc0001', sceneUpdated: true, directivesApplied: 0 },
				{ sceneId: 'sc0002', sceneUpdated: false, directivesApplied: 0 },
				{
					sceneId: 'sc0003',
					sceneUpdated: false,
					directivesApplied: 0,
					errorMessage: '本章没有这个场景。',
				},
			],
			plannedAssetIds: [],
			mergedExpressions: {},
		},
		context,
	)
	assert(result)
	const original = i18n.language
	try {
		for (const [locale, partial, updated, unchanged, failed, uncertain] of [
			[
				'zh-CN',
				'部分场景已更新',
				'场景已更新',
				'场景未变化',
				'本章没有这个场景。',
				'可能重复计费',
			],
			[
				'zh-TW',
				'部分場景已更新',
				'場景已更新',
				'場景未變更',
				'本章沒有這個場景。',
				'可能重複計費',
			],
			[
				'ja',
				'一部のシーンを更新しました',
				'シーンを更新しました',
				'シーンに変更なし',
				'この章に該当するシーンはありません。',
				'二重に課金',
			],
			[
				'en',
				'Some scenes updated',
				'Scene updated',
				'Scene unchanged',
				'This scene isn’t in the chapter.',
				'may incur a second charge',
			],
		]) {
			await i18n.changeLanguage(locale)
			expect(activityTitle(result)).toBe(`${partial} · Moon`)
			const rows = result.rows.map((row, i) =>
				activityRow(row, result.outcome, i),
			)
			expect(rows[0].value).toBe('待绘制')
			expect(rows[1].value).toBe(updated)
			expect(rows[2].value).toBe(unchanged)
			expect(rows[3].value).toContain(failed)
			expect(humanizeError('image_delivery_unknown').message).toContain(
				uncertain,
			)
		}
	} finally {
		await i18n.changeLanguage(original)
	}
})

it('names only undelivered targets of a committed replacement and keeps the stale candidate explanation across languages', async () => {
	const original = i18n.language
	const name = '没有找到 · Moon'
	const committed = toolActivities.text_replace(
		{
			find: 'A',
			replace: 'B',
			count: 2,
			entries: [],
			proposalId: 'committed',
			chapters: [
				{ chapterId: 'first', title: 'Delivered', count: 1 },
				{ chapterId: 'second', title: name, count: 1 },
			],
			pendingMaterialization: {
				chapterIds: ['second'],
				bible: true,
				fileCount: 2,
				message: 'raw diagnostic',
			},
		},
		context,
	)
	const saved = {
		assetId: 'bridge',
		assetLabel: name,
		outcome: 'unchanged',
		changed: false,
		summary: '「没有找到 · Moon」的素材已变更，未采用旧候选。',
	}
	const stale = toolActivities.assets_adopt(
		{ ...saved, unchangedReason: 'stale_candidate' },
		context,
	)
	const historical = toolActivities.assets_adopt(saved, context)
	assert(committed && stale && historical)
	try {
		for (const [locale, bible, warning, reason] of [
			['zh-CN', '设定集', '不要重复替换', '未采用旧候选'],
			[
				'en',
				'Story bible',
				'Don’t repeat the replacement',
				'older candidate wasn’t accepted',
			],
			[
				'ja',
				'設定集',
				'置換を繰り返さないでください',
				'以前の候補は採用しませんでした',
			],
			['zh-TW', '設定集', '請勿重複取代', '未採用舊候選圖'],
		]) {
			await i18n.changeLanguage(locale)
			const recovery = activityRow(committed.rows[0]).value
			expect(recovery).toContain(`${name} · ${bible}`)
			expect(recovery).toContain(warning)
			expect(recovery).not.toMatch(/Delivered|raw diagnostic|second/)
			expect(activityTitle(stale)).toContain(reason)
			expect(activityTitle(stale)).toContain(name)
			expect(activityTitle(historical)).toBe(saved.summary)
		}
	} finally {
		await i18n.changeLanguage(original)
	}
})

it('keeps old candidate outcomes neutral unless a discard was recorded and translates stale review errors without renaming the target', async () => {
	const original = i18n.language
	try {
		await i18n.changeLanguage('en')
		const saved = { assetId: 'bridge', versionId: 'version' }
		const legacy = toolActivities.assets_adopt(saved, context)
		const discarded = toolActivities.assets_adopt(
			{ ...saved, discarded: true },
			context,
		)
		assert(legacy && discarded)
		expect(activityTitle(legacy)).toBe('Candidate image · Bridge')
		expect(activityTitle(discarded)).toBe(
			'Discarded the candidate for “Bridge”. The current image is unchanged.',
		)
		const old = toolActivities.text_replace(
			{ find: 'A', replace: 'A', count: 2 },
			context,
		)
		assert(old)
		expect(activityRow(old.rows[0]).value).toBe('Matches: 2')
		const title = '美术验收失败'
		const summary = '候选状态或素材已变更，未提交验收意见。'
		const failure = failureDisplay({
			entryId: 'entry',
			sessionId: 'session',
			seq: 1,
			kind: 'card',
			actor: 'tool',
			focus: null,
			createdAt: 1,
			card: {
				kind: 'review',
				status: 'error',
				title,
				summary,
				error: {
					code: 'tool_error',
					title,
					message: summary,
					operation: '美术视觉验收',
					target: title,
					suggestion: '请核对操作目标和输入内容后再处理。',
					actions: [],
					retryable: false,
				},
			},
		})
		expect(failure).toMatchObject({
			title: 'Artwork review failed',
			message:
				'The candidate status or asset changed. The review wasn’t submitted.',
			target: title,
			operation: 'Review artwork',
			retry: false,
			settings: false,
		})
	} finally {
		await i18n.changeLanguage(original)
	}
})
it('does not report a match as an edit or translate a matching chapter title', async () => {
	const original = i18n.language
	try {
		await i18n.changeLanguage('en')
		const same = toolActivities.text_replace(
			{ find: 'A', replace: 'A', hits: 1 },
			context,
		)
		assert(same)
		expect(activityTitle(same)).toContain('No changes made')
		expect(activityRow(same.rows[0]).value).toBe('Matches: 1')
		const edited = toolActivities.text_replace(
			{
				find: 'A',
				replace: 'B',
				count: 1,
				chapters: [{ title: '没有找到', count: 1 }],
				entries: [],
			},
			context,
		)
		assert(edited)
		expect(activityRow(edited.rows[0])).toMatchObject({
			label: '没有找到',
			value: 'Replacements: 1',
		})
		const batch = toolActivities.bible_write(
			{
				collection: 'character',
				changed: true,
				items: [
					{ ok: true, changed: true },
					{ ok: true, changed: false },
					{ ok: false, errorMessage: 'Incomplete' },
				],
			},
			context,
		)
		assert(batch)
		expect(activityTitle(batch)).toBe(
			'Characters · Updated: 1 · Unchanged: 1 · Failed: 1',
		)
		expect(activityRow(batch.rows[3], batch.outcome, 3).value).toBe(
			'Failed: Incomplete',
		)
	} finally {
		await i18n.changeLanguage(original)
	}
})
