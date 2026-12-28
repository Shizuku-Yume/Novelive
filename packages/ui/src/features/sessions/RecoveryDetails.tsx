import type { StructuredRuntimeErrorDto } from '@novelive/creator/contract'
import { useTranslation } from 'react-i18next'
import { display } from '../../format/display'
import { msg } from '../../i18n'
import { Details } from '../../kit'

const phases: Record<string, string> = {
	first: msg('等待首个输出'),
	thinking: msg('思考'),
	text: msg('正文'),
	tool: msg('工具参数'),
}

export function RecoveryDetails({
	details,
	networkMessage,
}: {
	details: NonNullable<StructuredRuntimeErrorDto['diagnostic']>
	networkMessage?: string
}) {
	const { t } = useTranslation('sessions')
	return (
		<Details summary={t('恢复详情')} size="compact">
			{networkMessage !== undefined && <div>{networkMessage}</div>}
			{details.provider && (
				<div>{t('供应商：{{name}}', { name: display(details.provider) })}</div>
			)}
			{details.model && (
				<div>{t('模型：{{name}}', { name: display(details.model) })}</div>
			)}
			{details.phase && (
				<div>
					{t('中断阶段：{{phase}}', {
						phase: Object.hasOwn(phases, details.phase)
							? t(phases[details.phase])
							: t('模型请求'),
					})}
				</div>
			)}
			{details.attempts !== undefined && (
				<div>{t('请求次数：{{count}}', { count: details.attempts })}</div>
			)}
			{details.elapsedMs !== undefined && (
				<div>
					{t('用时：{{seconds}} 秒', {
						seconds: new Intl.NumberFormat().format(details.elapsedMs / 1000),
					})}
				</div>
			)}
			{details.requestId && (
				<div>
					{t('安全请求编号：{{id}}', { id: display(details.requestId) })}
				</div>
			)}
			{details.draft && (
				<>
					<strong>{t('已保留的未完成草稿')}</strong>
					<div>{display(details.draft)}</div>
				</>
			)}
		</Details>
	)
}
