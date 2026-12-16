import type {
	PreflightProblemKind,
	PreflightResult,
} from '@novelive/creator/contract'
import { Settings2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { msg, scoped } from '../i18n'
import {
	ButtonLink,
	CREW_ROLE_IDS,
	CREW_ROLE_META,
	type CrewRoleId,
	ModelPreflightBanner,
} from '../kit'

const t = scoped('hooks')

/**
 * 预检表里的缺配项只按 7 个制作组职务点名（spec: 全局角色模型绑定收口为
 * 同名 7 角色）。`painterVariant` 是「画师」卡下的差分快速子项，名归画师；
 * chat-* 连接与 `image` 图片模型不是职务——返回 undefined，由调用方跳过
 * （设置页的模型页签用槽位名单独展示它们）。
 */
function crewRoleName(role: string): string | undefined {
	if (role === 'painterVariant') return CREW_ROLE_META.painter.label
	if ((CREW_ROLE_IDS as readonly string[]).includes(role))
		return CREW_ROLE_META[role as CrewRoleId].label
	return undefined
}

/** 制作组职务（7 角色 + 画师差分子项）中是否存在带问题的行；chat/image 不计入。 */
export function crewPreflightBlocked(result: PreflightResult): boolean {
	return result.roles.some(
		(row) => row.problems.length > 0 && crewRoleName(row.role) !== undefined,
	)
}

const problemCopy: Record<PreflightProblemKind, string> = {
	missing_model: msg('未分配模型'),
	missing_key: msg('未填写 API Key'),
	missing_url: msg('接口地址无效'),
	missing_context: msg('上下文长度未知'),
	vision_required: msg('需要支持识图的模型'),
}

/**
 * 有问题的制作组职务按**问题种类**分组 → 「未分配模型：制片、编剧…（9）」。
 * 同类问题一次说完；名单只含 7 个职务名（差分快速并入「画师」）。
 */
export function formatPreflightSummary(result: PreflightResult): string {
	const byProblem = new Map<PreflightProblemKind, Set<string>>()
	for (const role of result.roles) {
		if (!role.problems.length) continue
		const name = crewRoleName(role.role)
		if (!name) continue
		for (const { problem } of role.problems) {
			const entry = byProblem.get(problem) ?? new Set<string>()
			entry.add(name)
			byProblem.set(problem, entry)
		}
	}
	const parts: string[] = []
	for (const [problem, names] of byProblem) {
		const roleList = [...names].join(t('、'))
		parts.push(
			t('{{problem}}：{{roles}}（{{count}}）', {
				problem: t(problemCopy[problem]),
				roles: roleList,
				count: names.size,
			}),
		)
	}
	return parts.join(t('；'))
}

/** 读取后端预检表并在创作端重连、配置变更（config.changed）后刷新；`refresh` 供设置页在修改配置后主动重取。 */
export function usePreflight(): {
	preflight: PreflightResult | undefined
	refresh(): void
} {
	const [result, setResult] = useState<PreflightResult>()
	// active 由 effect 的清理翻转；refresh 复用同一个 load，卸载后不再写入。
	const activeRef = useRef(false)
	const loadRef = useRef<(() => void) | undefined>(undefined)

	useEffect(() => {
		activeRef.current = true
		function load() {
			window.novelive.call('config.preflight', {}).promise.then(
				(value) => {
					if (activeRef.current) setResult(value)
				},
				() => {
					// 配置损坏等情况下预检不可用；损坏配置横幅覆盖这个场景。
					if (activeRef.current) setResult(undefined)
				},
			)
		}
		loadRef.current = load
		load()
		const off = window.novelive.on('creator.ready', load)
		// config.changed 覆盖「设置已修、横幅还停在旧结论」：导入向导与
		// 制作页在用户去模型设置修完配置后可能仍然挂着（hash 路由返回同一
		// 实例、多窗口），不订阅就永远显示修复前的角色清单。
		const offEvent = window.novelive.on('event', (envelope) => {
			if (envelope.event.type === 'config.changed') load()
		})
		return () => {
			activeRef.current = false
			off()
			offEvent()
		}
	}, [])

	return {
		preflight: result,
		refresh: () => loadRef.current?.(),
	}
}

/**
 * 模型配置预检横幅：列出无法运行的角色并深链到「模型角色」页签（CFG-1）。
 * 一切正常、读取中、读取失败（此时创作端横幅已在别处说明）时不渲染，
 * 绝不出现只有错误没有下一步的表面。
 */
export function ModelPreflightNotice({
	testId,
	ctaTestId,
}: {
	testId?: string
	ctaTestId?: string
}) {
	const { preflight: result } = usePreflight()

	if (!result || !crewPreflightBlocked(result)) return null
	const summary = formatPreflightSummary(result)
	if (!summary) return null
	const broken = result.roles.flatMap((role) => {
		const name = crewRoleName(role.role)
		return role.problems.length > 0 && name
			? [{ name, problems: role.problems }]
			: []
	})
	// 单行摘要：1 个职务指名带原因，多个职务只报数；分组明细收进折叠区。
	// 同名职务（painter + painterVariant 都归「画师」）只算一次。
	const brokenNames = [...new Set(broken.map((entry) => entry.name))]
	const headline =
		brokenNames.length === 1
			? t('「{{role}}」角色尚未完成模型配置：{{reason}}', {
					role: brokenNames[0],
					reason: [
						...new Set(
							broken.flatMap((entry) => entry.problems).map((p) => p.problem),
						),
					]
						.map((problem) => t(problemCopy[problem]))
						.join(t('、')),
				})
			: t('{{count}} 个模型角色尚未完成配置', { count: brokenNames.length })
	return (
		<ModelPreflightBanner
			summary={headline}
			details={summary}
			detailsLabel={t('查看明细')}
			testId={testId}
			action={
				<ButtonLink
					size="sm"
					variant="secondary"
					to="/settings/models?tab=roles"
					icon={Settings2}
					data-testid={ctaTestId}
				>
					{t('前往模型设置')}
				</ButtonLink>
			}
		/>
	)
}
