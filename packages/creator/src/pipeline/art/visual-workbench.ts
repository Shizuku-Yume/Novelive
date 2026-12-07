import { createHash, randomUUID } from 'node:crypto'
import { projectFiles } from '@novelive/format/model'
import { pool } from '../../agent/index.js'
import { entryOwner } from '../../project/series/ownership'
import { SpendBudgetError } from '../../usage/spend'
import { recordProfile } from '../postprocess'
import {
	characterBriefFallback,
	characterDesignReference,
	selectStyleReferences,
	styleDescriptionText,
} from './drawing'
import { saveWebp } from './install'
import { paint } from './paint'
import type { ArtBible } from './plan'
import {
	type ArtContext,
	type CostumeCandidateBudget,
	configuredProfile,
	file,
	nativeSize,
	outputSize,
	type PaintStop,
	writeRegistry,
} from './production'
import type { Drawing } from './prompt'

/**
 * 视觉设定工作台的出图后端（规格「视觉设定工作台」；契约 task06/contract.md）。
 *
 * 与确认点 1 的 candidates.ts 分家：那里一次画完 3 张主视觉 + 全部造型候选
 * 交给「三选一」确认页；这里只画工作台要的东西——
 *
 * - 造型候选按组（角色/造型）成批：首批 3 张；「在这张基础上改」带修改意见
 *   与基底候选重画 count 张。造型候选的生成门禁（画风定稿）由调用方
 *   （session.ts）按工作台状态判定，本模块只管画。
 * - 画风样张组（cardId 'style' + costumeId 'sample'）：没有参考图的纯文字兜底
 *   作品用书中主要角色画几张样张，选中的一张经 style-samples 的
 *   chooseStyleSample 写成本作画风参考；样张的重画与造型候选共用命令，
 *   修改意见进内容段、基底样张作 identity 参考（本模块的样张绘制通道）。
 * - 主视觉只画一张：画风定稿后触发，用途只剩作品主色与书库封面
 *   （contract.md §6 / Revision (s2)），不参与画风参考，画砸不阻塞定稿。
 *
 * 候选路径沿用 candidates/ 的确定性布局（同 id 同路径），批次重跑靠文件
 * 存在性检查零成本收敛——与 candidates.ts 相同的恢复语义；样张的随机 id
 * 是例外（一批候选是一组一次性对象，版本号已在路径里区分批次）。
 */

/** 造型候选的一批绘制进度（沿用准备阶段 candidates 计数器语义）。 */
export type CostumeBatchProgress = {
	begin: (total: number) => void
	jobDone: (id: string, failed: boolean) => void
}

export type PermanentFailureReason = 'unsupported' | 'content_policy'

export type CostumeBatchResult = {
	/** 画成并落盘的候选（含存在性检查直接复用的），按批内顺序。 */
	candidates: { cachePath: string }[]
	/** 本批失败张数（PREP-9 语义）。 */
	failed: number
	/** 整组零产出且全部失败均为永久性原因时附带；存在任意成功或一时性失败时缺省。 */
	permanentFailure?: {
		reason: PermanentFailureReason
		message: string
	}
}

type CostumeJob = {
	id: string
	path: string
	fallbackPath: string
	drawing: Drawing
	optionalReference: boolean
}

type PermanentFailure = { reason: PermanentFailureReason; message: string }

/**
 * 判定单张候选的 paint 停机是否属于永久性失败（同一模型/内容下重试不会改变结论）：
 * - 模型/能力不支持（provider-unsupported / unsupported / matting）：换模型前重开不会成功。
 * - 内容审核拒绝（moderation / reference）：paint 内部已完成去血腥重写，再次被拒即永久拒绝。
 * 其余停机（retries / provider-outcome / escalated）及异常均视为一时性失败（维持既有恢复语义）。
 */
function classifyPermanentStop(
	stop: PaintStop,
	message: string,
): PermanentFailure | undefined {
	switch (stop) {
		case 'provider-unsupported':
		case 'unsupported':
		case 'matting':
			return { reason: 'unsupported', message }
		case 'moderation':
		case 'reference':
			return { reason: 'content_policy', message }
		case 'retries':
		case 'provider-outcome':
		case 'escalated':
			return undefined
	}
}

async function runCostumeJobs(
	ctx: ArtContext,
	directory: string,
	jobs: CostumeJob[],
	budget: CostumeCandidateBudget,
	progress?: CostumeBatchProgress,
): Promise<CostumeBatchResult> {
	const lanes = pool(Math.max(1, ctx.options.image.concurrency))
	const persistCandidate = async (
		path: string,
		png: Buffer,
		portrait: boolean,
	) => {
		const profile = await saveWebp(
			ctx,
			path,
			png,
			outputSize(ctx, portrait),
			configuredProfile(ctx),
		)
		await writeRegistry(ctx, () => recordProfile(ctx.project, path, profile))
	}
	let failed = 0
	type JobOutcome =
		| { job: CostumeJob; saved: true }
		| { job: CostumeJob; saved: false; permanent?: PermanentFailure }
	const draw = async (job: CostumeJob): Promise<JobOutcome> => {
		if (await file(ctx, job.path)) return { job, saved: true }
		const result = await paint(
			ctx,
			job.drawing,
			nativeSize(ctx, true),
			true,
			false,
			job.optionalReference,
			budget,
			undefined,
			1,
			`${directory}/${job.id}`,
		)
		// 供应商能力缺失（透明底/参考图不受支持）是这张候选自己的技术失败：
		// 计进批次的 failed 张数（PREP-9），不炸掉整批——同批其余候选与
		// 后续角色的批次照常画完，快照按组透出失败计数供重试入口。
		if ('issue' in result && result.stop === 'provider-unsupported') {
			failed += 1
			return {
				job,
				saved: false,
				permanent: classifyPermanentStop(result.stop, result.issue),
			}
		}
		const retained = 'png' in result ? result.png : result.reviewed
		if (!retained) {
			failed += 1
			return {
				job,
				saved: false,
				permanent:
					'issue' in result
						? classifyPermanentStop(result.stop, result.issue)
						: undefined,
			}
		}
		await persistCandidate(job.path, retained, true)
		return { job, saved: true }
	}
	progress?.begin(jobs.length)
	const settled = await Promise.allSettled(
		jobs.map((job) =>
			lanes.run(
				async () => {
					try {
						const outcome = await draw(job)
						progress?.jobDone(job.id, !outcome.saved)
						return outcome
					} catch (error) {
						progress?.jobDone(job.id, true)
						throw error
					}
				},
				{ signal: ctx.options.signal },
			),
		),
	)
	ctx.options.signal?.throwIfAborted()
	const candidates: { cachePath: string }[] = []
	// 预算拒绝是整批的硬停止，不是单张候选的技术失败：paint 特意把
	// SpendBudgetError 原样重抛（models.ts——SDK 重试包装之外保预算语义），
	// 这里必须在计数 failed 之前沿 cause 链找出来原样抛出，否则一次预算
	// 耗尽会被静默吞掉——批次报成功、准备腿报 done、budget_paused 永远
	// 透不出来（failure-kind.ts 的 budgetRefusal 契约；classify.ts 同一
	// 约定）。其余单候选爆炸（抠图崩溃、写盘失败等 paint 之外的意外）留在
	// allSettled 的拒绝里：与供应商能力缺失同一语义——其余候选照常收集，
	// 只有中止信号（上面的 throwIfAborted）能中止整批。拒绝原因进 console；
	// 界面侧的失败透出是该组的 failed 计数，不是异常。
	for (const result of settled)
		if (result.status === 'rejected') {
			// cause 链成环（a.cause = b、b.cause = a，甚至自环）在畸形
			// 包装器下并非不可能——无限深走会挂死整个批次，层数封 8 层
			// 封顶：真实的包装链（SDK 重试层 + paint 一层）远到不了。
			for (
				let current: unknown = result.reason, depth = 0;
				current instanceof Error && depth < 8;
				current = current.cause, depth += 1
			)
				if (current instanceof SpendBudgetError) throw current
			console.error('造型候选绘制失败', result.reason)
		}
	let firstPermanent: PermanentFailure | undefined
	let hasTransientFailure = false
	for (const [index, result] of settled.entries()) {
		const saved = result.status === 'fulfilled' && result.value.saved
		// 存在性检查兜底：批次重跑时未画就存在的文件同样算候选（确定性路径）。
		if (saved || (await file(ctx, jobs[index].path)))
			candidates.push({ cachePath: jobs[index].path })
		// 意外拒绝计进 failed（与 provider-unsupported 同一透出通道）——
		// 不计数的话爆炸的候选既不落盘也不进失败计数，界面连重试入口都
		// 没有，批次黑洞。幸存者文件与失败计数互斥：爆炸却留下可用文件
		// 的候选已经进了候选集，failed 语义是没画成的张数（PREP-9）。
		else if (result.status === 'rejected') {
			failed += 1
			hasTransientFailure = true
		} else if (!result.value.saved && result.value.permanent) {
			firstPermanent ??= result.value.permanent
		} else {
			hasTransientFailure = true
		}
	}
	const permanentFailure =
		candidates.length === 0 &&
		failed > 0 &&
		!hasTransientFailure &&
		firstPermanent
			? firstPermanent
			: undefined
	return {
		candidates,
		failed,
		...(permanentFailure ? { permanentFailure } : {}),
	}
}
/**
 * 画风样张的一批候选（spec「画风怎么定」末档：「用书中主要角色画几张画风
 * 样张，选中的一张作为本作的画风参考」）。与 style-samples.ts 的探索性生成
 * 不同：这是工作台 (style, sample) 组的版本化出图通道——首张样张轮换使用
 * 第一卷主要角色（同一 compileImagePrompt 生产线通道），重画时修改意见进
 * 内容段、基底样张作 identity 参考。路径确定性按版本号分层
 * （candidates/style/sample/v<version>/<id>.webp）：批次重跑靠文件存在性
 * 检查零成本复用，版本之间互不覆盖；`assets/style/samples/` 的清理语义
 * 只属于 style-samples 的探索通道，工作台样张不进那个目录。
 */
export async function drawStyleSampleBatch(
	ctx: ArtContext,
	bible: ArtBible,
	input: {
		version: number
		count: number
		firstVolumeChapters: readonly string[]
		note?: string
		baseCachePath?: string
		progress?: CostumeBatchProgress
	},
): Promise<CostumeBatchResult> {
	const characters = bible.characters.filter(
		(character) =>
			character.major &&
			character.firstSeenChapter !== undefined &&
			input.firstVolumeChapters.includes(character.firstSeenChapter),
	)
	const count = Math.max(1, Math.floor(input.count))
	const budget: CostumeCandidateBudget = { matting: {} }
	const jobs: CostumeJob[] = []
	for (const i of Array.from({ length: count }, (_, index) => index + 1)) {
		const character = characters.length
			? characters[(i - 1) % characters.length]
			: undefined
		const costume = character?.costumes?.[0]
		const id = randomUUID().replaceAll('-', '').slice(0, 12)
		const path = `candidates/style/sample/v${input.version}/${id}.webp`
		const references: Drawing['references'] = input.baseCachePath
			? [
					{
						role: 'identity',
						path: input.baseCachePath,
						label: 'style sample base candidate to modify',
					},
				]
			: []
		jobs.push({
			id,
			path,
			fallbackPath: path.replace(/\.webp$/, '-fallback.webp'),
			drawing: {
				kind: 'character',
				description:
					(character
						? `${character.name}${costume ? `穿着${costume.description}` : ''}的立绘`
						: '书中主要角色的立绘') +
					(input.note ? `。修改意见：${input.note}` : ''),
				characterDescriptionFallback: character
					? characterBriefFallback(character, costume?.description)
					: undefined,
				style: styleDescriptionText(bible.style),
				references,
				characters: character ? [character] : [],
				keep: [],
			},
			optionalReference: false,
		})
	}
	return runCostumeJobs(
		ctx,
		'candidates/style/sample',
		jobs,
		budget,
		input.progress,
	)
}

function costumeStyleDrawing(
	bible: ArtBible,
	character: ArtBible['characters'][number],
	costume: NonNullable<ArtBible['characters'][number]['costumes']>[number],
	references: Drawing['references'],
	instruction?: string,
): Drawing {
	return {
		kind: 'character',
		description:
			`${character.name}：${costume.description}` +
			(instruction ? `。修改意见：${instruction}` : ''),
		characterDescriptionFallback: characterBriefFallback(
			character,
			costume.description,
		),
		style: styleDescriptionText(bible.style),
		references,
		characters: [character],
		keep: [],
	}
}

/**
 * 一套造型的首批候选（每张 id costume-1..count，确定性路径）。
 * illustrations 给出该角色的 EPUB 身份参考时，第 1 张换成以插图为身份参考的
 * costume-epub 编辑（内容键含插图哈希——插图不变即复用），与 candidates.ts
 * 同一语义；其余候选用裁切身份参考（references[0]，若有）。
 */
export async function drawCostumeBatch(
	ctx: ArtContext,
	bible: ArtBible,
	character: ArtBible['characters'][number],
	costume: NonNullable<ArtBible['characters'][number]['costumes']>[number],
	options: {
		count?: number
		illustration?: { cachePath: string }
		progress?: CostumeBatchProgress
	} = {},
): Promise<CostumeBatchResult> {
	const count = Math.max(1, Math.floor(options.count ?? 3))
	const styleScope = await entryOwner(
		ctx.project,
		ctx.options.readScope ?? ctx.scope,
		ctx.scope,
		projectFiles.style,
		bible.style.id,
	)
	const cachePath = (path: string) =>
		projectFiles.style(styleScope).path.replace('bible/style.json', path)
	const directory = `candidates/characters/${character.id}/${costume.id}`
	const budget: CostumeCandidateBudget = { matting: {} }
	const references = selectStyleReferences(
		bible.style,
		'character',
		character.figure,
	)
	const designReference = characterDesignReference(character)
	const jobs: CostumeJob[] = []
	for (const i of Array.from({ length: count }, (_, index) => index + 1)) {
		if (i === 1 && options.illustration) {
			const key = createHash('sha256')
				.update(await ctx.project.readFile(options.illustration.cachePath))
				.digest('hex')
			const path = cachePath(`${directory}/costume-epub-${key}.webp`)
			jobs.push({
				id: 'costume-epub',
				path,
				fallbackPath: path.replace(/\.webp$/, '-fallback.webp'),
				drawing: costumeStyleDrawing(bible, character, costume, [
					...selectStyleReferences(bible.style, 'character', character.figure),
					{
						role: 'identity',
						path: options.illustration.cachePath,
						label: `${character.id} EPUB character design reference`,
					},
				]),
				optionalReference: true,
			})
			continue
		}
		const id = `costume-${i}`
		const path = cachePath(`${directory}/${id}.webp`)
		jobs.push({
			id,
			path,
			fallbackPath: path.replace(/\.webp$/, '-fallback.webp'),
			drawing: costumeStyleDrawing(bible, character, costume, [
				...references,
				...(designReference ? [designReference] : []),
			]),
			optionalReference: false,
		})
	}
	return runCostumeJobs(ctx, directory, jobs, budget, options.progress)
}

/**
 * 「在这张基础上改」：以基底候选为身份参考重画 count 张，修改意见进内容段
 * （第一张参考图即基底——模型照着它改）。候选 id 按版本号命名
 * （redraw-v<version>-<i>），版本之间路径互不覆盖，历史完整保留。
 * 空组重试（视觉门禁 W2-04）：组没有任何候选版本时没有基底可指——
 * baseCachePath 缺省即首批语义（无身份参考，修改意见仍进内容段），
 * 参考图与 drawCostumeBatch 同一 selectStyleReferences 来源。
 */
export async function redrawCostumeBatch(
	ctx: ArtContext,
	bible: ArtBible,
	character: ArtBible['characters'][number],
	costume: NonNullable<ArtBible['characters'][number]['costumes']>[number],
	input: {
		baseCachePath?: string
		note: string
		count: number
		version: number
		progress?: CostumeBatchProgress
	},
): Promise<CostumeBatchResult> {
	const styleScope = await entryOwner(
		ctx.project,
		ctx.options.readScope ?? ctx.scope,
		ctx.scope,
		projectFiles.style,
		bible.style.id,
	)
	const cachePath = (path: string) =>
		projectFiles.style(styleScope).path.replace('bible/style.json', path)
	const directory = `candidates/characters/${character.id}/${costume.id}`
	const budget: CostumeCandidateBudget = { matting: {} }
	const jobs: CostumeJob[] = []
	for (const i of Array.from(
		{ length: input.count },
		(_, index) => index + 1,
	)) {
		const id = `redraw-v${input.version}-${i}`
		const path = cachePath(`${directory}/${id}.webp`)
		jobs.push({
			id,
			path,
			fallbackPath: path.replace(/\.webp$/, '-fallback.webp'),
			drawing: costumeStyleDrawing(
				bible,
				character,
				costume,
				[
					...(input.baseCachePath
						? [
								{
									role: 'identity' as const,
									path: input.baseCachePath,
									label: `${character.id} base candidate to modify`,
								},
							]
						: []),
					...selectStyleReferences(bible.style, 'character', character.figure),
				],
				input.note,
			),
			optionalReference: false,
		})
	}
	return runCostumeJobs(ctx, directory, jobs, budget, input.progress)
}

/**
 * 画风定稿后的一张主视觉（spec：「主视觉不再决定画风；仍在画风定稿后画一张，
 * 用于作品主色和书库封面」）。落盘到 style 条目所有者层级下的
 * `assets/style/main-visual.webp`——与 install.ts 沿用至今的消费路径一致。
 * 画风参考照旧进提示词（它描写的是作品世界的一张图，不是画风来源），
 * 引用关系不写进 bible/style.json。
 */
/**
 * 主视觉落盘路径的唯一判定（GAP 1 修复，task06）：画风条目所有者层级下的
 * `assets/style/main-visual.webp`——系列级画风画进项目根的
 * `assets/style/main-visual.webp`，作品级画风画进
 * `volumes/<id>/works/<id>/assets/style/main-visual.webp`。快照探测、封面/
 * 主色消费方必须经同一判定读文件（session.workbenchVisual 是引用方），
 * 否则作品级兜底的画风会把主视觉画到快照永远看不见的路径。
 */
export async function mainVisualPath(
	ctx: ArtContext,
	bible: ArtBible,
): Promise<string> {
	const styleScope = await entryOwner(
		ctx.project,
		ctx.options.readScope ?? ctx.scope,
		ctx.scope,
		projectFiles.style,
		bible.style.id,
	)
	return projectFiles
		.style(styleScope)
		.path.replace('bible/style.json', 'assets/style/main-visual.webp')
}

export async function drawMainVisual(
	ctx: ArtContext,
	bible: ArtBible,
	options?: { force?: boolean },
): Promise<{ cachePath: string }> {
	const path = await mainVisualPath(ctx, bible)
	if (!options?.force && (await file(ctx, path))) return { cachePath: path }
	const result = await paint(
		ctx,
		{
			kind: 'main-visual',
			description: bible.style.description,
			style: styleDescriptionText(bible.style),
			references: selectStyleReferences(bible.style, 'main-visual'),
			characters: [],
			keep: [],
		},
		nativeSize(ctx, false),
		false,
		false,
		false,
		undefined,
		undefined,
		1,
		'main-visual',
	)
	const retained = 'png' in result ? result.png : result.reviewed
	if (!retained)
		throw new Error('issue' in result ? result.issue : '主视觉没有画成')
	const profile = await saveWebp(
		ctx,
		path,
		retained,
		outputSize(ctx, false),
		configuredProfile(ctx),
	)
	await writeRegistry(ctx, () => recordProfile(ctx.project, path, profile))
	return { cachePath: path }
}
