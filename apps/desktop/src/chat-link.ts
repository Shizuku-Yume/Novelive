// 仅接受显式的 HTTP(S) 外链；不按当前文档解析相对地址，不接受内嵌身份。
export function chatLinkHref(value: unknown) {
	if (typeof value !== 'string' || !/^https?:\/\//iu.test(value)) return
	const url = URL.parse(value)
	if (!url?.hostname || url.username || url.password) return
	return url.href
}
