/** 供应商的原话，整理成一行给创作者看：去掉网址、密钥和 JSON 外壳。 */
export function providerWords(messages: readonly string[]): string | undefined {
	const raw = messages.find((text) => /\p{L}/u.test(text))
	if (!raw) return undefined
	const text = (/"message"\s*:\s*"((?:[^"\\]|\\.)+)"/.exec(raw)?.[1] ?? raw)
		.split(/\n\s*at\s/)[0]
		.replace(/\w+:\/\/\S+/g, '')
		.replace(
			/\b(?:bearer\s+\S+|(?:sk|key|token)[-_]\S+)|\b(?:api[-_ ]?key|authorization|secret|password|token)\s*[:=]\s*\S+/gi,
			'',
		)
		.replace(/[{}[\]"\\/_\s]+/g, ' ')
		.replace(/(?<=\w)\.(?=\w)/g, ' ')
		.trim()
	return text.length > 160 ? `${text.slice(0, 160)}…` : text || undefined
}

// 已从响应里取出的 message 不是 SDK 外壳。只保留首行诊断，遇到请求、
// 堆栈、网址或凭据就截断；保留模型版本号和参数名中的点与下划线。
const privateTail =
	/[\r\n{}[\]<>\\\p{Cf}]|\b(?:[\w-]+[-_])?(?:bearer|authorization|api[-_ ]?key|password|secret|token|cookie|sk[-_]|key[-_]|key["']?\s*[:：=])|(?:\b(?:prompt|input|messages?|system|user|request body)|密钥|令牌|提示词|原文)["']?\s*[:：=]|(?:\w+:)?\/\/|\b(?:https?|file|data|javascript):|\b[\w-]+\.[a-z]{2,}\b|(?:^|\s)(?:\.{0,2}|~)\//iu

export function providerMessage(message: string) {
	const text = message.split(privateTail, 1)[0].trim()
	if (!/\p{L}/u.test(text)) return undefined
	return text.length > 160 ? `${text.slice(0, 160)}…` : text
}
