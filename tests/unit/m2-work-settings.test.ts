import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile } from '@earendil-works/pi-schema'
import {
	defaultWorkSettings,
	formatVersion,
	projectFiles,
	type WorkSettings,
} from '@novelive/format/model'
import { afterEach, expect, test } from 'vitest'
import { projectProposals } from '../../packages/creator/src/chat/project'
import { commands } from '../../packages/creator/src/contract'
import {
	listHistory,
	ProjectEditor,
} from '../../packages/creator/src/editor/history'
import { saveRules } from '../../packages/creator/src/editor/rules'
import { saveSettings } from '../../packages/creator/src/editor/rules/settings'
import { Project } from '../../packages/creator/src/project'

const workId = 'f947f6e9-b854-4b16-b322-6aad47eb5df8'
const volumeId = 'v0001'
const chapterId = 'ch0001'
const workFile = projectFiles.work(volumeId, workId)
let directory: string

async function fixture(settings?: Partial<WorkSettings>) {
	directory = await mkdtemp(join(tmpdir(), 'novelive-work-settings-'))
	const project = await Project.create(join(directory, 'project'), {
		formatVersion,
		seriesId: 'series',
		title: '灯火',
		volumeIds: [volumeId],
	})
	try {
		project.tasks.registerWork({ workId, title: '灯火' })
		await project.write(projectFiles.volume(volumeId), {
			formatVersion,
			volumeId,
			title: '卷一',
			workIds: [workId],
		})
		await project.write(workFile, {
			formatVersion,
			workId,
			title: '灯火',
			version: 0,
			appVersion: '0.1.0',
			minReaderVersion: 1,
			language: 'zh',
			chapterIds: [chapterId],
			settings: { ...defaultWorkSettings(), ...settings },
		})
		await project.write(projectFiles.chapter({ volumeId, workId, chapterId }), {
			formatVersion,
			chapterId,
			title: '灯',
			sceneIds: [],
			paragraphIds: ['p0001'],
			cg: [],
		})
		await project.writeFile(projectFiles.chapterText(chapterId), '灯亮了。\n')
		return project
	} catch (error) {
		project.close()
		throw error
	}
}

afterEach(() => rm(directory, { recursive: true, force: true }))

async function snapshotRevision(project: Project) {
	const opened = await new ProjectEditor(project, volumeId, workId).open({
		workId,
		chapterId,
	})
	return { revision: opened.settingsRevision, settings: opened.settings }
}

test('work.saveSettings round trip persists every editable field and bumps the revision', async () => {
	using project = await fixture()
	const before = await snapshotRevision(project)
	const next: WorkSettings = {
		...before.settings,
		adaptation: 'condensed',
		stagingDensity: 'aggressive',
		requirements: '保留主线，删减支线',
		writerPresetId: 'preset-fast',
		fidelityReview: false,
		styleReview: true,
		confirmFirstChapter: false,
		autoFinalize: true,
		outputResolution: '4K',
		accent: '#c04030',
	}
	const saved = await saveSettings(project, volumeId, {
		workId,
		revision: before.revision,
		settings: next,
	})
	expect(saved.revision).not.toBe(before.revision)
	const expected = { ...next, accentSource: 'manual' as const }
	expect(saved.settings).toEqual(expected)
	// 落盘的是整份设置；重开工程读回一致。
	const persisted = (await project.read(workFile)).settings
	expect(persisted).toEqual(expected)
	// settings_rev 行已递增：再次用旧修订号写回必须冲突。
	await expect(
		saveSettings(project, volumeId, {
			workId,
			revision: before.revision,
			settings: next,
		}),
	).rejects.toMatchObject({ code: 'stale_revision' })
	// 用新修订号可以连续写。
	const again = await saveSettings(project, volumeId, {
		workId,
		revision: saved.revision,
		settings: { ...next, adaptation: 'faithful' },
	})
	expect(again.settings.adaptation).toBe('faithful')
})

test('stale revision conflict does not write anything', async () => {
	using project = await fixture()
	const before = await snapshotRevision(project)
	// 第一次写入成功，修订号翻新。
	const first = await saveSettings(project, volumeId, {
		workId,
		revision: before.revision,
		settings: { ...before.settings, outputResolution: '4K' },
	})
	// 模拟另一个表面仍拿着旧修订号的写入：必须冲突且不落盘。
	await expect(
		saveSettings(project, volumeId, {
			workId,
			revision: before.revision,
			settings: { ...before.settings, adaptation: 'condensed' },
		}),
	).rejects.toMatchObject({ code: 'stale_revision' })
	const persisted = (await project.read(workFile)).settings
	expect(persisted.outputResolution).toBe('4K')
	expect(persisted.adaptation).toBe('balanced')
	// editor.snapshot 报告的修订号与保存结果一致，UI 重新载入后可继续编辑。
	const after = await snapshotRevision(project)
	expect(after.revision).toBe(first.revision)
})

test('saving unchanged settings is a no-op that keeps the revision stable', async () => {
	using project = await fixture()
	const before = await snapshotRevision(project)
	const saved = await saveSettings(project, volumeId, {
		workId,
		revision: before.revision,
		settings: { ...before.settings },
	})
	expect(saved.revision).toBe(before.revision)
})

test('a concurrent editor.saveRules write invalidates the settings revision instead of being overwritten', async () => {
	using project = await fixture({ rules: ['灯是红色的'] })
	const before = await snapshotRevision(project)
	// 编辑器里改规则后，设置抽屉手里的修订号必须失效……
	await saveRules(project, volumeId, {
		workId,
		target: { scope: 'work' },
		expectedRevision: before.revision,
		previous: ['灯是红色的'],
		next: ['灯是蓝色的'],
	})
	await expect(
		saveSettings(project, volumeId, {
			workId,
			revision: before.revision,
			settings: { ...before.settings, adaptation: 'condensed' },
		}),
	).rejects.toMatchObject({ code: 'stale_revision' })
	// ……而重新载入后的整份写回保留编辑器改过的规则，不回滚。
	const reloaded = await snapshotRevision(project)
	expect(reloaded.settings.rules).toEqual(['灯是蓝色的'])
	const saved = await saveSettings(project, volumeId, {
		workId,
		revision: reloaded.revision,
		settings: { ...reloaded.settings, adaptation: 'condensed' },
	})
	expect(saved.settings.rules).toEqual(['灯是蓝色的'])
	expect(saved.settings.adaptation).toBe('condensed')
})

test('settings writes record a creator-origin history entry', async () => {
	using project = await fixture()
	const before = await snapshotRevision(project)
	await saveSettings(project, volumeId, {
		workId,
		revision: before.revision,
		settings: { ...before.settings, requirements: '重写结尾' },
	})
	const entries = listHistory(project, { workId }).entries.filter(
		(entry) => entry.kind === 'settings',
	)
	expect(entries).toHaveLength(1)
	expect(entries[0].origin).toBe('creator')
	// 历史条目存的是 JSON 文本：设置整份快照，前后各一份。
	expect(JSON.parse(entries[0].next ?? '').requirements).toBe('重写结尾')
	expect(JSON.parse(entries[0].previous ?? '').requirements).toBe('')
})

test('field validation: the contract schema accepts every documented field and rejects bad shapes', () => {
	const input = compile(commands['work.saveSettings'].input)
	const output = compile(commands['work.saveSettings'].output)
	const settings = defaultWorkSettings()
	const base = { workId, revision: 'abc123', settings }
	expect(input.check(base)).toBe(true)
	// 每个文档字段逐一验证：合法值通过、非法值拒绝。
	for (const adaptation of ['faithful', 'balanced', 'condensed'])
		expect(
			input.check({ ...base, settings: { ...settings, adaptation } }),
		).toBe(true)
	expect(
		input.check({ ...base, settings: { ...settings, adaptation: 'loose' } }),
	).toBe(false)
	for (const stagingDensity of ['loose', 'standard', 'aggressive'])
		expect(
			input.check({ ...base, settings: { ...settings, stagingDensity } }),
		).toBe(true)
	expect(
		input.check({
			...base,
			settings: { ...settings, stagingDensity: 'dense' },
		}),
	).toBe(false)
	for (const outputResolution of ['2K', '4K'])
		expect(
			input.check({ ...base, settings: { ...settings, outputResolution } }),
		).toBe(true)
	expect(
		input.check({
			...base,
			settings: { ...settings, outputResolution: '8K' },
		}),
	).toBe(false)
	expect(
		input.check({
			...base,
			settings: { ...settings, fidelityReview: 'yes' },
		}),
	).toBe(false)
	expect(
		input.check({ ...base, settings: { ...settings, styleReview: true } }),
	).toBe(true)
	expect(
		input.check({
			...base,
			settings: { ...settings, autoFinalize: true },
		}),
	).toBe(true)
	expect(
		input.check({
			...base,
			settings: { ...settings, confirmFirstChapter: false },
		}),
	).toBe(true)
	expect(
		input.check({
			...base,
			settings: { ...settings, autoFinalize: 'yes' },
		}),
	).toBe(false)
	expect(
		input.check({
			...base,
			settings: { ...settings, confirmFirstChapter: 'no' },
		}),
	).toBe(false)
	expect(
		input.check({
			...base,
			settings: { ...settings, writerPresetId: 'preset-1' },
		}),
	).toBe(true)
	// 主色契约是「任意十六进制颜色」（docs/ux.md）：#RGB/#RRGGBB/#RRGGBBAA
	// 都合法；其余字符串（颜色名、url(…) 或噪声）在持久层就要被拒，
	// 否则它们会被当作原生 CSS 颜色消费、静默破坏播放器换肤。
	for (const accent of ['#fff', '#c04030', '#c04030ff', '#A0B1C2'])
		expect(input.check({ ...base, settings: { ...settings, accent } })).toBe(
			true,
		)
	for (const accent of [
		'red',
		'url(javascript:alert(1))',
		'#ff',
		'#fffff',
		'fff',
		'',
		`#${'0'.repeat(10240)}`,
	])
		expect(input.check({ ...base, settings: { ...settings, accent } })).toBe(
			false,
		)
	expect(
		input.check({
			...base,
			settings: {
				...settings,
				customMarks: { glow: { css: 'color: red;', perChar: true } },
			},
		}),
	).toBe(true)
	// 缺字段／坏修订号拒绝。
	const { requirements: _dropped, ...incomplete } = settings
	expect(input.check({ ...base, settings: incomplete })).toBe(false)
	expect(input.check({ ...base, revision: '' })).toBe(false)
	expect(input.check({ ...base, settings: undefined })).toBe(false)
	// 输出形状：revision + 整份设置。
	expect(
		output.check({ revision: 'def456', settings: defaultWorkSettings() }),
	).toBe(true)
	expect(output.check({ revision: 'def456' })).toBe(false)
})

test('invalid settings content is rejected even when the revision matches', async () => {
	using project = await fixture()
	const before = await snapshotRevision(project)
	await expect(
		saveSettings(project, volumeId, {
			workId,
			revision: before.revision,
			settings: {
				...before.settings,
				adaptation: 'loose' as WorkSettings['adaptation'],
			},
		}),
	).rejects.toMatchObject({ code: 'invalid_config' })
})

test('unknown work ids fail as not_found', async () => {
	using project = await fixture()
	const before = await snapshotRevision(project)
	await expect(
		saveSettings(project, volumeId, {
			workId: '00000000-0000-0000-0000-000000000000',
			revision: before.revision,
			settings: before.settings,
		}),
	).rejects.toMatchObject({ code: 'not_found' })
})

test('a non-hex accent is rejected at the persistence layer even with a matching revision', async () => {
	using project = await fixture()
	const before = await snapshotRevision(project)
	// Agent 通道与直调模块共用 workSettingsSchema 这道防线：非法主色
	// 不允许落进 work.json——它会被当作原生 CSS 颜色消费（review 发现 1）。
	await expect(
		saveSettings(project, volumeId, {
			workId,
			revision: before.revision,
			settings: { ...before.settings, accent: 'red' },
		}),
	).rejects.toMatchObject({ code: 'invalid_config' })
	await expect(
		saveSettings(project, volumeId, {
			workId,
			revision: before.revision,
			settings: { ...before.settings, accent: 'url(javascript:alert(1))' },
		}),
	).rejects.toMatchObject({ code: 'invalid_config' })
	// 拒绝不能落盘：重读文档与修订号都不变。
	const persisted = (await project.read(workFile)).settings
	expect(persisted.accent).toBeUndefined()
	expect((await snapshotRevision(project)).revision).toBe(before.revision)
	// 合法 hex 照常落盘。
	const saved = await saveSettings(project, volumeId, {
		workId,
		revision: before.revision,
		settings: { ...before.settings, accent: '#c04030' },
	})
	expect(saved.settings.accent).toBe('#c04030')
	expect((await project.read(workFile)).settings.accent).toBe('#c04030')
})

test('agent proposal writes fire the settings-changed hook only after a successful write', async () => {
	using project = await fixture()
	// PRD-7：Agent 通道（requirements / rules 提案）落盘后要触发
	// production.refreshSettings()——runtime 把这个钩子挂到同一条
	// 刷新通道；写失败（修订冲突）时绝不能误报。
	const fired: string[] = []
	const proposals = projectProposals(
		project,
		workId,
		undefined,
		undefined,
		undefined,
		() => fired.push('changed'),
	)
	const signal = new AbortController().signal
	const prepared = await proposals.prepare(
		{ kind: 'requirements', text: '删减支线', reason: '精简改编' },
		signal,
	)
	if (prepared.payload.kind !== 'requirements') throw new Error('wrong kind')
	const proposal = {
		workId,
		id: 'proposal-1',
		sessionId: null,
		prompt: prepared.prompt,
		chapterIds: prepared.chapterIds,
		payload: prepared.payload,
		status: 'pending' as const,
	}
	expect(await proposals.applyIfCurrent(proposal, signal)).toEqual({
		status: 'applied',
	})
	expect(fired).toEqual(['changed'])
	expect((await project.read(workFile)).settings.requirements).toBe('删减支线')
	// 冲突的第二次提交（沿用同一修订号）必须 stale 且不再触发钩子。
	expect(await proposals.applyIfCurrent(proposal, signal)).toEqual({
		status: 'stale',
	})
	expect(fired).toEqual(['changed'])
})

test('manual accent edit flips accentSource to manual and clearing accent removes accentSource', async () => {
	using project = await fixture({
		accent: '#3b6ea5',
		accentSource: 'main-visual',
	})
	const first = await snapshotRevision(project)
	// 修改无关字段时保留现有的 main-visual 来源标记。
	const unrelated = await saveSettings(project, volumeId, {
		workId,
		revision: first.revision,
		settings: { ...first.settings, adaptation: 'condensed' },
	})
	expect(unrelated.settings.accentSource).toBe('main-visual')
	// 手动修改 accent 必须切到 manual（即使调用方未改 accentSource）。
	const manual = await saveSettings(project, volumeId, {
		workId,
		revision: unrelated.revision,
		settings: { ...unrelated.settings, accent: '#c04030' },
	})
	expect(manual.settings.accent).toBe('#c04030')
	expect(manual.settings.accentSource).toBe('manual')
	// 清空 accent 同时清空 accentSource，行为与旧契约一致。
	const { accent: _dropped, ...withoutAccent } = manual.settings
	const cleared = await saveSettings(project, volumeId, {
		workId,
		revision: manual.revision,
		settings: withoutAccent,
	})
	expect(cleared.settings.accent).toBeUndefined()
	expect(cleared.settings.accentSource).toBeUndefined()
})
