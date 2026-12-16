import OpenAI from 'openai'
import type { MaskedConfig } from '../../config'
import type { CommandError } from '../../contract'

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
			/moderation|SensitiveContentDetected|RiskDetection|safety|sensitive|审核|敏感/i.test(
				detail,
			)
		)
			return {
				code: 'moderation',
				message: `${labels[capability]}被内容审核拒绝。`,
			}
		if (
			/service_unavailable|overloaded|rate.?limit/i.test(detail) ||
			error.status === 429 ||
			(error.status ?? 0) >= 500
		)
			return {
				code: 'network',
				message: '图片服务暂时不可用，请检查接口地址、Key 和模型名后重试。',
			}
		if (error.status === 401 || error.status === 403)
			return {
				code: 'auth',
				message: '图片鉴权失败，请检查接口地址、Key 和模型名。',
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
		if (error instanceof OpenAI.APIConnectionError)
			return {
				code: 'network',
				message: '图片连接失败，请检查接口地址、Key 和模型名。',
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
