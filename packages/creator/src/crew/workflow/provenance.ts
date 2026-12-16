import type { SessionOrigin } from '../../domain/project'

export type ProvenanceOrigin = SessionOrigin

/**
 * 会话来源徽标：确认卡与时间线标识「这一步是谁发起的」。
 * 一律使用创作者可读短语，不出现门禁/步骤表等内部流程术语。
 */
export const PROVENANCE_BADGES: Readonly<Record<SessionOrigin, string>> = {
	pipeline: '流程推进',
	producer: '制片介入',
	user: '创作者',
}

export const FORBIDDEN_FAKE_PRODUCER_PATTERNS: readonly RegExp[] = [
	/由制片派发|制片派发|制片分派|dispatched\s+by\s+producer/i,
]

export function isAutomatedPipelineOrigin(origin: SessionOrigin): boolean {
	return origin === 'pipeline'
}

export function assertHonestProvenance(
	origin: SessionOrigin,
	text: string,
): void {
	if (origin !== 'pipeline') {
		return
	}
	for (const pattern of FORBIDDEN_FAKE_PRODUCER_PATTERNS) {
		if (pattern.test(text)) {
			throw new Error(
				`来源为 pipeline（自动推进）时，禁止使用虚假的制片派发表述：${text}`,
			)
		}
	}
}
