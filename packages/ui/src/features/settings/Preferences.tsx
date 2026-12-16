import type { ConfigUpdate, MaskedConfig } from '@novelive/creator/contract'
import { Check, CircleAlert, type LucideIcon, RotateCcw } from 'lucide-react'
import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useRef,
	useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import { humanizeError } from '../../format/errors'
import {
	Button,
	NumberInput,
	SegmentedTabs,
	Slider,
	Toggle,
	useToast,
} from '../../kit'
import s from './Preferences.module.css'

export type PreferencesProps = {
	config: MaskedConfig
	save: (patch: ConfigUpdate) => Promise<void>
}

export type HeaderSaveSpec = {
	dirty: boolean
	disabled?: boolean
	save: () => Promise<void>
	reset: () => void
}

type HeaderSaveCtx = {
	state: { active: boolean; dirty: boolean; disabled: boolean }
	busy: boolean
	register: (spec: HeaderSaveSpec | null) => void
	triggerSave: (onSaved: () => void) => void
	triggerReset: () => void
}

const SaveContext = createContext<HeaderSaveCtx | null>(null)

export function HeaderSaveProvider({ children }: { children: ReactNode }) {
	const [state, setState] = useState({
		active: false,
		dirty: false,
		disabled: true,
	})
	const handlersRef = useRef<{
		save: () => Promise<void>
		reset: () => void
	} | null>(null)
	const { busy, run } = useOperation()

	const register = useCallback((spec: HeaderSaveSpec | null) => {
		if (!spec) {
			handlersRef.current = null
			setState((prev) =>
				prev.active ? { active: false, dirty: false, disabled: true } : prev,
			)
			return
		}
		handlersRef.current = { save: spec.save, reset: spec.reset }
		const disabled = !spec.dirty || Boolean(spec.disabled)
		setState((prev) =>
			prev.active && prev.dirty === spec.dirty && prev.disabled === disabled
				? prev
				: { active: true, dirty: spec.dirty, disabled },
		)
	}, [])

	const triggerSave = useCallback(
		(onSaved: () => void) => {
			const fn = handlersRef.current?.save
			if (fn)
				void run(async () => {
					await fn()
					onSaved()
				})
		},
		[run],
	)

	const triggerReset = useCallback(() => {
		handlersRef.current?.reset()
	}, [])

	return (
		<SaveContext.Provider
			value={{ state, busy, register, triggerSave, triggerReset }}
		>
			{children}
		</SaveContext.Provider>
	)
}

export function useHeaderSave(spec: HeaderSaveSpec | null) {
	const ctx = useContext(SaveContext)
	const specRef = useRef(spec)
	specRef.current = spec
	const register = ctx?.register
	const active = spec !== null
	const dirty = spec?.dirty ?? false
	const disabled = Boolean(spec?.disabled)
	useEffect(() => {
		if (!register) return
		if (!active) {
			register(null)
			return
		}
		register({
			dirty,
			disabled,
			save: () => specRef.current?.save() ?? Promise.resolve(),
			reset: () => specRef.current?.reset(),
		})
	}, [register, active, dirty, disabled])
	useEffect(
		() => () => {
			register?.(null)
		},
		[register],
	)
}

export function HeaderSaveActions() {
	const { t } = useTranslation('settings')
	const ctx = useContext(SaveContext)
	const [saved, setSaved] = useState(false)
	if (!ctx?.state.active) return null
	return (
		<>
			<span role="status" className={s.muted}>
				{saved && !ctx.state.dirty && !ctx.busy && t('已保存')}
			</span>
			{ctx.state.dirty && (
				<Button
					icon={RotateCcw}
					variant="ghost"
					disabled={ctx.busy}
					onClick={() => {
						setSaved(false)
						ctx.triggerReset()
					}}
				>
					{t('还原')}
				</Button>
			)}
			<Button
				variant="primary"
				loading={ctx.busy}
				disabled={ctx.state.disabled}
				icon={Check}
				onClick={() => ctx.triggerSave(() => setSaved(true))}
			>
				{t('保存')}
			</Button>
		</>
	)
}
export function Group({
	title,
	children,
}: {
	title?: ReactNode
	children: ReactNode
}) {
	return (
		<section className={s.group}>
			{title && <h3 className={s.heading}>{title}</h3>}
			<div className={s.fields}>{children}</div>
		</section>
	)
}
export function Choice<K extends string>({
	label,
	options,
	value,
	onChange,
}: {
	label: string
	options: Record<K, string>
	value: K
	onChange: (next: K) => void
}) {
	return (
		<SegmentedTabs<K>
			ariaLabel={label}
			value={value}
			items={(Object.keys(options) as K[]).map((key) => ({
				value: key,
				label: options[key],
			}))}
			onChange={onChange}
		/>
	)
}
export function Row({
	label,
	icon: Icon,
	description,
	children,
}: {
	label: ReactNode
	icon?: LucideIcon
	description?: ReactNode
	children: ReactNode
}) {
	return (
		<div className={s.settingRow}>
			{Icon && (
				<Icon
					aria-hidden="true"
					className={s.settingIcon}
					size={17}
					strokeWidth={1.8}
				/>
			)}
			<div className={s.grow}>
				<div className={s.settingName}>{label}</div>
				{description && <div className={s.description}>{description}</div>}
			</div>
			{children}
		</div>
	)
}
export function Switch({
	label,
	icon,
	on,
	onChange,
}: {
	label: string
	icon?: LucideIcon
	on: boolean
	onChange: (v: boolean) => void
}) {
	return (
		<Row label={label} icon={icon}>
			<Toggle aria-label={label} on={on} onChange={onChange} />
		</Row>
	)
}
export function Count({
	label,
	value,
	min = 0,
	max,
	step,
	suffix,
	onChange,
}: {
	label: string
	value: number
	min?: number
	max?: number
	step?: number
	suffix?: string
	onChange: (n: number) => void
}) {
	return (
		<Row label={label}>
			<NumberInput
				className={s.number}
				ariaLabel={label}
				value={value}
				min={min}
				max={max}
				step={step}
				suffix={suffix}
				onChange={(v) => {
					if (v !== undefined) onChange(v)
				}}
			/>
		</Row>
	)
}
export function RangeCount({
	label,
	value,
	min,
	max,
	step = 1,
	suffix,
	onChange,
}: {
	label: string
	value: number
	min: number
	max: number
	step?: number
	suffix?: string
	onChange: (n: number) => void
}) {
	return (
		<Row label={label}>
			<div className={s.rangeCombo}>
				<Slider
					className={s.rangeSlider}
					aria-label={label}
					value={Math.min(max, Math.max(min, value))}
					min={min}
					max={max}
					step={step}
					showReadout={false}
					onChange={onChange}
				/>
				<NumberInput
					className={s.number}
					ariaLabel={label}
					value={value}
					min={min}
					max={max}
					step={step}
					suffix={suffix}
					onChange={(v) => {
						if (v !== undefined) onChange(v)
					}}
				/>
			</div>
		</Row>
	)
}
export function useOperation() {
	const [busy, set] = useState(false)
	const toast = useToast()
	async function run(job: () => Promise<void>) {
		set(true)
		try {
			await job()
		} catch (error) {
			console.error('Settings', error)
			toast(humanizeError(error).message, CircleAlert)
		} finally {
			set(false)
		}
	}
	return { busy, run }
}
export function Save({
	save,
	reset,
	dirty,
	valid,
}: {
	save: () => Promise<void>
	reset: () => void
	dirty: boolean
	valid: boolean
}) {
	const { t } = useTranslation('settings')
	const { busy, run } = useOperation()
	const [saved, setSaved] = useState(false)
	return (
		<div className={s.end}>
			<span role="status" className={s.muted}>
				{saved && !dirty && !busy && t('已保存')}
			</span>
			<Button variant="ghost" disabled={busy || !dirty} onClick={reset}>
				{t('还原')}
			</Button>
			<Button
				variant="primary"
				loading={busy}
				disabled={!valid || !dirty}
				icon={Check}
				onClick={() =>
					void run(async () => {
						await save()
						setSaved(true)
					})
				}
			>
				{t('保存')}
			</Button>
		</div>
	)
}
