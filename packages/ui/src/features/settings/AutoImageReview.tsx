import type { WorkflowPlanDto } from '@novelive/creator/contract'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { humanizeError } from '../../format/errors'
import { useJob } from '../../hooks/useJob'
import {
	Button,
	ErrorNotice,
	KvRow,
	Spinner,
	Toggle,
	useToast,
} from '../../kit'
import { call } from './api'
import s from './Preferences.module.css'
import { editable, workflowEdits } from './Workflow'

export function AutoImageReview({
	workId,
	shortcut = false,
}: {
	workId: string
	shortcut?: boolean
}) {
	const { t } = useTranslation('settings')
	const { run, busy } = useJob()
	const toast = useToast()
	const [plan, setPlan] = useState<WorkflowPlanDto>()
	const [error, fail] = useState<string>()
	const writing = useRef(false)
	const serial = useRef(0)
	const revision = useRef<string>(undefined)

	useEffect(() => {
		let active = true
		setPlan(undefined)
		revision.current = undefined
		fail(undefined)
		const read = () => {
			const ticket = ++serial.current
			void call('workflow.get', { workId }).then(
				(value) => {
					if (active && ticket === serial.current) {
						revision.current = value.planRevision
						setPlan(value)
						fail(undefined)
					}
				},
				(reason) => {
					if (active && ticket === serial.current)
						fail(humanizeError(reason).message)
				},
			)
		}
		const off = window.novelive.on('event', ({ event }) => {
			if (
				!writing.current &&
				event.type === 'crew.settingsChanged' &&
				event.payload.workId === workId &&
				event.payload.changedFields.includes('workflow') &&
				event.payload.planRevision !== revision.current
			)
				read()
		})
		read()
		return () => {
			active = false
			off()
		}
	}, [workId])

	const inspect = plan?.steps.find((step) => step.stepId === 'chapter_inspect')
	if (error) return <ErrorNotice error={{ message: error }} />
	if (!plan) return <Spinner />
	if (!inspect)
		return <ErrorNotice error={{ message: t('未找到美术验收步骤') }} />

	const label = t('生图后自动审核')
	function change(current: WorkflowPlanDto, enabled: boolean) {
		void run(async () => {
			const saved = current.steps.map(editable)
			const changed = saved.map((step) =>
				step.stepId === 'chapter_inspect' ? { ...step, enabled } : step,
			)
			writing.current = true
			serial.current++
			try {
				const result = await call('workflow.update', {
					workId,
					scopeKind: 'work',
					scopeId: workId,
					planRevision: current.planRevision,
					steps: workflowEdits(current, saved, changed, 'work'),
				})
				revision.current = result.planRevision
				setPlan(result)
				if (shortcut) {
					toast(
						inspect?.sourceScope === 'volume'
							? t('已关闭作品层自动审核，当前卷覆盖保持不变')
							: t('已关闭自动审核'),
					)
				}
			} finally {
				writing.current = false
			}
		})
	}
	if (shortcut)
		return (
			<Button
				variant="secondary"
				disabled={busy || !inspect.enabled}
				onClick={() => change(plan, false)}
			>
				{inspect.enabled ? t('关闭自动审核') : t('已关闭自动审核')}
			</Button>
		)
	return (
		<KvRow className={s.formRow} label={label} labelWidth="wide">
			<div className={s.end}>
				<Toggle
					on={inspect.enabled}
					disabled={busy}
					aria-label={label}
					onChange={(enabled) => change(plan, enabled)}
				/>
			</div>
		</KvRow>
	)
}
