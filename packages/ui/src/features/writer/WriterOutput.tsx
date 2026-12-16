import type { CommandOutput } from '@novelive/creator/contract'
import { Eye, Feather } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { humanizeError } from '../../format/errors'
import {
	Banner,
	Button,
	Field,
	Modal,
	RoleAvatar,
	Select,
	Textarea,
} from '../../kit'
import {
	call,
	describeIssue,
	type Preset,
	prose,
	sources,
	type Trial,
} from './api'
import s from './Writer.module.css'

type Message = CommandOutput<'writer.presets.preview'>['messages'][number] & {
	order: number
}
type Mode = 'preview' | 'trial'

export function WriterOutput({
	preset,
	workId,
	disabled,
}: {
	preset: Preset
	workId?: string
	disabled: boolean
}) {
	const { t } = useTranslation('writer')
	const [mode, open] = useState<Mode>()
	const [sample, write] = useState('')
	const [chapters, list] = useState<CommandOutput<'crew.chapters'>['rows']>()
	const [chapterId, select] = useState('')
	const [preview, show] = useState<Message[]>()
	const [result, compare] = useState<Trial>()
	const [error, fail] = useState('')
	const [busy, mark] = useState(false)
	const roles = { system: t('系统'), user: t('用户'), assistant: t('助手') }
	const labels = sources()
	const sampleText = !chapterId && sample.trim() ? sample.trim() : undefined
	const empty = (['notes', 'bible', 'context', 'source'] as const)
		.filter((source) => {
			if (source === 'source' && (chapterId || sampleText)) return false
			if (source === 'bible' && workId) return false
			if (
				source === 'context' &&
				chapterId &&
				chapterId !== chapters?.[0]?.chapterId
			)
				return false
			return preset.blocks.some((b) => b.enabled && b.source === source)
		})
		.map((source) => labels[source])
	function clear() {
		show(undefined)
		compare(undefined)
		fail('')
	}
	async function run(action: Mode, opening = false) {
		clear()
		open(action)
		mark(true)
		try {
			let selected = chapterId
			if (workId && !chapters) {
				const page = await call('crew.chapters', { workId })
				while (page.nextCursor) {
					const next = await call('crew.chapters', {
						workId,
						cursor: page.nextCursor,
					})
					page.rows.push(...next.rows)
					page.nextCursor = next.nextCursor
				}
				list(page.rows)
				selected = page.rows[0]?.chapterId ?? ''
				select(selected)
			}
			const input = selected
				? { preset, workId, chapterId: selected }
				: { preset, workId, sampleText }
			if (!selected && workId && !sampleText) return
			if (action === 'preview') {
				const { messages } = await call('writer.presets.preview', input)
				show(messages.map((message, i) => ({ ...message, order: i + 1 })))
			} else if (!opening) {
				compare(await call('writer.presets.test', input))
			}
		} catch (error) {
			fail(humanizeError(error).message)
		} finally {
			mark(false)
		}
	}
	const regex = preset.writerSettings.replacements.some(
		(rule) => rule.enabled !== false,
	)
	return (
		<div className={s.inline}>
			<Button
				icon={Eye}
				disabled={disabled}
				onClick={() => void run('preview', true)}
			>
				{t('预览编排')}
			</Button>
			<Button
				icon={Feather}
				disabled={disabled}
				onClick={() => void run('trial', true)}
			>
				{t('试写')}
			</Button>
			<Modal
				open={!!mode}
				size="wide"
				title={mode === 'preview' ? t('预览编排') : t('试写')}
				closeDisabled={busy}
				onClose={() => open(undefined)}
			>
				<div className={s.stack}>
					{chapters && (
						<Select
							aria-label={t('原文章节')}
							value={chapterId}
							disabled={busy}
							options={[
								{ value: '', label: t('输入原文') },
								...chapters.map((c) => ({
									value: c.chapterId,
									label: c.title,
								})),
							]}
							onChange={(id) => {
								select(id)
								clear()
							}}
						/>
					)}
					{!chapterId && (
						<Field label={t('试写原文')}>
							<Textarea
								placeholder={t('输入准备改写的原文片段')}
								value={sample}
								disabled={busy}
								onChange={(text) => {
									write(text)
									clear()
								}}
							/>
						</Field>
					)}
					<div className={s.inline}>
						<Button
							loading={busy}
							disabled={
								(mode === 'trial' || !!workId) && !chapterId && !sampleText
							}
							onClick={() => mode && void run(mode)}
						>
							{mode === 'preview' ? t('更新预览') : t('开始试写')}
						</Button>
						{preview && empty.length > 0 && (
							<span className={s.muted}>
								{t('空资料：{{names}}', { names: empty.join(' · ') })}
							</span>
						)}
					</div>
					{error && <Banner kind="error">{error}</Banner>}
					{preview && (
						<div className={s.stack} data-testid="writer-preview">
							{preview.length === 0 && <Banner>{t('没有可插入的内容')}</Banner>}
							{preview.map(({ role, content, order }) => (
								<div key={order} className={s.resultBox}>
									<strong className={s.title}>
										{order} · {roles[role]}
									</strong>
									<div className={s.result}>{content}</div>
								</div>
							))}
						</div>
					)}
					{result && (
						<div className={s.group} data-testid="trial">
							<div className={s.inline}>
								<RoleAvatar role={'writer' as const} size="sm" decorative />
								<strong className={s.title}>{t('编剧')}</strong>
							</div>
							{regex && (
								<div className={s.resultBox}>
									<span className={s.muted}>{t('替换前')}</span>
									<div className={s.result}>{prose(result.beforeText)}</div>
								</div>
							)}
							<div className={s.resultBox}>
								<span className={s.muted}>
									{regex ? t('替换后') : t('试写结果')}
								</span>
								<div className={s.result}>{prose(result.afterText)}</div>
							</div>
							{!result.validation.ok &&
								result.validation.issues.map((message, i) => (
									<Banner key={message} kind="warning">
										{t('校验问题 {{n}}', { n: i + 1 })} ·{' '}
										{describeIssue(message)}
									</Banner>
								))}
						</div>
					)}
				</div>
			</Modal>
		</div>
	)
}
