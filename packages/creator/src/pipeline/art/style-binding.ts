import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
	formatVersion,
	overlayEntries,
	type ProjectScope,
	projectFiles,
	type Style,
} from '@novelive/format/model'
import { writeAuditedFiles } from '../../editor/history/storage'
import { encodeProjectDocument, type Project } from '../../project/index'
import { entryOwner } from '../../project/series/ownership'
import { optionalFile } from '../../project/series/resolve'
import { toLosslessWebp } from '../../style-library/analysis/steps'
import {
	confirmedStyleSamples,
	exportStyleForWork,
	type StyleLibraryStore,
} from '../../style-library/store'
import type { ArtContext } from './production'

/**
 * 作品绑定画风（spec「How it is built · 作品使用画风」）：创作者在画风库
 * 选定画风后，把生效描述和当前参考模式下的参考图复制进工程，画风条目记下
 * 来源（画风库 id + 复制时的版本）。复制是快照不是订阅——画风库之后改
 * 描述、换参考模式不影响已经开工的作品；要跟上就重新绑定一次。
 *
 * 目录布局（style 条目所有者层级下，系列级画风在工程根、卷/作品级在对应
 * 层级目录内）：
 * - `assets/style/<refId>.webp`：已确认样本（生成图，可分发）统一转无损
 *   webp 放在这层，随作品包导出。samples 模式下它们就是全部参考；
 *   originals 模式下排在原图引用之后（origin 'sample' 与原图可区分）。
 * - `assets/style/local/<refId>.<原扩展名>`：原图按原字节复制，只在本地——
 *   用户上传的原图多为第三方作品图，绝不随作品包分发（spec「What it must
 *   not do」）。导出 `.novelive` 时这个目录始终被跳过
 *   （format/package/contract.ts）。
 *
 * originals 模式（界面说明「原图效果更好、导出作品包只带样本」）的
 * references 分两段：前半指向 local/ 下的原图（本地出图始终读得到），
 * 后半是复制进 assets/style/ 的已确认样本。导出不带 local/，作品包导入
 * 成工程后原图引用失去文件，导入侧（share/project.ts）与解析侧
 * （synthesis/style-references.ts）都跳过缺失文件——剩下的样本引用与
 * 画风描述继续出图，正是 spec 的「没有原图就用样本和描述」。
 *
 * references 条目带上画风库的 refId（libraryReferenceId，open object 透传
 * 字段）：重新绑定同一画风时工作台能认出这批图来自哪一次绑定。
 */

function extensionOf(path: string): string {
	const match = /\.([a-z0-9]+)$/i.exec(path)
	return match?.[1]?.toLowerCase() ?? 'png'
}

/**
 * 与 install.ts 同一套落盘语义：文件（图片 + bible/style.json）合进一份
 * writeAuditedFiles 清单，要么一起落地要么一起不落地（崩溃恢复）。
 */
async function commitStyleFiles(
	project: Project,
	scope: ProjectScope,
	readScope: ProjectScope,
	target: Style,
	images: Map<string, Uint8Array>,
) {
	const owner = await entryOwner(
		project,
		readScope,
		scope,
		projectFiles.style,
		target.id,
	)
	const document = projectFiles.style(owner)
	const existing = await optionalFile(() => project.read(document))
	const files = new Map<string, string | Uint8Array>(images)
	files.set(
		document.path,
		encodeProjectDocument(document, {
			...existing,
			formatVersion,
			entries: overlayEntries(existing?.entries ?? [], [target]),
		}),
	)
	await writeAuditedFiles(project, files, () => {}, true)
}

/**
 * 把画风库画风绑定进工程。返回写入 bible/style.json 的画风条目
 * （status candidate——定稿是工作台的动作，绑定只负责把画风放进作品）。
 */
export async function bindLibraryStyle(
	ctx: ArtContext,
	store: StyleLibraryStore,
	stylesDir: string,
	styleId: string,
): Promise<Style> {
	const record = await store.get(styleId)
	const exported = exportStyleForWork(record, stylesDir)
	// 先解析条目真正的所有者层级：entry 可能已存在于外层（系列级），
	// commitStyleFiles 会把它写在那里——参考图路径必须以所有者层级为
	// 基准，否则写到外层的条目指着内层目录的文件（同 style-samples.ts）。
	const owner = await entryOwner(
		ctx.project,
		ctx.options.readScope ?? ctx.scope,
		ctx.scope,
		projectFiles.style,
		'style',
	)
	const base = projectFiles.style(owner).path.replace(/bible\/style\.json$/, '')
	const previousStyleDoc = await optionalFile(() =>
		ctx.project.read(projectFiles.style(owner)),
	)
	const previousReferences =
		previousStyleDoc?.entries.find((entry) => entry.id === 'style')
			?.references ?? []
	const images = new Map<string, Uint8Array>()
	const references: NonNullable<Style['references']> = []
	const copyReference = async (
		reference: (typeof exported.references)[number],
	) => {
		const bytes = await readFile(reference.absolutePath)
		ctx.options.signal?.throwIfAborted()
		let path: string
		if (reference.origin === 'original') {
			// 原图按原字节只进 local/，references 直接指过去：用户上传的
			// 原图绝不随作品包分发，导出跳过 local/ 后这批引用在导入工程里
			// 失去文件，由导入侧/解析侧按缺失文件跳过——本地出图始终读得到。
			path = `${base}assets/style/local/${reference.referenceId}.${extensionOf(reference.absolutePath)}`
			images.set(path, bytes)
		} else {
			// 样本是应用自生成图，可分发：转无损 webp 进 assets/style/ 随包导出。
			path = `${base}assets/style/${reference.referenceId}.webp`
			images.set(path, await toLosslessWebp(bytes))
		}
		references.push({
			path,
			description: '画风库参考图',
			assetType: reference.assetType,
			...(reference.tags ? { tags: reference.tags } : {}),
			origin: reference.origin,
			libraryReferenceId: reference.referenceId,
		} as NonNullable<Style['references']>[number])
	}
	for (const reference of exported.references) await copyReference(reference)
	// originals 模式在原图引用之后追加已确认样本（spec「作品包导入后没有
	// 原图就用样本和描述」）：原图不随作品包分发，没有这批样本导入工程
	// 就一张参考都不剩。origin 'sample' 与 samples 分支同一套挑选规则
	// （confirmedStyleSamples），字节转无损 webp 落在 assets/style/ 随包导出。
	if (exported.referenceMode === 'originals')
		for (const sample of confirmedStyleSamples(record, stylesDir))
			await copyReference(sample)

	const target: Style = {
		id: 'style',
		status: 'candidate',
		description: exported.description,
		...(references.length ? { references } : {}),
		source: { kind: 'library', styleId: record.id, version: exported.version },
		// 参考列表为空（库里还没有可用参考）时照样标「没有参考图」——
		// 契约 §5：references 为空时照样返回，调用方按没有参考图分支处理。
		...(references.length ? {} : { noReferenceImage: true }),
	}
	await commitStyleFiles(
		ctx.project,
		ctx.scope,
		ctx.options.readScope ?? ctx.scope,
		target,
		images,
	)
	const keepPaths = new Set(references.map((reference) => reference.path))
	const boundPrefix = `${base}assets/style/`
	for (const oldRef of previousReferences) {
		if (keepPaths.has(oldRef.path)) continue
		if (!oldRef.path.startsWith(boundPrefix)) continue
		if (oldRef.path === `${boundPrefix}main-visual.webp`) continue
		await rm(join(ctx.project.root, oldRef.path), { force: true })
	}
	return target
}

/**
 * 画风来源顺序（spec「画风怎么定」）：
 * 1. 创作者指定的画风库画风——bindLibraryStyle 写入的条目
 *    （source.kind 'library'）；
 * 2. 原作彩色插图（创作者没拒绝时）——adoptIllustrationStyle 写入的条目
 *    （source.kind 'illustration'）；
 * 3. 都没有时纯文字兜底：固定一句克制的叙事插画描述，条目标
 *    `source: { kind: 'none' }` + `noReferenceImage: true`，工作台据此
 *    提示「没有参考图，画风会偏 AI 默认」并提供用书中主要角色画几张
 *    画风样张（style-samples.ts）；选中样张后来源改记 'sample'。
 *
 * 兜底句与旧 productionBible 里写死的那句保持一致，但现在是带标记的
 * 诚实兜底，不再是静默的默认值。
 */
export const textOnlyFallbackDescription = '克制的叙事插画，自然光，线条干净'

/** 纯文字兜底画风条目：没有任何参考图时的最后一档。 */
export function fallbackStyle(): Style {
	return {
		id: 'style',
		status: 'candidate',
		description: textOnlyFallbackDescription,
		source: { kind: 'none' },
		noReferenceImage: true,
	}
}
/**
 * 原作彩色插图候选：从入选插图里挑出可作画风参考的彩色图。黑白插图
 * 只作人物参考（spec「插图裁切」：黑白只载人不载画风）。彩色/黑白标记
 * 是任务 03 的 colorMode；未标记的（旧工程、上传参考）按彩色算——老流程
 * 本来就把全部入选插图当候选，宁可多给不错杀。
 */
export function colourIllustrations<
	T extends { id: string; cachePath: string; colorMode?: string },
>(illustrations: readonly T[]): T[] {
	return illustrations.filter(
		(illustration) => illustration.colorMode !== 'mono',
	)
}

/**
 * 把原作彩色插图写成画风参考（来源顺序第 2 档）：入选插图复制进
 * `assets/style/`（统一无损 webp），条目记 `source: { kind: 'illustration' }`。
 * 插图不标 assetType——彩色插图里立绘、场景、CG 构图都有，没写类型的
 * 参考对每种素材类型都可用（docs/visuals.md §2.5），与插图在旧流程里
 * 直接当主视觉/补充参考的用法一致。「创作者没拒绝」由调用方
 * （prepareVisual / 工作台）按向导的勾选状态判断——勾掉的插图不进
 * 这里的输入列表。
 */
export async function adoptIllustrationStyle(
	project: Project,
	scope: ProjectScope,
	readScope: ProjectScope,
	illustrations: readonly { id: string; cachePath: string }[],
	description: string,
): Promise<Style> {
	// 同 bindLibraryStyle：先解析条目真正的所有者层级再定参考图路径——
	// 条目已存在于外层（系列级）时会写在那里，路径必须以它为基准。
	const owner = await entryOwner(
		project,
		readScope,
		scope,
		projectFiles.style,
		'style',
	)
	const base = projectFiles.style(owner).path.replace(/bible\/style\.json$/, '')
	const images = new Map<string, Uint8Array>()
	const references: NonNullable<Style['references']> = []
	for (const illustration of illustrations) {
		const bytes = await project.readFile(illustration.cachePath)
		images.set(
			`${base}assets/style/illustration-${illustration.id}.webp`,
			await toLosslessWebp(bytes),
		)
		references.push({
			path: `${base}assets/style/illustration-${illustration.id}.webp`,
			description: '原作插图',
			origin: 'original',
		})
	}
	const target: Style = {
		id: 'style',
		status: 'candidate',
		description,
		...(references.length ? { references } : {}),
		source: { kind: 'illustration' },
		...(references.length ? {} : { noReferenceImage: true }),
	}
	await commitStyleFiles(project, scope, readScope, target, images)
	return target
}
