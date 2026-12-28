import { providerMessage } from './provider-words'

// 诊断从模型层进入会话前只保留安全的标识符和第一句原话。不要把整份响应当作消息。
export function providerDiagnostics(
	input: {
		providerCode?: unknown
		providerType?: unknown
		providerMessage?: unknown
	},
	config?: { apiKey: string; baseUrl: string },
) {
	const result: {
		providerCode?: string
		providerType?: string
		providerMessage?: string
	} = {}
	const secrets = config ? [config.apiKey, config.baseUrl].filter(Boolean) : []
	for (const field of ['providerCode', 'providerType'] as const) {
		const raw = input[field]
		const value =
			typeof raw === 'number' && Number.isSafeInteger(raw) ? String(raw) : raw
		if (
			typeof value === 'string' &&
			value.length <= 80 &&
			(/^[a-zA-Z0-9][\w-]*$/.test(value) ||
				value === 'InvalidParameter.UnsupportedParameter') &&
			!/(?:^|[-_])(?:sk|key|token|secret|bearer|basic|password|authorization)[-_]/i.test(
				value,
			) &&
			!secrets.some((secret) => value.includes(secret))
		)
			result[field] = value
	}
	if (typeof input.providerMessage === 'string') {
		const raw = secrets.reduce(
			(text, secret) => text.split(secret, 1)[0],
			input.providerMessage,
		)
		const safe = providerMessage(
			raw.split(
				/\bBasic\s+\S+|\b[\w.-]+:\d+\b|\b(?:\d{1,3}\.){3}\d{1,3}\b|\blocalhost\b|\b(?:headers?|body|request|payload|url|endpoint|base_url|signature)\s*[:=]|(?:请求体|请求头|服务地址|密码|请求正文|原始请求|请求内容)\s*[:：=]/iu,
				1,
			)[0],
		)
		if (safe) result.providerMessage = safe
	}
	return result
}
