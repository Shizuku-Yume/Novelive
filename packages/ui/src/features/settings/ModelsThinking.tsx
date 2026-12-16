import type {
	CommandOutput,
	MaskedModelProvider,
	ModelRef,
	ProviderModel,
} from '@novelive/creator/contract'
import { ChevronDown, ChevronUp } from 'lucide-react'
import { useEffect, useState } from 'react'
import { humanizeError } from '../../format/errors'
import { scoped } from '../../i18n'
import { Button, Checkbox, Collapse, CompactSelect, useToast } from '../../kit'
import { call } from './api'
import s from './Preferences.module.css'

const t = scoped('settings')
type Level = NonNullable<ProviderModel['thinkingLevels']>[number]
const usual: Level[] = ['low', 'medium', 'high']

function useLevels({ format, compat }: MaskedModelProvider, model?: string) {
	const [info, set] =
		useState<CommandOutput<'model.suggestCatalogCapabilities'>>()
	const toast = useToast()
	useEffect(() => {
		let active = true
		set(undefined)
		if (!model) return
		void call('model.suggestCatalogCapabilities', {
			model,
			format,
			compat,
		}).then(
			(result) => {
				if (active) set(result)
			},
			(error) => {
				if (active) toast(humanizeError(error).message)
			},
		)
		return () => {
			active = false
		}
	}, [model, format, compat, toast])
	return info
}

export const levelNames = () => ({
	minimal: t('最低'),
	low: t('低'),
	medium: t('中'),
	high: t('高'),
	xhigh: t('极高'),
	max: t('最高'),
	off: t('关闭'),
	auto: t('自动'),
})

export function ThinkingLevels({
	provider,
	model,
	change,
}: {
	provider: MaskedModelProvider
	model: ProviderModel
	change: (levels: Level[] | undefined) => void
}) {
	const [open, setOpen] = useState(false)
	const info = useLevels(provider, open ? model.name : undefined)
	const levels = model.thinkingLevels ?? info?.defaults ?? usual
	const names = levelNames()
	return (
		<div>
			<Button
				variant="ghost"
				size="sm"
				aria-expanded={open}
				icon={open ? ChevronUp : ChevronDown}
				onClick={() => setOpen(!open)}
			>
				{t('高级设置')}
			</Button>
			<Collapse open={open}>
				<div className={s.group}>
					<div className={s.between}>
						<span className={s.settingName}>{t('支持的思考等级')}</span>
						<Button
							variant="ghost"
							size="sm"
							disabled={model.thinkingLevels === undefined}
							onClick={() => change(undefined)}
						>
							{t('恢复自动识别')}
						</Button>
					</div>
					<div className={s.levels}>
						{info?.available.map((level) => (
							<Checkbox
								key={level}
								label={names[level]}
								checked={levels.includes(level)}
								onChange={(on) =>
									change(
										info.available.filter((item) =>
											item === level ? on : levels.includes(item),
										),
									)
								}
							/>
						))}
					</div>
					{info && !info.available.length && (
						<span className={s.muted}>{t('此模型不支持分档思考')}</span>
					)}
				</div>
			</Collapse>
		</div>
	)
}

export function ThinkingSelect({
	provider,
	label,
	model,
	value,
	change,
}: {
	provider: MaskedModelProvider
	label: string
	model: ProviderModel
	value?: ModelRef['thinkingLevel']
	change: (value: ModelRef['thinkingLevel']) => void
}) {
	const info = useLevels(provider, model.name)
	if (!info) return null
	const levels =
		model.thinkingLevels?.filter((level) => info.available.includes(level)) ??
		info.defaults
	if (!levels.length) return null
	const names = levelNames()
	const options = [
		'auto',
		...(info.canDisable ? ['off' as const] : []),
		...levels,
	] as const
	return (
		<CompactSelect
			aria-label={label + ' · ' + t('思考量')}
			value={value && options.includes(value) ? value : 'auto'}
			options={options.map((value) => ({
				value,
				label: t('思考量') + ' · ' + names[value],
			}))}
			onChange={(value) => change(value === 'auto' ? undefined : value)}
		/>
	)
}
