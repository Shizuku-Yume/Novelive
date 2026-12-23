import OpenAI from 'openai'
import type { MaskedConfig } from '../../config'
import type { CommandError } from '../../contract'
import { NO_CHANNEL } from '../no-channel'

export type ImageConfig = Omit<
	MaskedConfig['models']['image'],
	'apiKeyMasked'
> & { apiKey: string }
export type ImageCapability = 'generate' | 'transparent' | 'edit'
const labels = { generate: '文生图', transparent: '透明底', edit: '图片编辑' }

export function unsupported(
	capability: ImageCapability,
	detail = '',
): CommandError {
	return {
		code: 'unsupported',
		message: `${labels[capability]}能力不支持${detail}；请换图片模型或调低原生长边上限。`,
	}
}

export type ImageResult =
	| { ok: true; path: string; thumbnail: string }
	| { ok: false; error: CommandError }

export function imageHttpStatus(error: unknown) {
	return error instanceof OpenAI.APIError ? error.status : undefined
}

export function safeImageRequestNumber(value: string | null | undefined) {
	return value &&
		/^(?:req[_-][\w-]{1,75}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(
			value,
		)
		? value
		: undefined
}

// 限流与 503 都是服务当场回绝，没有受理，也不会计费。
export const refusedImageStatus = (status?: number) =>
	status === 429 || status === 503

export function temporaryImageFailure(error: unknown) {
	if (error instanceof OpenAI.APIConnectionTimeoutError) return true
	if (error instanceof OpenAI.APIConnectionError) {
		const cause = error.cause instanceof Error ? error.cause : undefined
		const code = cause && 'code' in cause ? cause.code : undefined
		const nested = cause?.cause
		const networkCode =
			code ??
			(nested instanceof Error && 'code' in nested ? nested.code : undefined)
		return (
			networkCode === undefined ||
			/^(?:ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ENETDOWN|UND_ERR_(?:SOCKET|CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT))$/.test(
				String(networkCode),
			)
		)
	}
	const status = imageHttpStatus(error)
	return (
		status !== undefined &&
		([408, 500, 502, 503, 504, 529].includes(status) ||
			(status >= 520 && status <= 524))
	)
}

export function imageError(
	error: unknown,
	capability: ImageCapability,
	signal?: AbortSignal,
): CommandError {
	if (signal?.aborted || error instanceof OpenAI.APIUserAbortError)
		return { code: 'cancelled', message: '图片测试已取消。' }
	if (error instanceof OpenAI.APIError) {
		const code = error.code ?? ''
		const detail = `${code} ${error.message}`
		if (
			/content[_ -]?(?:policy|filter)|moderation|SensitiveContentDetected|RiskDetection|safety|sensitive|审核|敏感/i.test(
				detail,
			)
		)
			return {
				code: 'moderation',
				message: `${labels[capability]}被内容审核拒绝。`,
			}
		if (
			error.status === 401 ||
			error.status === 403 ||
			code === 'invalid_api_key'
		)
			return {
				code: 'auth',
				message:
					error.status !== 403
						? '生图密钥无效，请检查图片模型设置。'
						: '图片服务拒绝访问，请检查模型调用权限。',
			}
		if (
			error.status === 402 ||
			/insufficient[_ -]?(?:balance|quota|funds|credits?)|exceeded your current quota|billing[_ -]?hard[_ -]?limit|余额不足|额度不足/i.test(
				detail,
			)
		)
			return {
				code: 'insufficient_balance',
				message: '图片服务拒绝请求：余额或额度不足，请检查供应方账户。',
			}
		if (code === 'invalid_image' || code === 'invalid_image_format')
			return {
				code: 'validation',
				message: '图片服务未接受这张图，请检查图像内容和格式。',
			}
		if (code === 'model_not_found')
			return {
				code: 'not_found',
				message: '图片模型不存在，请检查地址和模型名。',
			}
		if (
			code === 'InvalidParameter.UnsupportedParameter' ||
			(capability === 'edit' && [404, 405].includes(error.status ?? 0))
		)
			return unsupported(capability)
		if (
			error.status === 400 &&
			/size|background|quality|output_format/i.test(`${detail} ${error.param}`)
		)
			return unsupported(capability, '（尺寸或图片参数）')
		if (error.status === 404)
			return {
				code: 'not_found',
				message: '图片接口或模型不存在，请检查地址和模型名。',
			}
		if (error.status === 429 || /rate.?limit/i.test(detail))
			return { code: 'network', message: '图片服务限流，未受理本次绘制。' }
		if (error.status === 503 && NO_CHANNEL.test(detail))
			return {
				code: 'network',
				message:
					'供应商那边，这个图片模型没有可用的账号或渠道，多半是额度用完了或暂时停用。换一个图片模型，或等额度恢复后再继续。',
			}
		if (error.status === 503)
			return {
				code: 'network',
				message: '图片服务暂时不可用，未受理本次绘制。',
			}
		if (
			error instanceof OpenAI.APIConnectionTimeoutError ||
			error.status === 408 ||
			error.status === 504
		)
			return { code: 'network', message: '等待图片服务响应超时。' }
		if (error instanceof OpenAI.APIConnectionError)
			return {
				code: 'network',
				message: '图片连接中断，未收到成功响应。',
			}
		if (
			error.status === 409 ||
			(error.status ?? 0) >= 500 ||
			/service_unavailable|overloaded/i.test(detail)
		)
			return {
				code: 'network',
				message: '图片服务未返回成功响应。',
			}
		if (error.status === 400)
			return {
				code: 'invalid_config',
				message: '图片请求参数无效，请检查配置。',
			}
	}
	return {
		code: 'internal',
		message: `${labels[capability]}失败，图片响应无效或缓存写入失败。`,
	}
}
