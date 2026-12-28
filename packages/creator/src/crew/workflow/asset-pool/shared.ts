import { sanitizeCardText } from '../../../agent-runtime'
import type { AssetKind, AssetRecord } from '../../../domain/project'
import type { AssetPoolTask, AssetPoolTaskKind } from './types'

const RAW_ERROR_CODE_RE =
	/\b(?:ENOENT|EACCES|EPERM|EISDIR|EEXIST|ECONN\w+|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|UND_ERR_\w+|E_[A-Z0-9_]+|W_[A-Z0-9_]+|SQLITE_\w+|TypeError|ReferenceError|SyntaxError|RangeError)\b/

const CJK_CHAR_RE = /[぀-ヿ㐀-䶿一-鿿豈-﫿]/u

export const DEFAULT_MAX_RETRIES = 2

// 每批、每个准备步骤各自持有。只合并同一轮同时发起的读取；不跨 I/O
// 留存设定，排队中的表情、返修或下一批会重新看到创作者的修改。
export function readExpressionInput<T>(
	reads: Map<string, Promise<T>> | undefined,
	task: AssetPoolTask,
	base: AssetRecord | undefined,
	read: () => Promise<T>,
	styleId?: string,
) {
	if (
		!reads ||
		toDbAssetKind(task.kind) !== 'expression' ||
		base?.kind !== 'character' ||
		base.status !== 'drawn' ||
		!base.currentContent
	)
		return read()
	const [character, outfit, face] = task.assetId.split('/')
	const owner =
		task.characterId ??
		task.metadata?.characterId ??
		(task.depicts?.characters?.length === 1
			? task.depicts.characters[0]
			: undefined)
	const look = `${character}/${outfit}`
	if (
		!face ||
		owner !== character ||
		(base.assetId !== look && base.assetId !== `${look}/neutral`) ||
		(base.metadata.characterId ?? character) !== character ||
		(base.metadata.outfitId ?? outfit) !== outfit ||
		(task.metadata?.outfitId ?? outfit) !== outfit
	)
		return read()
	const key = `${base.assetId}:${base.revision}:${base.currentContent.contentId}:${styleId ?? ''}`
	const pending = reads.get(key)
	if (pending) return pending
	const result = read()
	reads.set(key, result)
	queueMicrotask(() => reads.delete(key))
	return result
}

export function toDbAssetKind(kind: AssetPoolTaskKind): AssetKind {
	switch (kind) {
		case 'main_visual':
		case 'main-visual':
		case 'style_ref':
		case 'style':
			return 'style'
		case 'character_base':
		case 'character':
			return 'character'
		case 'character_expression':
		case 'expression':
			return 'expression'
		case 'location_base':
		case 'location':
			return 'location'
		case 'location_variant':
		case 'variant':
			return 'variant'
		case 'cg':
			return 'cg'
		case 'illustration':
			return 'illustration'
	}
}

export function toPlaceholderKind(
	kind: AssetPoolTaskKind,
): 'character' | 'location' | 'cg' {
	const dbKind = toDbAssetKind(kind)
	if (dbKind === 'character' || dbKind === 'expression') {
		return 'character'
	}
	if (dbKind === 'location' || dbKind === 'variant') {
		return 'location'
	}
	return 'cg'
}

export function defaultAssetFilePath(
	volumeId: string,
	workId: string,
	assetId: string,
): string {
	return `volumes/${volumeId}/works/${workId}/assets/${assetId}.webp`
}

export function sanitizeChineseFeedback(
	raw: unknown,
	fallback: string,
): string {
	if (typeof raw !== 'string') {
		return fallback
	}
	const trimmed = raw.trim()
	if (
		!trimmed ||
		RAW_ERROR_CODE_RE.test(trimmed) ||
		!CJK_CHAR_RE.test(trimmed)
	) {
		return fallback
	}
	const sanitized = sanitizeCardText(trimmed)
	if (!sanitized || sanitized === '操作已完成，详情已整理。') {
		return fallback
	}
	return sanitized
}
