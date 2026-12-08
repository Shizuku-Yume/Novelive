import { commandError } from '@novelive/creator/contract'
import type { WorkSettings } from '@novelive/format/model'
import { CircleAlert } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useToast } from '../../components/Toast'
import { formatErrorText, humanizeError } from '../../format/errors'
import { scoped } from '../../i18n'

const t = scoped('visual')
/**
 * 「自动定稿」开关的读写：作品级路径——`work.getSettings` 读整份设置与
 * 修订号（不需章节行：视觉待定稿期间章节文件尚未提交，editor.snapshot
 * 必抛），`work.saveSettings` 整份乐观写回（修订号是
 * `[settings_rev, settings]` 的内容哈希，陈旧时 stale_revision）。

 * 工作台场景的单字段化简：开关只有一个值，不设本地草稿态——点击时
 * 乐观翻面，写回失败（冲突或其余错误）翻回读取值并 toast；写回在途时
 * 再次点击按最新目标值重新写（整份写回天然涵盖中间态，不会丢编辑）。
 * 修订冲突不重载面板：开关是单值布尔，别处的修改随下一轮读写自动跟上，
 * 不存在「未保存草稿」要保。
 */
export interface AutoFinalizeHandle {
	on: boolean
	loaded: boolean
	saving: boolean
	toggle(next: boolean): void
}

export function useAutoFinalize(workId: string): AutoFinalizeHandle {
	const toast = useToast()
	const [on, setOn] = useState(false)
	const [loaded, setLoaded] = useState(false)
	const [saving, setSaving] = useState(false)
	// 读取基线：settings 整份 + 修订号。写回必须整份提交（schema 必填），
	// 基线缺失时开关禁用。
	const base = useRef<{ revision: string; settings: WorkSettings } | undefined>(
		undefined,
	)
	// 目标值单调跟随最后一次点击；在途写回完成后若目标变了就再写一轮。
	const target = useRef<boolean | undefined>(undefined)
	const writing = useRef(false)

	useEffect(() => {
		let active = true
		const request = window.novelive.call('work.getSettings', {
			workId,
		})
		request.promise.then(
			(result) => {
				if (!active) return
				base.current = {
					revision: result.revision,
					settings: result.settings,
				}
				setOn(result.settings.autoFinalize)
				setLoaded(true)
			},
			(error: unknown) => {
				if (!active) return
				if (commandError.check(error) && error.code === 'cancelled') return
				// 读取失败：开关保持禁用（loaded=false），页面其余部分不受影响；
				// 不弹横幅——开关是辅助控件，不是页面主内容。
				console.error('novelive: unable to read work settings', error)
			},
		)
		return () => {
			active = false
			request.cancel()
		}
	}, [workId])

	const write = useCallback(async () => {
		if (writing.current) return
		const current = base.current
		if (!current || target.current === undefined) return
		writing.current = true
		setSaving(true)
		try {
			while (target.current !== undefined) {
				const next = target.current
				target.current = undefined
				try {
					const result = await window.novelive.call('work.saveSettings', {
						workId,
						revision: current.revision,
						settings: { ...current.settings, autoFinalize: next },
					}).promise
					base.current = {
						revision: result.revision,
						settings: result.settings,
					}
					current.revision = result.revision
					current.settings = result.settings
					setOn(result.settings.autoFinalize)
				} catch (error) {
					// 冲突（别处改了设置）或其余失败：翻回基线值并 toast，
					// 绝不静默吞掉；开关仍可用，下一次点击以新基线写。
					setOn(base.current?.settings.autoFinalize ?? !next)
					const detail = formatErrorText(humanizeError(error))
					toast(`${t('设置保存失败，请重试。')} ${detail}`, CircleAlert)
					return
				}
			}
		} finally {
			writing.current = false
			setSaving(false)
		}
	}, [workId, toast])

	const toggle = useCallback(
		(next: boolean) => {
			if (!base.current) return
			// 乐观翻面：写回失败时 write 内翻回基线值。
			setOn(next)
			target.current = next
			void write()
		},
		[write],
	)

	return { on, loaded, saving, toggle }
}
