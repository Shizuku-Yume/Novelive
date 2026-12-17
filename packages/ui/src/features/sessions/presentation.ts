import { formatChapterLabel } from '../../format/chapter'

export function compactChapterLabel(value: string) {
	return value.replace(/第\s*(\d+)\s*章「([^」]+)」/u, (_, index, title) =>
		formatChapterLabel({ index: Number(index), title }),
	)
}

const LEGACY_ROLE_PREFIX_RE =
	/^(?:总编剧|总控制片|制片人|审稿员|资料员|美术监修|制片|编剧|审稿|导演|画师)\s*[·•:：\-—]\s*(.+)$/u

// Strip redundant leading role prefix (e.g. "编剧 · …", "总编剧 · …") and duplicate chapter numbers ("第 2 章「第二章 …」").
export function stripRolePrefix(value: string, roleLabel: string) {
	let text = value.trim()
	if (!text) return ''
	if (roleLabel && text.startsWith(roleLabel)) {
		const after = text.slice(roleLabel.length)
		const match = after.match(/^\s*[·•:：\-—]\s*(.+)$/u)
		if (match?.[1]) text = match[1].trim()
	} else {
		const legacy = text.match(LEGACY_ROLE_PREFIX_RE)
		if (legacy?.[1]) text = legacy[1].trim()
	}
	text = text.replace(/总(?=编剧)/gu, '').replace(/总控(?=制片)/gu, '')
	return compactChapterLabel(text)
}
