import { projectFiles, type Style } from '@novelive/format/model'
import type { createConfigStore } from '../../config'
import { fallbackStyle } from '../../pipeline/art/style-binding'
import { existing, readBible } from '../../synthesis/patch'
import { validateStyleReferences } from '../../synthesis/style-references'
import type { Project } from '../index'
import type { ProductionStage } from '../production/types'
import { resolveBible } from '../series/resolve'

/**
 * Role model resolution for one production work: every pipeline role's
 * connection plus the writer preset and text concurrency.
 */
export async function productionModels(
	config: ReturnType<typeof createConfigStore>,
	presetId?: string,
	stages?: readonly ProductionStage[],
) {
	// reviewer-visual is the one production role whose resolution validates a
	// capability (vision); a run without the art stage never reviews images.
	// illustration-screening is deliberately NOT resolved here: it is the
	// vision role crop-bearing entity cards run on, but resolving it eagerly
	// would block every production whose visual slot is text-only — including
	// writing-only runs that never import an illustration. Preparation and
	// resynthesis resolve it themselves, tolerating the vision-required
	// rejection exactly like the crop pass does.
	const art = !stages || stages.includes('art')
	const [
		organizer,
		director,
		artist,
		writer,
		reviewer,
		main,
		portrait,
		fast,
		visual,
		image,
		preset,
		textConcurrency,
	] = await Promise.all([
		config.resolveRoleModel('organizer'),
		config.resolveRoleModel('director'),
		config.resolveRoleModel('artist'),
		config.resolveRoleModel('writer'),
		config.resolveRoleModel('reviewer-script'),
		config.resolveRoleModel('painter-scene'),
		config.resolveRoleModel('painter-portrait'),
		config.resolveRoleModel('painter-variant'),
		art ? config.resolveRoleModel('reviewer-visual') : undefined,
		config.resolveImageModel(),
		config.resolveWriterPreset(presetId),
		config.resolveTextConcurrency(),
	])
	return {
		organizer,
		director,
		artist,
		writer,
		reviewer,
		main,
		portrait,
		fast,
		visual,
		image,
		preset,
		textConcurrency,
	}
}

export type ProductionModels = Awaited<ReturnType<typeof productionModels>>

/**
 * Production bible assembly: the work-scoped bible with the confirmed style
 * (series-approved style wins over work candidates) resolved for the art
 * pipeline.
 */
export async function productionBible(
	project: Project,
	volumeId?: string,
	workId?: string,
) {
	const bible =
		volumeId && workId
			? await resolveBible(project, { level: 'work', volumeId, workId })
			: await readBible(project)
	// 分层优先级（spec「画风怎么定」的既有规则 + 纯文字兜底的末档）：
	// 带参考图的 confirmed 条目永远压过没有参考图的（纯文字条目不抢
	// 画风库/插图来源）；同层内系列级 approved 压过作品级（继承语义）。
	// 纯文字兜底（references 为空）也是定稿事实——只在任何带图条目
	// 都不存在时生效，与 visual.ts 的 approvedVisual 同一份判定。
	const seriesEntries = volumeId
		? (
				await existing(() =>
					project.read(projectFiles.style({ level: 'series' })),
				)
			)?.entries
		: undefined
	const confirmed = (entries: typeof bible.style) =>
		entries.find(
			({ status, references }) => status === 'confirmed' && references?.length,
		)
	const approved = confirmed(bible.style) ?? confirmed(seriesEntries ?? [])
	const seriesStyle =
		!approved &&
		volumeId &&
		workId &&
		// 纯文字层内作品级优先（本作的事实压过继承的兜底）；系列级纯文字
		// 只在作品级连纯文字 confirmed 都没有时补位（继承链末档）。
		!bible.style.some(({ status }) => status === 'confirmed')
			? seriesEntries?.find(({ status }) => status === 'confirmed')
			: undefined
	// 画风来源顺序（spec「画风怎么定」）：创作者指定的画风库画风与原作
	// 彩色插图都是在进入制作前写进 bible/style.json 的真实条目（带参考图，
	// source 记来源）；一个都没有时落到纯文字兜底——固定句不变，但条目
	// 标 `source: { kind: 'none' }` + `noReferenceImage: true`，工作台据此
	// 提示「没有参考图，画风会偏 AI 默认」并提供画几张画风样张。系列级
	// 已确认画风的优先级不变：approved 条目继续盖过作品级候选。
	// 取值链：带图 confirmed（作品/系列）→ 系列级纯文字 confirmed（仅当
	// 作品级无任何 confirmed）→ 作品级纯文字 confirmed → 首条候选 → 兜底。
	const style: Style =
		approved ??
		seriesStyle ??
		bible.style.find(({ status }) => status === 'confirmed') ??
		bible.style[0] ??
		fallbackStyle()
	return {
		bible,
		art: {
			characters: bible.character,
			locations: bible.location,
			// 引用逐张按文件存在性过滤，不分候选/已定稿：作品包不带
			// assets/style/local/（originals 模式的原图引用在导入工程里
			// 全部失去文件），已定稿的条目同样可能带着读不到的引用——
			// paint 逐张 readFile，失效引用会把整张图的出图打成 ENOENT。
			style: await validateStyleReferences(project, style),
		},
	}
}
