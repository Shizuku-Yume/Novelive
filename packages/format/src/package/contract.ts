import { compile, int, obj, type Static } from '@earendil-works/pi-schema'
import { entityId, formatVersion, sceneId, workId } from '../model/metadata'

export const packageFormatVersion = formatVersion
export const packageReaderVersion = 3
export const packageMimetype = {
	path: 'mimetype',
	index: 0,
	content: 'application/vnd.novelive+zip',
	compression: 'store',
} as const

export const releasedVersion = int({
	minimum: 1,
	maximum: Number.MAX_SAFE_INTEGER,
})
export const packageWorkIdentity = obj({ workId, version: releasedVersion })
export type PackageWorkIdentity = Static<typeof packageWorkIdentity>

export function packageUpdate(
	incoming: PackageWorkIdentity,
	installed: PackageWorkIdentity | null,
): 'new' | 'update' | 'current' | 'older' {
	if (!installed || incoming.workId !== installed.workId) return 'new'
	if (incoming.version > installed.version) return 'update'
	return incoming.version === installed.version ? 'current' : 'older'
}

const validEntity = compile(entityId).check
const validWork = compile(workId).check
const validScene = compile(sceneId).check

export function forkWorkIdentity(
	source: PackageWorkIdentity,
	newWorkId: string,
) {
	if (!validWork(newWorkId) || newWorkId === source.workId)
		throw new Error('Importing as a project requires a new work UUID')
	return { workId: newWorkId, version: 0, derivedFrom: { ...source } }
}

export function nextExportVersion(version: number): number {
	if (
		!Number.isSafeInteger(version) ||
		version < 0 ||
		version === Number.MAX_SAFE_INTEGER
	)
		throw new RangeError('Work release version is out of range')
	return version + 1
}

const validVersion = compile(releasedVersion).check

export function packageVersionStatus(
	format: unknown,
	minReader?: unknown,
):
	| 'current'
	| 'migrate'
	| 'invalid_version'
	| 'unsupported_format'
	| 'unsupported_reader' {
	if (!validVersion(format)) return 'invalid_version'
	if (format > packageFormatVersion) return 'unsupported_format'
	if (minReader !== undefined) {
		if (!validVersion(minReader)) return 'invalid_version'
		if (minReader > packageReaderVersion) return 'unsupported_reader'
	}
	return format < packageFormatVersion ? 'migrate' : 'current'
}

export type PackageJson = Readonly<Record<string, unknown>> & {
	readonly formatVersion: number
}
export type PackageJsonMigration = {
	readonly from: number
	readonly to: number
	migrate(path: string, document: PackageJson): PackageJson
}

export type PackageEntry = {
	kind: 'mimetype' | 'content' | 'source'
	compression: 'store' | 'deflate'
}

function scopedContent(parts: string[]) {
	if (parts.length === 1)
		return parts[0] === 'glossary.json' || parts[0] === 'styles.css'
	const [folder, ...file] = parts
	const relative = file.join('/')
	if (folder === 'bible') return relative.endsWith('.json')
	if (folder !== 'assets') return false
	if (file[0] === 'music') return false
	// `assets/style/local/` 是创作者上传的原图，绝不导出（W6）：样本与描述
	// 仍在 `assets/style/` 与 `bible/style.json` 里，导入后的工程没有原图
	// 也能继续出图。这里同时拒收，导入端拿到含 local/ 的篡改包也会拒绝。
	if (file[0] === 'style' && file[1] === 'local') return false
	return (
		relative === 'asset-registry.json' ||
		relative.endsWith('.webp') ||
		(file[0] === 'fonts' && file.length === 2 && relative.endsWith('.woff2'))
	)
}

function projectContent(parts: string[]) {
	const [folder, volumeId, workFolder, workId, chapterFolder, chapterId, leaf] =
		parts
	if (folder !== 'volumes')
		return (
			(parts.length === 1 && folder === 'series.json') || scopedContent(parts)
		)
	if (!validEntity(volumeId)) return false
	if (workFolder !== 'works')
		return (
			(parts.length === 3 && workFolder === 'volume.json') ||
			scopedContent(parts.slice(2))
		)
	if (!validWork(workId)) return false
	if (chapterFolder === 'assets' && chapterId === 'music')
		return parts.length === 7 && /^[a-f0-9]{64}\.(?:wav|mp3|ogg)$/.test(leaf)
	if (chapterFolder !== 'chapters')
		return (
			(parts.length === 5 && chapterFolder === 'work.json') ||
			scopedContent(parts.slice(4))
		)
	return (
		parts.length === 7 &&
		validEntity(chapterId) &&
		(leaf === 'chapter.json' ||
			(leaf.endsWith('.nvs') && validScene(leaf.slice(0, -4))))
	)
}

function sourceContent(parts: string[]) {
	const [folder, file, original] = parts
	const originalFile = /^original\.(?:txt|epub|md|docx|pdf)$/
	const imageFile = /\.(?:png|jpe?g|webp|gif|bmp|avif|tiff?|svg)$/i
	if (parts.length === 1)
		return folder === 'import-report.json' || originalFile.test(folder)
	if (parts.length === 2) {
		if (folder === 'chapters') return file.endsWith('.txt')
		if (folder === 'preview') return file.endsWith('.json')
		// `source/references/` 下只有向导复制进来的 EPUB 插图副本
		// （`illustration-<正整数>.png`）随「包含原文」导出；向导上传
		// （`visual-NN.*`）、工作台上传（`upload-<12hex>.*`）、旧版
		// `01.png` 等创作者上传参考图绝不进作品包。
		if (folder === 'references')
			return /^illustration-[1-9]\d*\.png$/.test(file)
		return folder === 'images' && imageFile.test(file)
	}
	return (
		parts.length === 3 &&
		folder === 'imports' &&
		(file === 'illustrations'
			? imageFile.test(original)
			: validEntity(file) && originalFile.test(original))
	)
}

function isSafePackagePath(path: string): boolean {
	const parts = path.split('/')
	return !(
		/[\\:]/.test(path) ||
		Array.from(path).some(
			(character) => character < ' ' || character === '\u007f',
		) ||
		parts.some(
			(part) => !part || part === '.' || part === '..' || /[ .]$/.test(part),
		)
	)
}

/**
 * `<project>/attachments/` 存放聊天与剧组参考附件（创作者私有素材），
 * 无论导出范围（work / volume / series）与是否勾选「包含原文」都绝不进
 * `.novelive` 包；包内任何层级都不允许出现 attachments 目录。
 * 下方的条目规则本就不会匹配这些路径——这个显式护栏是防回归保险：
 * 未来契约扩展（新目录、新文件类型）不得意外放行 attachments。
 * 作品包内所有 id 都是生成值（UUID / 十六进制），不会与字面量
 * `attachments` 冲突。
 */
export function isAttachmentsEntry(path: string): boolean {
	return path.split('/').includes('attachments')
}

/**
 * 历史旧版导出的 `.novelive` 包可能把创作者上传的参考图打进
 * `source/references/`；新契约已不再把它们视为可打包条目，导入校验在
 * 确认路径本身词法安全后静默跳过、不解出。
 */
export function isIgnoredLegacySourceReference(path: string): boolean {
	if (!isSafePackagePath(path)) return false
	const parts = path.split('/')
	return (
		parts.length >= 3 &&
		parts[0] === 'source' &&
		parts[1] === 'references' &&
		!packageEntry(path)
	)
}

export function packageEntry(path: string): PackageEntry | undefined {
	if (!isSafePackagePath(path)) return
	const parts = path.split('/')
	if (path === packageMimetype.path)
		return { kind: 'mimetype', compression: packageMimetype.compression }
	if (isAttachmentsEntry(path)) return
	const isSource = parts[0] === 'source'
	if (!(isSource ? sourceContent(parts.slice(1)) : projectContent(parts)))
		return
	return {
		kind: isSource ? 'source' : 'content',
		compression: /\.(?:webp|wav|mp3|ogg)$/.test(path) ? 'store' : 'deflate',
	}
}

export function includePackageEntry(
	path: string,
	includeSource = false,
): boolean {
	const entry = packageEntry(path)
	return !!entry && (entry.kind !== 'source' || includeSource)
}
