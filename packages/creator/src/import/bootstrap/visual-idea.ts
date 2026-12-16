import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, extname, join, resolve } from 'node:path'
import { ImportFailureError } from '../../app/import-errors'
import { isFsError } from '../../fs-error'
import type {
	IllustrationCropIndex,
	VisualIdea,
	VisualIdeaUploadClassification,
	VisualIdeaUploadKind,
	WizardReport,
} from './types'

const referenceTypes = new Set(['.png', '.jpg', '.jpeg', '.webp'])

/**
 * 创作者拖入的参考图清单（视觉想法）：新工程读 visualIdea.references，
 * 旧工程的 externalReferences（导入时未分类的上传）并入同一份清单——
 * 两者从此走同一条裁切分类路径。去重保序，visualIdea 优先。
 * 更旧的工程只有合并清单 references（上传 + 入选插图副本）：插图副本
 * 由 selectedIllustrations 现算、不属上传，按命名剔除后剩下的才是
 * 创作者上传——不迁移这批图等于把旧工程创作者给的参考图静默丢掉。
 */
export function visualIdeaReferences(report: WizardReport): string[] {
	return [
		...new Set([
			...(report.visualIdea?.references ?? []),
			...(report.externalReferences ?? []),
			...(report.references ?? []).filter(
				(path) => !path.startsWith('source/references/illustration-'),
			),
		]),
	]
}

/** 报告里的视觉想法（迁移视角）：旧工程没有 visualIdea 字段时由
 * externalReferences 合成一个——恢复向导与准备阶段读到的形状一致。 */
export function reportVisualIdea(report: WizardReport): VisualIdea {
	const references = visualIdeaReferences(report)
	const idea = report.visualIdea
	return {
		...(idea?.styleId ? { styleId: idea.styleId } : {}),
		...(idea?.extraStyleText ? { extraStyleText: idea.extraStyleText } : {}),
		references,
	}
}

/** 视觉想法参考图的工程内落点：`source/references/visual-NN.<ext>`。
 * 与插图副本（`illustration-N.png`）和旧上传（`NN.ext`）命名错开，
 * 下游按清单成员关系分类，不靠文件名猜。 */
export function visualReferencePath(index: number, extension: string) {
	return `source/references/visual-${String(index + 1).padStart(2, '0')}${extension}`
}

/** 判断一个 visualIdea 参考路径是否已经在工程内（恢复向导重新核对时
 * 已入库的参考图不再复制一遍）。 */
export const isStoredVisualReference = (path: string) =>
	path.startsWith('source/references/')

/** 同一参考图路径的判定（名单去重）：逐字相同，或同一本机文件的不同
 * 写法（`/a/./b.png` 与 `/a//b.png` 这类规范化等价）。工程内相对路径
 * 不做规范化：它们由本应用落盘，写法本身唯一。 */
function sameVisualReference(a: string, b: string) {
	if (a === b) return true
	if (isStoredVisualReference(a) || isStoredVisualReference(b)) return false
	return resolve(a) === resolve(b)
}

/**
 * Classify one visual-idea upload from the crop index (spec「导入向导的
 * 视觉想法」): recognizing any known bible character (regardless of `major`
 * or first-seen volume) marks it as `'character'`, a monochrome image with
 * no recognized characters marks it as `'mono'` (excluded from style), and
 * any remaining colour or unindexed image is `'style'`.
 */
export function classifyVisualIdeaUpload(
	path: string,
	cropIndex: IllustrationCropIndex | undefined,
): VisualIdeaUploadKind {
	const entry = cropIndex?.illustrations.find(({ id }) => id === path)
	if (entry && entry.sightings.length > 0) return 'character'
	if (entry?.colorMode === 'mono') return 'mono'
	return 'style'
}

/** Partition visual-idea uploads into style references, character
 * references, and monochrome non-style images using the crop index. */
export function classifyVisualIdeaUploads(
	references: readonly string[],
	cropIndex: IllustrationCropIndex | undefined,
): VisualIdeaUploadClassification {
	const style: string[] = []
	const character: string[] = []
	const mono: string[] = []
	for (const path of references) {
		const kind = classifyVisualIdeaUpload(path, cropIndex)
		if (kind === 'character') character.push(path)
		else if (kind === 'mono') mono.push(path)
		else style.push(path)
	}
	return { style, character, mono }
}

export async function stageVisualIdeaUploads(
	projectRoot: string,
	ideaInput: VisualIdea,
) {
	const ideaReferences: string[] = []
	const usedIndices = new Set<number>()
	const storedReferences = await readdir(
		join(projectRoot, 'source/references'),
	).catch((error: unknown) => {
		if (isFsError(error, 'ENOENT', 'ENOTDIR')) return [] as string[]
		throw error
	})
	for (const file of storedReferences) {
		const onDisk = /^visual-(\d+)\.[^.]+$/.exec(file)
		if (onDisk) usedIndices.add(Number(onDisk[1]))
	}
	const allocateIndex = () => {
		let index = 0
		while (usedIndices.has(index + 1)) index++
		usedIndices.add(index + 1)
		return index
	}
	const hostPaths: string[] = []
	const uploads: { target: string; bytes: Buffer }[] = []
	for (const entry of ideaInput.references) {
		if (hostPaths.some((kept) => sameVisualReference(kept, entry))) continue
		if (isStoredVisualReference(entry)) {
			ideaReferences.push(entry)
			const stored = /^source\/references\/visual-(\d+)\.[^.]+$/.exec(entry)
			if (stored) usedIndices.add(Number(stored[1]))
			continue
		}
		if (!referenceTypes.has(extname(entry).toLowerCase()))
			throw new ImportFailureError(
				'unsupported_reference_format',
				`不支持的参考图格式：${basename(entry)}`,
			)
		hostPaths.push(entry)
		const extension = extname(entry).toLowerCase()
		const target = visualReferencePath(allocateIndex(), extension)
		uploads.push({ target, bytes: await readFile(entry) })
		ideaReferences.push(target)
	}
	if (ideaReferences.length > 50)
		throw new ImportFailureError('reference_limit', '参考图最多 50 张')
	return { ideaReferences, uploads, storedReferences }
}

export async function writeAndPruneVisualIdeaUploads(
	projectRoot: string,
	ideaReferences: readonly string[],
	uploads: readonly { target: string; bytes: Buffer }[],
	storedReferences: readonly string[],
	checkAborted: () => void,
) {
	if (uploads.length)
		await mkdir(join(projectRoot, 'source/references'), { recursive: true })
	for (const upload of uploads) {
		await writeFile(join(projectRoot, upload.target), upload.bytes)
		checkAborted()
	}
	const keptReferences = new Set(ideaReferences)
	for (const file of storedReferences)
		if (
			/^visual-\d+\.[^.]+$/.test(file) &&
			!keptReferences.has(`source/references/${file}`)
		)
			await rm(join(projectRoot, 'source/references', file), { force: true })
}
