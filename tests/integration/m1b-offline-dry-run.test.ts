import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import { compileScript } from '@novelive/format/script'
import { expect, test, vi } from 'vitest'
import { createConfigStore } from '../../packages/creator/src/config'
import {
	type ProductionSnapshot,
	productionSnapshotEvent,
} from '../../packages/creator/src/contract/production'
import { importTxtProject } from '../../packages/creator/src/import/wizard'
import { playbackAssetIds } from '../../packages/creator/src/pipeline/art/plan'
import { Project } from '../../packages/creator/src/project'
import { createProduction } from '../../packages/creator/src/project/production'
import { createReplayFetch } from '../../packages/creator/src/replay'
import * as spend from '../../packages/creator/src/usage/spend'
import { projectSpend } from '../../packages/creator/src/usage/spend'
import { evaluate } from '../../tools/quality/scorer'
import { configuration } from '../fixtures/cassettes/m1b-gate/fixture'
import {
	book,
	chapterIds,
	chapters,
	type Fault,
	fakeRelay,
} from '../fixtures/m1b-offline-relay'
import { tempdir } from '../fixtures/tempdir'
import { createTestCipher } from '../fixtures/test-cipher'

const scenarios: { name: string; faults: Fault[] }[] = [
	{ name: 'clean', faults: [] },
	...(
		[
			'malformed',
			'invalid-id',
			'reversed-staging-range',
			'over-budget',
			'staging-503',
			'writing-503',
			'missing-usage',
			'truncated',
			'rate-limit',
			'review-rate-limit',
			'image-failure',
			'image-null',
			'image-invalid-json',
			'image-overdelivery',
			'drawing-technical-rejection',
			'drawing-framing-exhausted',
			'drawing-moderation',
			'concurrent-sunburst',
			'download-failure',
			'download-body-failure',
			'soft-stop',
		] as const
	).map((fault) => ({ name: fault, faults: [fault] })),
	{
		name: 'staging-during-sunburst-draw',
		faults: ['image-overdelivery'],
	},
	{ name: 'reopen-mid-drawing', faults: [] },
	{
		name: 'drawing-rate-limit',
		faults: ['drawing-image-missing-usage', 'drawing-rate-limit'],
	},
	{ name: 'painter-reasoning', faults: ['painter-reasoning'] },
	{
		name: 'painter-reasoning-exhausted',
		faults: ['painter-reasoning', 'painter-reasoning-exhausted'],
	},
	{ name: 'audit-reasoning', faults: ['audit-reasoning'] },
	{
		name: 'review-cap-raise',
		faults: ['review-reasoning', 'review-rate-limit'],
	},
	{
		name: 'review-raised-cap-rate-limit',
		faults: ['review-reasoning', 'review-raised-cap-rate-limit'],
	},
	{
		name: 'mixed',
		faults: [
			'writing-503',
			'malformed',
			'staging-503',
			'invalid-id',
			'truncated',
			'missing-usage',
			'image-failure',
			'image-null',
			'image-invalid-json',
			'rate-limit',
			'review-rate-limit',
			'over-budget',
			'soft-stop',
			'download-failure',
			'download-body-failure',
		],
	},
]

test.each(scenarios)(
	'offline four-chapter production: $name',
	async ({ name, faults }) => {
		const root = await tempdir('novelive-m1b-offline-')
		const overdelivery = faults.includes('image-overdelivery')
		const overlap = name === 'staging-during-sunburst-draw'
		const reopenDrawing = name === 'reopen-mid-drawing'
		const painterReasoning = faults.includes('painter-reasoning')
		const auditReasoning = faults.includes('audit-reasoning')
		const auditHeld = Promise.withResolvers<void>()
		let auditCount = 0
		const drawing = Promise.withResolvers<void>()
		const settleDrawing = Promise.withResolvers<void>()
		let heldDraw = false
		let enteredOverlapStage = false
		const stageBudgetStarted = Promise.withResolvers<{
			allowance: ReturnType<typeof spend.settledChapterImageBudget>
		}>()
		let readHeldImageSettlement: (() => number | null | undefined) | undefined
		const heldImagesAtStage: (number | null | undefined)[] = []
		const settledBudget = spend.settledChapterImageBudget
		const stagingBudget = overlap
			? vi
					.spyOn(spend, 'settledChapterImageBudget')
					.mockImplementation((...args) => {
						const allowance = settledBudget(...args)
						if (enteredOverlapStage) {
							enteredOverlapStage = false
							stageBudgetStarted.resolve({ allowance })
						}
						return allowance
					})
			: undefined
		const published = new Map(
			chapterIds.map((id) => [id, Promise.withResolvers<void>()]),
		)
		// 工作台快照记忆（task 06）：visual 只在视觉阶段存活——开工后快照
		// 退役为 null——逐帧留下非 null 视觉快照，开工前的终态帧供断言。
		const visualSnapshots: NonNullable<ProductionSnapshot['visual']>[] = []
		const relay = fakeRelay(
			faults,
			false,
			overdelivery
				? (chapter) =>
						overlap && chapter === 3
							? drawing.promise
							: published.get(chapterIds[chapter - 2])?.promise
				: undefined,
			(chapter) => {
				if (!overlap || chapter !== 2 || heldDraw) return
				heldDraw = true
				drawing.resolve()
				return settleDrawing.promise
			},
			({ chapter, operation }) => {
				if (overlap && chapter === 3 && operation === 'stage')
					heldImagesAtStage.push(readHeldImageSettlement?.())
			},
			async ({ signal }) => {
				if (!reopenDrawing || ++auditCount !== 2) return
				auditHeld.resolve()
				signal.throwIfAborted()
				await new Promise<void>((_, reject) =>
					signal.addEventListener('abort', () => reject(signal.reason), {
						once: true,
					}),
				)
			},
		)
		const profile = join(root, 'profile')
		const config = createConfigStore(profile, createTestCipher(), true)
		let window = 0
		const windowBudget = () => ({
			tokens: 2_000_000,
			images: 50,
			softFraction: 0.8,
			runId: `offline-${window}`,
			usageCsv: join(root, `usage-${window}.csv`),
			// Explicit billing declarations for the whitelisted models this
			// harness configures (spec §2: usage/spend never branches on model
			// ids) — the image slot returns three output candidates per requested
			// image with a flat per-request token floor, and the text model's
			// reported usage overshoots the requested output tokens.
			modelBilling: {
				'gpt-image-2.6-sunburst': {
					imageOutputsPerRequest: 3,
					imageMinTokensPerRequest: 31_000,
				},
				'devin-swe-2-1': { outputOvershootFactor: 5 },
			},
		})
		const createHost = () =>
			createProduction(
				profile,
				config,
				{ fetch: relay.fetch },
				({ event }) => {
					if (!productionSnapshotEvent.check(event)) return
					if (event.payload.visual) visualSnapshots.push(event.payload.visual)
					if (!overdelivery) return
					for (const chapter of event.payload.chapters) {
						if (chapter.status === 'published')
							published.get(chapter.chapterId)?.resolve()
						if (
							overlap &&
							chapter.chapterId === chapterIds[2] &&
							chapter.status === 'producing' &&
							chapter.step === 'stage'
						)
							enteredOverlapStage = true
					}
				},
				() => {},
				windowBudget(),
			)
		let host!: ReturnType<typeof createHost>
		// Admissions carry no run attribution of their own: the test rotates
		// windows explicitly, so the window of every admission is the index
		// slice between rotation boundaries — no environment variables anywhere.
		const windowBounds: number[] = []
		const startWindow = () => {
			window++
			windowBounds.push(relay.admissions.length)
		}
		try {
			vi.stubGlobal('fetch', () => {
				throw new Error('Network is forbidden in the dry run')
			})
			vi.stubEnv('NL_REPLAY', '')
			startWindow()
			host = createHost()
			const sourcePath = join(root, 'river.txt')
			await writeFile(sourcePath, book)
			await config.update({
				...configuration,
				models: {
					...configuration.models,
					fast: { ...configuration.models.fast, contextWindow: 8192 },
					...(faults.includes('review-reasoning') && {
						main: {
							...configuration.models.main,
							model: 'devin-swe-2-1',
							maxOutputTokens: null,
						},
					}),
					...(auditReasoning && {
						visual: { ...configuration.models.visual, model: 'devin-swe-2-1' },
					}),
					image: {
						...configuration.models.image,
						retries: 3,
						...(name === 'concurrent-sunburst' && { concurrency: 8 }),
						...((reopenDrawing ||
							painterReasoning ||
							auditReasoning ||
							name === 'drawing-rate-limit' ||
							name === 'drawing-technical-rejection' ||
							name === 'drawing-framing-exhausted' ||
							name === 'drawing-moderation') && {
							concurrency: 1,
						}),
						...((overdelivery || name === 'concurrent-sunburst') && {
							model: 'gpt-image-2.6-sunburst',
						}),
					},
				},
				production: { roleModels: { artist: 'fast' } },
			})
			const result = await importTxtProject({
				sourcePath,
				folder: root,
				title: '河边手记',
				encoding: 'utf-8',
			})
			expect(result.status).toBe('ready')
			if (result.status !== 'ready') throw new Error('Fixture did not import')
			const { workId, projectDir } = result
			using project = await Project.open(projectDir)
			const series = await project.read(projectFiles.series)
			expect(series.volumeIds).toEqual(['v0001'])
			const work = await project.read(projectFiles.work('v0001', workId))
			expect(work.chapterIds).toEqual(chapterIds)
			expect(
				(await project.readFile(projectFiles.original('txt'))).toString(),
			).toBe(book)
			const reservations = () =>
				project.database
					.prepare(
						'SELECT id, run_id, tokens, images, actual_tokens, actual_images FROM spend_reservation ORDER BY id',
					)
					.all() as {
					id: number
					run_id: string
					tokens: number
					images: number
					actual_tokens: number | null
					actual_images: number | null
				}[]
			// 视觉设定工作台（task 06）：autoFinalize 取代确认点 1 的「不停」
			// 语义——准备阶段自动定稿画风卡、画造型首批候选、定稿已具备候选的
			// 角色卡，放行条件成立即提交章节行，第一章自动开工。设置必须在
			// start 之前写好：准备现读作品文件里的 settings。
			{
				using settingsProject = await Project.open(projectDir)
				const workFile = projectFiles.work('v0001', workId)
				const seededWork = await settingsProject.read(workFile)
				await settingsProject.write(workFile, {
					...seededWork,
					settings: { ...seededWork.settings, autoFinalize: true },
				})
			}
			await host.remember(workId, projectDir)
			let session = await host.get(workId)
			// D2 explicit start: opening the session no longer launches
			// preparation — the command drives it exactly the way the import
			// wizard's 开始制作 does, and resolves once the first model unit is
			// underway. 准备落定后章节行已提交、第一章自动开工——等相位离开
			// preview 即「开门」；制作本身不需任何确认。
			await session.start()
			await vi.waitFor(
				() => expect(session.snapshot().phase).not.toBe('preview'),
				{ timeout: 30_000 },
			)
			// 工作台开工前的终态（从快照事件的记忆取）：画风卡与角色卡全部
			// 定稿、造型候选版本落库——取代旧的「3 主视觉 + 1 角色候选」定点
			// 断言。两个时序事实必须先钉住，否则并发下断言必败：
			// 1. 相位离开 preview 只说明章节行已提交（开工）。准备腿的定稿/
			//    安装/收尾发射与开工在同一轮微任务里——高并发下绘制足够快，
			//    整轮定稿发射都能落在开门之后，立刻读记忆会抓到定稿前的瞬态。
			//    开工即制作推进，没有任何公共句柄能「只等准备腿落定而不动
			//    在飞绘制」，所以这里等的是放行门成立的快照帧本身——发射全部
			//    同步，帧一到记忆即完整，无需额外收干。
			// 2. 开工后工作台快照并不退役为 null（视觉活动持久行让它全程
			//    存活），高并发下样张/造型批次的补画帧在定稿之后继续交错进
			//    记忆——`.at(-1)` 抓到的是绘制中途的瞬态（角色卡仍在草稿、
			//    造型版本未落齐）。定位必须钉在放行门成立的那帧：它只在全卡
			//    定稿后成立，此后不再翻回 false（重开卡只在开工后且本测试
			//    从不触发），最后一帧即定稿序列的收尾帧。
			await vi.waitFor(
				() =>
					expect(
						visualSnapshots.some((visual) => visual.gates.firstChapterReady),
					).toBe(true),
				{ timeout: 30_000 },
			)
			const lastVisual = visualSnapshots.findLast(
				(visual) => visual.gates.firstChapterReady,
			)
			expect(lastVisual?.cards.length).toBeGreaterThan(0)
			expect(lastVisual?.cards.every((card) => card.status === 'final')).toBe(
				true,
			)
			expect(lastVisual?.gates).toEqual({
				styleFinal: true,
				firstChapterReady: true,
			})
			expect(lastVisual?.groups.length).toBeGreaterThan(0)
			expect(
				lastVisual?.groups.every((group) => group.versions.length > 0),
			).toBe(true)
			// Entity ids are minted deterministically by synthesis (`new-character-*`
			// for a Chinese source), never dictated by the fixture: the character
			// card id of the workbench is the bible id, exactly what the UI and
			// eval driver would drive.
			const castId =
				lastVisual?.cards.find((card) => card.kind === 'character')?.cardId ??
				''
			const reopen = async (newWindow = false) => {
				await host.close()
				const previous = reservations()
				const calls = relay.admissions.length
				if (newWindow) startWindow()
				host = createHost()
				session = await host.get(workId)
				await session.queue.idle()
				expect(relay.admissions).toHaveLength(calls)
				expect(reservations()).toEqual(previous)
			}
			if (reopenDrawing) {
				await Promise.race([
					auditHeld.promise,
					session.queue.idle().then(() => {
						throw new Error('Drawing finished before interruption')
					}),
				])
				const settled = relay.admissions
					.slice(0, -1)
					.filter(
						({ operation, chapter }) =>
							chapter === 1 &&
							['painter', 'image', 'visual'].includes(operation),
					)
				expect(settled.map(({ operation }) => operation)).toEqual([
					'painter',
					'image',
					'visual',
					'painter',
					'image',
				])
				const downloads = relay.downloads
				const boundary = relay.admissions.length
				await reopen()
				await session.continue()
				await session.queue.idle()
				// Kernel-era resume semantics: painter slots and visual audits are
				// journaled by (scope key, structured input hash), so a completed
				// journal row is reused verbatim after the crash and never re-hits
				// the relay. Image generation is deliberately not journaled — the
				// resumed draw step regenerates the same prompt (same request key,
				// one extra admission) — and the audit that was interrupted
				// mid-stream when the host closed never completed a journal row, so
				// the regenerated candidate is audited again with the identical
				// input. Everything else settled before the crash must not repeat.
				const postResume = relay.admissions.slice(boundary)
				for (const [index, { requestKey, operation }] of settled.entries()) {
					const repeats = postResume.filter(
						(row) => row.requestKey === requestKey,
					)
					// Only the interrupted asset's draw step restarts: its generation
					// re-dispatches exactly once. The first asset completed end to end
					// before the crash — painter, image and audit all stay settled —
					// and journaled painter/audit rows are reused verbatim.
					if (operation === 'image' && index === settled.length - 1)
						expect(repeats).toHaveLength(1)
					else expect(repeats).toEqual([])
				}
				// The audit interrupted at the boundary is the one admission the
				// pre-crash filter excluded; it re-runs exactly once against the
				// regenerated candidate bytes — same prompt, same request key.
				const resumedAudits = postResume.filter(
					({ operation, chapter }) => operation === 'visual' && chapter === 1,
				)
				expect(resumedAudits).toHaveLength(1)
				expect(resumedAudits[0].requestKey).toBe(
					relay.admissions[boundary - 1].requestKey,
				)
				expect(
					postResume.filter(
						({ operation, chapter }) =>
							operation === 'painter' && chapter === 1,
					),
				).toEqual([])
				// The regenerated candidate downloads once more: image generation is
				// not journaled, so the bytes the interrupted draw step produced are
				// fetched again inside the resumed step. Every settled download stays
				// settled — exactly one extra download total.
				expect(relay.downloads).toBe(downloads + 1)
			}
			const play = async (chapterId: string) => {
				const player = await host.player(workId, undefined, chapterId)
				const compiled = compileScript(player.script, {
					assets: player.registry.entries,
					speakers: player.speakers,
					customMarks: Object.keys(player.customMarks),
					paragraphIds: player.chapter.paragraphIds,
					sceneIds: player.chapter.sceneIds,
				})
				expect(compiled.diagnostics).toEqual([])
				expect(compiled.ok && compiled.scenes).toHaveLength(2)
				if (!compiled.ok) throw new Error('Player compilation failed')
				const used = playbackAssetIds(compiled.scenes)
				expect(used.size).toBeGreaterThan(0)
				for (const id of used) {
					const entry = player.registry.entries.find((asset) => asset.id === id)
					expect(entry?.path).toMatch(/^player\/(?!unavailable\/)/)
					expect(
						(await readFile(join(profile, 'cache', entry?.path ?? ''))).length,
					).toBeGreaterThan(0)
				}
				return player
			}
			let passedSecondGate = false
			let resumedBudget = false
			let recoveredFraming = false
			const retriedFaults = new Set<Fault>()
			const explicitAdmissions = new Set<number>()
			for (let attempts = 0; attempts < faults.length + 6; attempts++) {
				await session.queue.idle()
				const snapshot = session.snapshot()
				if (snapshot.phase === 'done') break
				if (snapshot.phase === 'confirm-first') {
					expect(passedSecondGate).toBe(false)
					if (name === 'concurrent-sunburst') {
						expect(
							relay.admissions.find(
								({ operation, chapter }) =>
									operation === 'stage' && chapter === 1,
							)?.imageAllowance,
						).toBe(10)
						// 定稿即安装（task 06 installBase）：立绘基准在准备期随角色
						// 定稿落注册表，第一章 staging 复用它而不再重画。章一出图是
						// 每场景 1 背景 + 9 CG（concurrent-sunburst 每场景 9 张），
						// 两场景共 (1+9)×2=20——旧确认点流程多画的两张正是重画的立绘
						// 基准（22→20）。「新图配额」按花费台账记：准备期 4 张造型候选
						// 各记 actual 1（reserve 3 只在在飞时占额），主视觉确认前不在库，
						// (50−4−5)/4=10。配额 11→10、出图 22→20 都是诚实会计。
						expect(
							relay.admissions.filter(
								({ operation, chapter }) =>
									operation === 'image' && chapter === 1,
							),
						).toHaveLength(20)
						// 宿主轮换（原在确认点 1 的视觉闸门做）：确认点 1 已废止，
						// 制作期唯一的静止门是 confirm-first——章节行在库、无在飞
						// 任务，轮换后记账与门禁断言不受影响，恰是原断言的落点。
						await host.close()
						startWindow()
						host = createHost()
						session = await host.get(workId)
						expect(session.snapshot().phase).toBe('confirm-first')
					}
					await play(chapterIds[0])
					expect(
						(await host.playerStatus(workId)).chapters.map(
							({ published }) => published,
						),
					).toEqual([true, false, false, false])
					passedSecondGate = true
					if (relay.pending.delete('soft-stop')) {
						const target = 1_596_000
						const used = reservations().reduce(
							(sum, row) => sum + (row.actual_tokens ?? row.tokens),
							0,
						)
						const fill = await projectSpend(project.database, windowBudget())(
							new Request('https://relay.invalid/v1/chat/completions', {
								method: 'POST',
								headers: { 'content-type': 'application/json' },
								body: JSON.stringify({
									model: 'offline-window-fill',
									messages: [],
									max_tokens: target - used,
								}),
							}),
							(request) => relay.fetch(request),
						)
						expect(fill.ok).toBe(true)
					}
					await session.continue()
					if (overlap) {
						const { allowance } = await stageBudgetStarted.promise
						expect(heldDraw).toBe(true)
						const live = reservations().filter(
							(row) => row.images > 0 && row.actual_images === null,
						)
						expect(live).toHaveLength(1)
						expect(live[0].images).toBe(3)
						readHeldImageSettlement = () =>
							reservations().find((row) => row.id === live[0].id)?.actual_images
						expect(
							await Promise.race([allowance, Promise.resolve('waiting')]),
						).toBe('waiting')
						expect(heldImagesAtStage).toEqual([])
						settleDrawing.resolve()
						await allowance
					}
					continue
				}
				const softStop =
					project.database
						.prepare('SELECT pause_reason FROM work WHERE work_id = ?')
						.get(workId)?.pause_reason === 'budget_paused'
				if (
					faults.includes('drawing-framing-exhausted') &&
					snapshot.status === 'stopped' &&
					!softStop
				) {
					expect(recoveredFraming).toBe(false)
					expect(snapshot.chapters[1]).toMatchObject({
						status: 'producing',
						issue: {
							kind: 'portrait_framing',
							detail: '立绘主体缺失，或头部、侧面超出画布。',
						},
					})
					expect((await host.playerStatus(workId)).chapters[1]?.published).toBe(
						false,
					)
					const rejected = relay.admissions.filter(
						({ fault }) => fault === 'drawing-framing-exhausted',
					)
					expect(rejected).toHaveLength(4)
					const portraitRuns = () =>
						project.database
							.prepare(
								`SELECT status, error_type FROM run WHERE kind = 'image' AND ref = '${castId}/coat/neutral' ORDER BY rowid`,
							)
							.all()
					expect(portraitRuns()).toEqual([
						{ status: 'needs_attention', error_type: 'portrait_framing' },
					])
					const settledDraws = project.database
						.prepare(
							"SELECT ref FROM run WHERE kind = 'image' AND status = 'done'",
						)
						.all()
					const boundary = relay.admissions.length
					const previous = reservations()
					await reopen()
					await session.continue()
					await session.queue.idle()
					expect(portraitRuns()).toEqual([
						{ status: 'needs_attention', error_type: 'portrait_framing' },
						{ status: 'done', error_type: null },
					])
					for (const { ref } of settledDraws)
						expect(
							project.database
								.prepare("SELECT 1 FROM run WHERE kind = 'image' AND ref = ?")
								.all(ref),
						).toHaveLength(1)
					expect(reservations().slice(0, previous.length)).toEqual(previous)
					expect(
						relay.admissions
							.slice(boundary)
							.filter(
								({ chapter, operation }) =>
									chapter === 2 &&
									['write', 'review', 'stage'].includes(operation),
							),
					).toEqual([])
					expect(
						project.database
							.prepare(
								"SELECT status, placeholder FROM task JOIN chapter ON chapter_id = ref_id WHERE kind = 'chapter' AND chapter_id = 'ch0002'",
							)
							.get(),
					).toMatchObject({ status: 'done', placeholder: 0 })
					await play(chapterIds[1])
					recoveredFraming = true
					continue
				}
				if (
					(faults.includes('painter-reasoning') ||
						faults.includes('painter-reasoning-exhausted')) &&
					snapshot.status === 'stopped' &&
					!softStop
				) {
					expect(snapshot.chapters[0]).toMatchObject({
						status: 'producing',
						issue: {
							kind: 'reasoning_limit',
							detail:
								'[reasoning_limit] Model generated reasoning but no answer',
						},
					})
					expect((await host.playerStatus(workId)).chapters[0]?.published).toBe(
						false,
					)
					const before = relay.admissions.length
					await reopen()
					await session.continue()
					await session.queue.idle()
					const repair = relay.admissions.slice(before)
					// Recovery after the reasoning_limit starts by re-running the
					// painter for the failed candidate; the exact output cap is a
					// transport detail (it depends on the configured ceiling), so
					// the consumer-visible pin is the painter-led recovery and the
					// cleared issue below.
					expect(repair[0]).toMatchObject({
						operation: 'painter',
						outputCap: 4096,
					})
					expect(session.snapshot().chapters[0]).not.toHaveProperty('issue')
					continue
				}
				if (!snapshot.blockedChapterId && !softStop)
					throw new Error(
						`Unexpected offline state: ${JSON.stringify(snapshot)}`,
					)
				const previous = reservations()
				const pauseIndex = relay.admissions.findLastIndex(({ fault }) => fault)
				if (relay.admissions[pauseIndex]?.fault)
					retriedFaults.add(relay.admissions[pauseIndex].fault as Fault)
				await reopen(softStop)
				if (softStop) {
					resumedBudget = true
					await session.continue()
				} else if (snapshot.blockedChapterId) {
					explicitAdmissions.add(relay.admissions.length)
					await session.retry(snapshot.blockedChapterId)
				}
				await session.queue.idle()
				for (const row of previous)
					expect(reservations().find(({ id }) => id === row.id)).toEqual(row)
			}
			expect(session.snapshot().phase, JSON.stringify(session.snapshot())).toBe(
				'done',
			)
			expect(passedSecondGate).toBe(true)
			if (faults.includes('drawing-framing-exhausted'))
				expect(recoveredFraming).toBe(true)
			if (auditReasoning) {
				const first = relay.admissions.findIndex(
					({ fault }) => fault === 'audit-reasoning',
				)
				expect(first).toBeGreaterThanOrEqual(0)
				const [low, high] = relay.admissions.slice(first, first + 2)
				expect(high).toMatchObject({
					operation: 'visual',
					chapter: low.chapter,
					visualBrief: low.visualBrief,
				})
				expect(high.outputCap).toBeGreaterThanOrEqual(low.outputCap ?? 0)
				expect(reservations()[first + 1].tokens).toBeGreaterThanOrEqual(
					reservations()[first].tokens,
				)
				expect(
					relay.admissions.filter(
						({ requestKey }) => requestKey === low.requestKey,
					).length,
				).toBeGreaterThanOrEqual(1)
			}
			if (painterReasoning) {
				const first = relay.admissions.findIndex(
					({ fault }) => fault === 'painter-reasoning',
				)
				expect(first).toBeGreaterThanOrEqual(0)
				const [low, high] = relay.admissions.slice(first, first + 2)
				expect(low.outputCap).toBe(4096)
				expect(high).toMatchObject({
					operation: 'painter',
					outputCap: 4096,
				})
				expect(
					relay.admissions.filter(
						({ requestKey }) => requestKey === low.requestKey,
					),
				).toHaveLength(2)
			}
			expect(resumedBudget).toBe(faults.includes('soft-stop'))
			if (faults.includes('reversed-staging-range')) {
				const first = relay.admissions.findIndex(
					({ fault }) => fault === 'reversed-staging-range',
				)
				expect(first).toBeGreaterThanOrEqual(0)
				// The kernel verify rejects the bad anchor inside the same run; the
				// correction turn of that run carries the rejection feedback in its
				// request — no separate repair pass. Scenes stage concurrently, so the
				// correction is the next stage admission of the same chapter that
				// carries feedback, not necessarily the adjacent row.
				const correction = relay.admissions
					.slice(first + 1)
					.find(
						(row) =>
							row.operation === 'stage' &&
							row.chapter === relay.admissions[first].chapter &&
							row.stagingRepair !== undefined,
					)
				expect(correction?.stagingRepair).toContain(
					'is not a line of this scene',
				)
				expect(explicitAdmissions.size).toBe(0)
			}
			for (const fault of ['staging-503', 'writing-503'] as const) {
				if (faults.includes(fault))
					expect(
						retriedFaults.has(fault),
						`${fault} must pause before Retry`,
					).toBe(true)
			}
			if (faults.includes('truncated')) {
				const first = relay.admissions.findIndex(
					({ fault }) => fault === 'truncated',
				)
				expect(first).toBeGreaterThanOrEqual(0)
				expect(
					relay.admissions
						.slice(first + 1)
						.some(
							(row) =>
								row.operation === 'stage' &&
								row.chapter === relay.admissions[first].chapter &&
								row.fault !== 'truncated',
						),
				).toBe(true)
			}
			if (faults.includes('missing-usage')) {
				expect(
					relay.admissions.some(
						({ operation, fault, tokens }) =>
							operation === 'stage' &&
							fault === 'missing-usage' &&
							tokens === null,
					),
				).toBe(true)
			}
			expect(
				(await host.playerStatus(workId)).chapters.map(
					({ published }) => published,
				),
			).toEqual([true, true, true, true])
			const players = []
			for (const chapterId of chapterIds) players.push(await play(chapterId))
			await reopen()
			expect(session.snapshot().phase).toBe('done')
			for (const [i, chapterId] of chapterIds.entries())
				expect(await play(chapterId)).toEqual(players[i])
			if (faults.includes('over-budget')) {
				expect(
					project.database
						.prepare(
							"SELECT run_id FROM run WHERE json_array_length(meta, '$.stageTrim') > 0",
						)
						.all().length,
				).toBeGreaterThan(0)
			}

			const report = await evaluate(
				await Promise.all(
					chapterIds.map(async (id, i) => ({
						id,
						producer: configuration.models.writing.model,
						speakers: [castId],
						bible: '阿妲追着河中的纸船。',
						maxLineChars: 50,
						source: chapters[i].map((text, offset) => ({
							id: `p000${offset + 1}`,
							text,
						})),
						script: (
							await project.readFile(`source/production/${id}/draft.nvs`)
						).toString('utf8'),
					})),
				),
				{ ...configuration.models.main, model: 'offline-quality' },
				createReplayFetch({
					fetch: relay.fetch,
					spend: projectSpend(project.database, windowBudget()),
				}),
			)
			expect(report.trials.map(({ verdict }) => verdict)).toEqual([
				'pass',
				'pass',
				'pass',
				'pass',
			])
			expect([...relay.pending]).toEqual([])
			expect(relay.downloads).toBeGreaterThan(0)
			// pi-ai retries a header-stage 429/503 twice inside one stream and the
			// scheduler then retries the failed step twice more (spec §2.5), so one
			// logical outage surfaces as several same-key admissions before the
			// chapter blocks. Only the last hit of each chain is the consumer-
			// visible failure; it must be re-sent through an explicit retry, while
			// the earlier same-key hits are the intended transparent retries.
			const finalFaultHit = new Map<string, number>()
			for (const [i, admission] of relay.admissions.entries()) {
				if (
					!admission.fault ||
					!['staging-503', 'writing-503'].includes(admission.fault)
				)
					continue
				finalFaultHit.set(`${admission.fault}:${admission.requestKey}`, i)
			}
			for (const [chain, i] of finalFaultHit) {
				const admission = relay.admissions[i]
				const matches = relay.admissions
					.map((row, j) => [row, j] as const)
					.filter(
						([row, j]) => j > i && row.requestKey === admission.requestKey,
					)
				// The kernel-era writer/staging flow is deterministic, so one
				// request key is shared across the whole step — and across several
				// injected faults in the mixed scenario. The consumer-visible
				// invariant is recovery, not a singleton settle: the final hit of
				// every chain is followed by a settle of the same request (the
				// step re-entered through the operator's explicit retry), and that
				// recovery is never immediate — an explicit admission always sits
				// between the last denial and the settle that completes the step.
				// Usage-free successes reject the replay checkpoint inside the
				// same stream, so the missing-usage success is still the original
				// step attempt — yet it is the consumer-visible recovery because
				// the step only completes after the operator's explicit retry
				// re-entered the chapter.
				expect(matches.length, chain).toBeGreaterThan(0)
				const visible = matches.at(-1)?.[1] ?? -1
				expect([...explicitAdmissions].some((j) => i < j && j <= visible)).toBe(
					true,
				)
			}
			// Usage-free successes are excluded: their checkpoint rejection re-sends
			// the identical request inside the same stream, which is the intended
			// transparent recovery, not a duplicate settled stage.
			// Anti-duplication invariant (consumer-visible): the same settled
			// request is never produced twice without an intervening failure —
			// every repeat settle of one request key is a legitimate retry
			// recovery, so a fault admission always sits between two consecutive
			// settles of that key. In the kernel era the deterministic writer,
			// staging and review requests are re-run idempotently across step
			// retries, so a singleton-settle expectation no longer holds; the
			// fault-separated-settles invariant is what survives.
			const settledOps = relay.admissions.filter(
				({ operation, tokens, fault }) =>
					(operation === 'stage' || operation === 'write') &&
					tokens !== null &&
					fault !== 'truncated' &&
					fault !== 'missing-usage',
			)
			const faultedIndices = new Set(
				relay.admissions
					.map((row, j) => [row, j] as const)
					.filter(([row]) => row.fault)
					.map(([, j]) => j),
			)
			const byKey = new Map<string, number[]>()
			for (const row of settledOps) {
				const index = relay.admissions.indexOf(row)
				const list = byKey.get(row.requestKey) ?? []
				list.push(index)
				byKey.set(row.requestKey, list)
			}
			for (const [key, indices] of byKey) {
				for (let k = 1; k < indices.length; k++) {
					const between = Array.from(
						{ length: indices[k] - indices[k - 1] - 1 },
						(_, offset) => indices[k - 1] + offset + 1,
					)
					expect(
						between.some((j) => faultedIndices.has(j)),
						`${key.slice(0, 8)} settled twice with no intervening failure`,
					).toBe(true)
				}
			}
			const reviews = relay.admissions.filter(
				({ operation }) => operation === 'review',
			)
			// Transport-level retries replay the identical review request inside
			// one step: pi-ai resends a header-stage 429 twice per stream (spec
			// §2.5), so a denied scene surfaces as a same-key chain whose entries
			// flip to success once the outage clears. In the kernel era each
			// scene's fidelity review is a multi-turn agent run: a read-only
			// investigation probe first, then the verdict submission as a
			// continuation. Request keys are content hashes, so the
			// consumer-visible invariant is that a verdict-bearing continuation
			// — a request that already carries investigation tool results — is
			// never re-sent after it settled: re-sending it would recompute a
			// verdict already paid for. The opening probe carries no results
			// yet, so a step that genuinely fails (a reasoning-only reply, a
			// denied transport) and is retried re-runs it transparently; that
			// idempotent probe re-execution is the intended retry, not duplicate
			// work.
			const settledReviewIndex = new Map<string, number>()
			for (const [i, row] of reviews.entries()) {
				if (row.tokens === null || row.toolResults === 0) continue
				expect(
					settledReviewIndex.has(row.requestKey),
					`review ${row.requestKey.slice(0, 8)} settled twice`,
				).toBe(false)
				settledReviewIndex.set(row.requestKey, i)
			}
			const reviewDenial = faults.find(
				(fault) =>
					fault === 'review-rate-limit' ||
					fault === 'review-raised-cap-rate-limit',
			)
			if (faults.includes('drawing-rate-limit')) {
				const image = relay.admissions.find(
					({ fault }) => fault === 'drawing-image-missing-usage',
				)
				expect(image).toMatchObject({
					operation: 'image',
					tokens: null,
					images: 1,
				})
				// Image generation is neither journaled nor checkpointed, so the
				// scheduler's transient retry of the failed draw step regenerates
				// the same prompt: the usage-free first generation and its settled
				// regeneration share one request key in exactly two admissions.
				expect(
					relay.admissions
						.filter(({ requestKey }) => requestKey === image?.requestKey)
						.map(({ tokens, images, fault }) => ({ tokens, images, fault })),
				).toEqual([
					{ tokens: null, images: 1, fault: 'drawing-image-missing-usage' },
					{ tokens: 700, images: 1, fault: undefined },
				])
				const denied = relay.admissions.find(
					({ fault }) => fault === 'drawing-rate-limit',
				)
				expect(denied).toBeDefined()
				// The audit outage holds through the transport's two retries inside
				// the first stream (three same-key hits, spec §2.5), so the draw step
				// fails once as transient and the scheduler's automatic retry then
				// succeeds against the cleared fault without any explicit admission.
				expect(
					relay.admissions
						.filter(({ requestKey }) => requestKey === denied?.requestKey)
						.map(({ fault }) => fault),
				).toEqual([
					'drawing-rate-limit',
					'drawing-rate-limit',
					'drawing-rate-limit',
					undefined,
				])
				expect(explicitAdmissions.size).toBe(0)
				expect(
					session.queue
						.runLog(workId)
						.some(
							({ kind, steps }) =>
								kind === 'image' &&
								steps.some(({ errorType }) => errorType === 'transient') &&
								steps.some(
									({ purpose, status }) =>
										purpose === 'draw' && status === 'completed',
								),
						),
				).toBe(true)
			}
			if (faults.includes('drawing-technical-rejection')) {
				const candidates = relay.admissions.filter(
					({ operation, chapter }) => operation === 'image' && chapter === 1,
				)
				expect(candidates.slice(0, 3).map(({ fault }) => fault)).toEqual([
					'drawing-technical-rejection',
					'drawing-technical-rejection',
					undefined,
				])
				expect(candidates[2].requestKey).toBe(candidates[1].requestKey)
			}
			if (faults.includes('drawing-moderation')) {
				for (const role of ['painter', 'visual']) {
					const replies = relay.admissions.filter(
						({ operation, chapter }) => operation === role && chapter === 1,
					)
					expect(
						replies.slice(0, 2).map(({ desensitized }) => desensitized),
					).toEqual([false, true])
					expect(replies[1].requestKey).not.toBe(replies[0].requestKey)
					if (role === 'visual') {
						expect(replies[0].visualBrief).toBeTruthy()
						expect(replies[1].visualBrief).toContain(
							'A lantern on a quiet stone bridge at dusk.',
						)
						expect(replies[1].visualBrief).not.toBe(replies[0].visualBrief)
					}
				}
				expect(explicitAdmissions.size).toBe(0)
				// Asset-level moderation is handled inside paint() per spec §4.9
				// (painter and visual both rerun desensitized within the same draw
				// step), so the scheduler records one completed draw without failing
				// the task.
				expect(
					session.queue
						.runLog(workId)
						.some(
							({ kind, steps }) =>
								kind === 'image' &&
								steps.some(
									({ purpose, status }) =>
										purpose === 'draw' && status === 'completed',
								),
						),
				).toBe(true)
			}
			if (reviewDenial) {
				const raised = faults.includes('review-reasoning')
				// In the kernel era each scene's fidelity review is a multi-turn
				// agent run, so the legacy single-shot ordering (one reasoning
				// fault, one raised retry, one denial) no longer pins specific
				// admission positions. The consumer-visible invariants that
				// survive are about recovery, not order. First: the reasoning-only
				// reply fires on the first fidelity turn of the chapter.
				if (raised)
					expect(
						reviews.some(({ fault }) => fault === 'review-reasoning'),
					).toBe(true)
				// The denied request is the first review admission carrying the
				// denial fault; its chain is the consumer-visible rate-limit
				// outage and must end in a settle once the outage clears.
				const denied = reviews.findIndex(({ fault }) => fault === reviewDenial)
				expect(denied).toBeGreaterThanOrEqual(0)
				expect(reviews[denied].tokens).toBeNull()
				const deniedKey = reviews[denied].requestKey
				const chain = reviews.filter(
					({ requestKey }) => requestKey === deniedKey,
				)
				// Every denial in the chain carries no usage. Because the probe
				// is deterministic it shares one key across the whole chapter, so
				// settles of that key both precede the outage (the first attempt
				// the fault interrupted) and follow it — the consumer-visible
				// invariant is that the outage ends in recovery: the last same-key
				// admission settles, and no denial in the chain ever carries usage.
				expect(chain.some(({ tokens }) => tokens !== null)).toBe(true)
				expect(chain.at(-1)?.tokens).not.toBeNull()
				for (const row of chain.filter(({ fault }) => fault === reviewDenial))
					expect(row.tokens).toBeNull()
				// A rate-limit outage is transient: the scheduler retries the
				// review step automatically, so the denial surfaces as transient
				// step failures in the run log rather than an opaque final
				// failure. The injected outage is sized to exhaust even the
				// automatic retries, so the chapter blocks and the operator's
				// explicit retry completes it — the count of explicit retries is
				// incidental (other injected faults add their own in the mixed
				// scenario); the consumer-visible invariant is the transient
				// classification and the single completion below, not the count.
				const reviewSteps = session.queue
					.runLog(workId)
					.filter(
						({ kind, ref }) => kind === 'chapter' && ref === chapterIds[0],
					)
					.flatMap(({ steps }) => steps)
					.filter(({ purpose }) => purpose === 'review')
				// The rate-limit denial surfaces as transient step failures that
				// the automatic retry recovers from; the chapter ultimately
				// completes its review exactly once.
				expect(
					reviewSteps.some(
						({ status, errorType }) =>
							status === 'failed' && errorType === 'transient',
					),
				).toBe(true)
				expect(
					reviewSteps.filter(({ status }) => status === 'completed'),
				).toHaveLength(1)
				// Usage is recorded once per transport-level attempt whose reply
				// carries billable usage, so transparent retries that succeed — a
				// reasoning-only reply retried at a raised cap, or the settled
				// replay that ends a denied chain — each write their own row.
				// Denied transports carry no usage and contribute nothing, so the
				// recorded rows are exactly the settled admissions and their tokens.
				const settledReviews = reviews.filter(({ tokens }) => tokens !== null)
				expect(
					project.database
						.prepare(
							"SELECT COUNT(*) AS requests, SUM(usage_input + usage_output + usage_cache_read + usage_cache_write) AS tokens FROM usage WHERE purpose = 'review'",
						)
						.get(),
				).toEqual({
					requests: settledReviews.length,
					tokens: settledReviews.reduce(
						(sum, row) => sum + (row.tokens ?? 0),
						0,
					),
				})
			}
			for (const failed of relay.admissions.filter(
				({ fault }) =>
					fault === 'image-failure' ||
					fault === 'image-null' ||
					fault === 'image-invalid-json' ||
					fault === 'download-failure' ||
					fault === 'download-body-failure',
			)) {
				if (failed.fault === 'image-failure')
					// A generation-level 503 is retried by the SDK inside the same
					// render call (spec §2.5 default maxRetries): the outage holds
					// through all three attempts, after which the failure surfaces
					// exactly once — no further generation beyond the retry chain.
					expect(
						relay.admissions.filter(
							({ requestKey }) => requestKey === failed.requestKey,
						),
						'image-failure retries the generation exactly through the SDK chain',
					).toHaveLength(3)
				else
					expect(
						relay.admissions.filter(
							({ requestKey }) => requestKey === failed.requestKey,
						),
						`${failed.fault} must not repeat a generation`,
					).toHaveLength(1)
				if (
					failed.fault === 'download-failure' ||
					failed.fault === 'download-body-failure'
				)
					expect(
						relay.downloadAttempts.get(relay.admissions.indexOf(failed)),
					).toBe(2)
			}
			const ledger = reservations()
			expect(ledger).toHaveLength(relay.admissions.length)
			if (overdelivery) {
				expect(
					ledger.filter(({ actual_images }) => actual_images === 3),
				).toMatchObject([{ tokens: 31_000, images: 3, actual_tokens: 30_509 }])
				expect(
					relay.admissions.find(({ fault }) => fault === 'image-overdelivery')
						?.chapter,
				).toBe(1)
				// Settled staging admissions by chapter, for the allowance check:
				// the same stage-only slice the anti-duplication invariant uses.
				const stageKeys = relay.admissions.filter(
					({ operation, tokens, fault }) =>
						operation === 'stage' &&
						tokens !== null &&
						fault !== 'truncated' &&
						fault !== 'missing-usage',
				)
				for (const chapter of [2, 3, 4]) {
					const stages = stageKeys.filter((row) => row.chapter === chapter)
					const images = relay.admissions
						.filter((row) => row.operation === 'image' && row.chapter < chapter)
						.reduce((total, row) => total + (row.images ?? 0), 0)
					expect(stages.length).toBeGreaterThan(0)
					for (const stage of stages) {
						const allowance = expect(
							stage.imageAllowance,
							`chapter ${chapter} allowance`,
						)
						if (overlap && chapter === 3) {
							expect(heldImagesAtStage).toEqual(stages.map(() => 1))
							allowance.toBeGreaterThanOrEqual(
								Math.floor((50 - 5 - images) / 3),
							)
						} else {
							allowance.toBe(Math.floor((50 - 5 - images) / (5 - chapter)))
						}
					}
				}
			}
			const pair = (tokens: number | null, images: number | null) =>
				JSON.stringify([tokens, images])
			for (let i = 1; i <= window; i++) {
				const run = `offline-${i}`
				const rows = ledger.filter(({ run_id }) => run_id === run)
				// The window's admissions are the ordered slice between this
				// window's rotation boundary and the next one (or the end): the
				// relay keeps every admission in order and the test itself rotates
				// windows, so attribution needs no env vars or CSV mirror.
				const from = windowBounds[i - 1]
				const to = i < window ? windowBounds[i] : relay.admissions.length
				const windowAdmissions = relay.admissions.slice(from, to)
				if (reviewDenial)
					expect(
						windowAdmissions.filter(({ operation }) => operation === 'review')
							.length,
					).toBeGreaterThan(0)
				expect(
					rows
						.map(({ actual_tokens, actual_images }) =>
							pair(actual_tokens, actual_images),
						)
						.sort(),
				).toEqual(
					windowAdmissions
						.map(({ tokens, images, fault }) =>
							fault?.endsWith('rate-limit') || fault === 'drawing-moderation'
								? pair(0, 0)
								: pair(tokens, images),
						)
						.sort(),
				)
				expect(
					rows.reduce((sum, row) => sum + (row.actual_tokens ?? row.tokens), 0),
				).toBeLessThanOrEqual(1_600_000)
				expect(
					rows.reduce((sum, row) => sum + (row.actual_images ?? row.images), 0),
				).toBeLessThanOrEqual(50)
				for (const row of rows) {
					expect(row.actual_tokens ?? 0).toBeLessThanOrEqual(2 * row.tokens)
					expect(row.actual_images ?? 0).toBeLessThanOrEqual(2 * row.images)
				}
			}
			if (name === 'clean') {
				console.info(
					'Synthetic settled production usage by chapter:',
					chapterIds.map((id, i) => {
						const rows = relay.admissions.filter(
							({ chapter, operation }) =>
								chapter === i + 1 && operation !== 'quality',
						)
						return {
							id,
							tokens: rows.reduce((sum, row) => sum + (row.tokens ?? 0), 0),
							images: rows.reduce((sum, row) => sum + (row.images ?? 0), 0),
						}
					}),
				)
			}
		} finally {
			drawing.resolve()
			settleDrawing.resolve()
			for (const gate of published.values()) gate.resolve()
			await host?.close()
			stagingBudget?.mockRestore()
			vi.unstubAllEnvs()
			vi.unstubAllGlobals()
			await rm(root, { recursive: true, force: true })
		}
	},
	// The fault-heavy scenarios drive a complete four-chapter production
	// through a dozen pause/continue cycles with real file IO, image decode
	// and SQLite writes; the mixed scenario alone costs ~40s on an idle
	// machine, and the full suite runs every integration file concurrently.
	180_000,
)
