// Event summaries can contain transport codes or old, serialized tool responses.
// Never echo those identifiers, even when opening an older project.
const privateData =
	/(?:^scene |#\d{4}\b|\b(?:ch|v)\d{4}\b|cg-ch\d+|[\da-f]{8}-[\da-f-]{27,}|\b[\da-f]{24,}\b|\{"\w+":)/u
const transportCode = /\b[a-z]+(?:_[a-z\d]+)+\b/u
const assetPath = /\b[a-z]+\/[a-z]+\/[a-z]+/u
const summaryToken =
	/(?:^\s*[[{]|\b[A-Z][A-Z\d]*_[A-Z\d_]+\b|\b(?:[a-z]+\.)+[a-z]+\b)/u

export function display(value?: string | null, alternative = '') {
	if (
		!value?.trim() ||
		privateData.test(value) ||
		transportCode.test(value) ||
		assetPath.test(value) ||
		summaryToken.test(value)
	)
		return alternative
	return value
}

// 只用于成员的自然语言回复。链接、缩写和代码里的点不代表内部事件；
// 序列化结果、内部编号与错误码仍不可出现在正文里。
export function displayReply(value?: string) {
	if (!value?.trim() || privateData.test(value)) return ''
	const prose = value.replace(/https?:\/\/[^\s<>()]+/giu, 'link')
	const startsWithLink = /^\s*\[[^\]\n]*\]\(/u.test(prose)
	const serialized =
		/^\s*(?:\{|\[\s*(?:["[{\]]|(?:true|false|null|[\d.-]+)\s*[,\]]))/u
	if (
		(!startsWithLink && serialized.test(prose)) ||
		assetPath.test(prose) ||
		/\b[A-Z]+(?:_[A-Z\d]+)+\b/u.test(prose) ||
		transportCode.test(prose)
	)
		return ''
	return value
}
