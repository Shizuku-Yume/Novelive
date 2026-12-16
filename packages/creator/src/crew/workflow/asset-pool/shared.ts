import { sanitizeCardText } from '../../../agent-runtime'
import type { AssetKind } from '../../../domain/project'
import type { AssetPoolTaskKind } from './types'

const RAW_ERROR_CODE_RE =
	/\b(?:ENOENT|EACCES|EPERM|EISDIR|EEXIST|ECONN\w+|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|UND_ERR_\w+|E_[A-Z0-9_]+|W_[A-Z0-9_]+|SQLITE_\w+|TypeError|ReferenceError|SyntaxError|RangeError)\b/

const CJK_CHAR_RE = /[぀-ヿ㐀-䶿一-鿿豈-﫿]/u

export const DEFAULT_MAX_RETRIES = 2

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
