import type {
	PreflightProblemKind,
	PreflightResult,
} from '@novelive/creator/contract'
import { Settings2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { msg, scoped } from '../i18n'
import { Banner } from './Extended'
import { ButtonLink, Details } from './Feedback'

const t = scoped('components')

/** 生产角色 + 图片模型 + Agent 角色的本地化名称（键即 preflight 的 role id）。 */
const roleNames: Record<string, string> = {
	organizer: msg('整理'),
	director: msg('主控'),
	writer: msg('写手'),
	'reviewer-script': msg('审稿'),
	artist: msg('美术导演'),
	'painter-portrait': msg('立绘画师'),
	'painter-scene': msg('场景画师'),
	'painter-variant': msg('差分画师'),
	'reviewer-visual': msg('视觉审核'),
	'illustration-screening': msg('EPUB 插图筛选'),
	image: msg('图片模型'),
}

const problemCopy: Record<PreflightProblemKind, string> = {
	missing_model: msg('未分配模型'),
	missing_key: msg('未填写 API Key'),
	missing_url: msg('接口地址无效'),
	missing_context: msg('上下文长度未知'),
	vision_required: msg('需要支持识图的模型'),
}

/**
 * 有问题的角色按**问题种类**分组 → 「未分配模型：整理、主控…（11）」。
 * 同类问题一次说完，不再 12× 重复角色（问题）清单。chat-* 角色并入「Agent」。
 */
export function formatPreflightSummary(result: PreflightResult): string {
	const byProblem = new Map<PreflightProblemKind, Set<string>>()
	for (const role of result.roles) {
		if (!role.problems.length) continue
		const name = role.role.startsWith('chat-')
			? t('Agent')
			: roleNames[role.role]
				? t(roleNames[role.role])
				: t('未命名角色')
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
	hideAction = false,
}: {
	/** 页面已把「前往模型设置」提为页头主操作时置 true，横幅内不再重复。 */
	hideAction?: boolean
}) {
	const { preflight: result } = usePreflight()

	if (!result || result.ok) return null
	const summary = formatPreflightSummary(result)
	if (!summary) return null
	const broken = result.roles.filter((role) => role.problems.length > 0)
	// 单行摘要：1 个角色指名带原因，多个角色只报数；分组明细收进折叠区。
	const headline =
		broken.length === 1
			? t('「{{role}}」角色尚未完成模型配置：{{reason}}', {
					role: broken[0].role.startsWith('chat-')
						? t('Agent')
						: roleNames[broken[0].role]
							? t(roleNames[broken[0].role])
							: t('未命名角色'),
					reason: [...new Set(broken[0].problems.map((p) => p.problem))]
						.map((problem) => t(problemCopy[problem]))
						.join(t('、')),
				})
			: t('{{count}} 个模型角色尚未完成配置', { count: broken.length })
	return (
		<Banner
			kind="warning"
			action={
				hideAction ? undefined : (
					<ButtonLink
						size="sm"
						variant="secondary"
						to="/settings/models?tab=roles"
						icon={Settings2}
					>
						{t('前往模型设置')}
					</ButtonLink>
				)
			}
		>
			{headline}
			<Details summary={t('查看明细')} maxHeight={160}>
				{summary}
			</Details>
		</Banner>
	)
}
