import type {
	CommandOutput,
	ConfigError,
	ConfigUpdate,
} from '@novelive/creator/contract'
import {
	BookOpen,
	BookOpenText,
	CircleAlert,
	Clapperboard,
	Info,
	LibraryBig,
	type LucideIcon,
	Menu,
	NotebookPen,
	Palette,
	Play,
	PlayCircle,
	Plus,
	Sparkles,
	Upload,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { Button } from '../../components/Button'
import { RadioGroup, Stepper, Tooltip } from '../../components/Extended'
import { Details, LoadingState } from '../../components/Feedback'
import { ScrollArea } from '../../components/ScrollArea'
import { useToast } from '../../components/Toast'
import { formatConfigErrorReason } from '../../format/errors'
import { formatPath, useHomeDir } from '../../format/path'
import {
	type Locale,
	localeNames,
	locales,
	msg,
	scoped,
	setLocale,
} from '../../i18n'
import { productionRoutes } from '../../routes/production'
import { useAppearance } from '../../shell/appearance'
import markLight from '../../shell/brand/novelive-mark.svg'
import markDark from '../../shell/brand/novelive-mark-dark.svg'
import { WelcomeModels } from './WelcomeModels'
import styles from './WelcomePage.module.css'

const t = scoped('welcome')

type Path = 'create' | 'play'

const flows: Record<
	Path,
	{
		title: string
		steps: [LucideIcon, string, string][]
		sidebar: string
		items: [LucideIcon, string][]
	}
> = {
	create: {
		title: msg('创作分四步'),
		steps: [
			[
				Plus,
				msg('新建工程'),
				msg(
					'在书库点“新建工程”，导入 TXT、EPUB、Markdown、DOCX 或 PDF 原文，核对作品信息和章节划分后开始制作。',
				),
			],
			[
				Palette,
				msg('确认角色设定'),
				msg('制作先停在角色设定，选好主视觉和主要角色的造型。'),
			],
			[
				Play,
				msg('过目第一章'),
				msg('第一章做好后先试玩，满意了点“继续制作”，其余章节在后台连续制作。'),
			],
			[
				NotebookPen,
				msg('边玩边改'),
				msg(
					'已发布的章节随时能玩；哪里不满意，在编辑器里直接改，或者让 Novelive Agent 重做。',
				),
			],
		],
		sidebar: msg('建好第一部工程后，侧边栏会多出这部作品的入口：'),
		items: [
			[BookOpen, msg('概览')],
			[PlayCircle, msg('游玩')],
			[Clapperboard, msg('制作')],
			[NotebookPen, msg('编辑')],
			[BookOpenText, msg('设定集')],
			[Sparkles, 'Novelive Agent'],
		],
	},
	play: {
		title: msg('游玩分三步'),
		steps: [
			[
				Upload,
				msg('导入作品包'),
				msg(
					'在书库点“导入作品包”，选择别人分享的 .novelive 文件，不需要配置模型。',
				),
			],
			[
				PlayCircle,
				msg('直接开玩'),
				msg('点作品卡进入播放器，下次从上次读到的地方继续。'),
			],
			[
				Menu,
				msg('菜单与存档'),
				msg(
					'按 Esc 或点右键打开菜单，可以存读档、查看记录、跳转章节和调整设置。',
				),
			],
		],
		sidebar: msg('导入后，侧边栏会多出这部作品的入口：'),
		items: [
			[BookOpen, msg('概览')],
			[PlayCircle, msg('游玩')],
		],
	},
}

function Steps({
	current,
	path,
	onSelect,
}: {
	current: number
	path: Path
	onSelect?: (step: number) => void
}) {
	const steps = [t('界面语言'), t('创作还是游玩'), t('使用流程')]
	return (
		<Stepper
			className={styles.steps}
			steps={path === 'play' ? steps : [...steps, t('模型配置')]}
			current={current}
			onStepClick={onSelect}
		/>
	)
}

// WLC-1：创作路径走完时没有任何可用文本模型，制作会在开始时失败——
// 「完成，新建工程」不能装作一切就绪。有可用模型 = 任一文本角色已分配
// 供应商模型（assignments），或旧版 models 槽位填了模型与密钥。
// 只数文本槽位（fast/main/writing/visual）：image 是出图模型，
// 旧版迁移会自动填上它——只配过出图的人拿着它通过检查，
// 制作却在第一个文本任务上失败，正是 WLC-1 要消除的死胡同。
export function hasWorkingTextModel(
	value: CommandOutput<'config.get'> | undefined,
) {
	if (!value || !('models' in value)) return false
	const assigned = (['fast', 'main', 'writing', 'visual'] as const).some(
		(slot) => {
			const ref = value.assignments?.[slot]
			return Boolean(ref?.providerId && ref?.modelId)
		},
	)
	if (assigned) return true
	return (['main', 'fast', 'writing', 'visual'] as const).some((slot) => {
		const entry = value.models?.[slot]
		return Boolean(entry?.model && entry?.apiKeyMasked)
	})
}

export function WelcomePage() {
	useTranslation('welcome')
	const navigate = useNavigate()
	const toast = useToast()
	const [step, setStep] = useState(0)
	const [path, setPath] = useState<Path>('create')
	const retryConfig = useRef<(() => void) | undefined>(undefined)
	const [config, setConfig] = useState<CommandOutput<'config.get'>>()
	// WLC-2：配置读取失败不是永远转圈——无论 config.get 拒绝（IPC/宿主层）
	// 还是按契约返回 configError 变体（配置文件损坏），都进入带病因、
	// 配置文件位置和重试入口的失败态，而不是停在「正在读取设置…」。
	const [configFailure, setConfigFailure] = useState<
		| { kind: 'request' }
		| { kind: 'configError'; error: ConfigError['configError'] }
		| undefined
	>()
	const { language } = useAppearance(config)
	const flow = flows[path]
	const home = useHomeDir()

	useEffect(() => {
		let active = true
		const load = () => {
			setConfigFailure(undefined)
			void window.novelive.call('config.get', {}).promise.then(
				(saved) => {
					if (!active) return
					if ('configError' in saved)
						setConfigFailure({ kind: 'configError', error: saved.configError })
					else setConfig(saved)
				},
				(error) => {
					if (!active) return
					setConfigFailure({ kind: 'request' })
					console.error('novelive: unable to load config in welcome', error)
				},
			)
		}
		retryConfig.current = load
		const off = window.novelive.on('creator.ready', load)
		void window.novelive.host.appState().then(
			(state) => {
				if (state.creator === 'ready') load()
			},
			(error) => {
				if (active) setConfigFailure({ kind: 'request' })
				console.error('novelive: unable to read host state', error)
			},
		)
		return () => {
			active = false
			retryConfig.current = undefined
			off()
		}
	}, [])
	const update = useCallback(async (patch: ConfigUpdate) => {
		const saved = await window.novelive.call('config.update', patch).promise
		setConfig(saved)
		return saved
	}, [])
	// 走完或跳过都算看过引导，之后启动直接进书库
	const leave = (to: string) => {
		// 持久化失败不阻断本次导航，但必须让创作者看到：
		// 下次启动可能会重播引导。
		void window.novelive.host.onboarding?.done().catch((error) => {
			toast(t('无法记录引导已完成，下次启动可能会再次显示引导。'), CircleAlert)
			console.error('novelive: unable to persist onboarding marker', error)
		})
		navigate(to)
	}
	const enterLibrary = () => {
		toast(t('已进入书库'), LibraryBig)
		leave('/?tab=imported')
	}
	// WLC-1：创作路径走完时没有任何可用文本模型，制作会在开始时失败——
	// 「完成，新建工程」不能装作一切就绪。有可用模型 = 任一文本角色已分配
	// 供应商模型（assignments），或旧版 models 槽位填了模型与密钥。
	// 读取最新 config（保存与 onDone 同一拍发生，闭包里的 state 可能还没刷新）。
	const configRef = useRef(config)
	configRef.current = config
	const hasModel = hasWorkingTextModel(config)
	const [modelWarned, setModelWarned] = useState(false)
	const finishCreate = () => {
		if (!hasWorkingTextModel(configRef.current) && !modelWarned) {
			setModelWarned(true)
			return
		}
		leave(productionRoutes.import)
	}

	return (
		<ScrollArea className={styles.scroll}>
			<main className={styles.page}>
				<div className={styles.brand}>
					<img
						className="brand-mark-light"
						src={markLight}
						alt=""
						width={28}
						height={28}
					/>
					<img
						className="brand-mark-dark"
						src={markDark}
						alt=""
						width={28}
						height={28}
					/>
					<span>NOVELIVE</span>
				</div>
				{step === 0 && (
					<section className={`glass-panel ${styles.card}`} key={0}>
						<Steps current={0} path={path} onSelect={setStep} />
						<h1 className="headline">{t('欢迎使用 Novelive')}</h1>
						<fieldset className={styles.languages}>
							<legend className="label-caps label-caps-zh">
								{t('界面语言')}
							</legend>
							<RadioGroup
								name="language"
								value={(language ?? document.documentElement.lang) as Locale}
								options={locales.map((locale) => ({
									value: locale,
									label: localeNames[locale],
								}))}
								onChange={(locale) => {
									setLocale(locale)
									if (config && 'language' in config)
										void update({ language: locale }).catch((error) => {
											toast(t('无法保存界面语言设置。'), CircleAlert)
											console.error(
												'novelive: unable to persist language setting',
												error,
											)
										})
								}}
							/>
						</fieldset>
						<div className={styles.footer}>
							<Button variant="ghost" onClick={() => leave('/')}>
								{t('跳过引导')}
							</Button>
							<Button variant="primary" onClick={() => setStep(1)}>
								{t('继续')}
							</Button>
						</div>
					</section>
				)}
				{step === 1 && (
					<section className={`glass-panel ${styles.card}`} key={1}>
						<Steps current={1} path={path} onSelect={setStep} />
						<h1 className="headline">{t('创作还是游玩')}</h1>
						<div className={styles.paths}>
							{(
								[
									[
										'create',
										BookOpen,
										t('创作'),
										t('导入原文，改编成视觉小说'),
									],
									[
										'play',
										PlayCircle,
										t('游玩'),
										t('导入 .novelive 作品包直接玩'),
									],
								] as const
							).map(([key, Icon, title, desc]) => (
								<button
									key={key}
									type="button"
									aria-pressed={path === key}
									className={styles.path}
									onClick={() => setPath(key)}
								>
									<span className={`glass-panel ${styles.pathIcon}`}>
										<Icon size={19} strokeWidth={1.8} aria-hidden="true" />
									</span>
									<strong>{title}</strong>
									<span>{desc}</span>
								</button>
							))}
						</div>
						<div className={styles.footer}>
							<Button variant="ghost" onClick={() => setStep(0)}>
								{t('上一步')}
							</Button>
							<Button variant="primary" onClick={() => setStep(2)}>
								{t('继续')}
							</Button>
						</div>
					</section>
				)}
				{step === 2 && (
					<section
						className={`glass-panel ${styles.card} ${styles.cardFlow}`}
						key={2}
					>
						<Steps current={2} path={path} onSelect={setStep} />
						<h1 className="headline">{t(flow.title)}</h1>
						<ol className={styles.flow}>
							{flow.steps.map(([Icon, title, desc], index) => (
								<li key={title} className={styles.flowItem}>
									<Icon
										className={styles.flowIcon}
										size={19}
										strokeWidth={1.8}
										aria-hidden="true"
									/>
									<div>
										<strong>
											{index + 1}. {t(title)}
										</strong>
										<p>{t(desc)}</p>
									</div>
								</li>
							))}
						</ol>
						<div className={styles.sidebarPreview}>
							<p>{t(flow.sidebar)}</p>
							<ul>
								{flow.items.map(([Icon, name]) => (
									<li key={name}>
										<Icon size={14} strokeWidth={1.8} aria-hidden="true" />
										{name === 'Novelive Agent' ? name : t(name)}
									</li>
								))}
							</ul>
						</div>
						<div className={styles.footer}>
							<Button variant="ghost" onClick={() => setStep(1)}>
								{t('上一步')}
							</Button>
							{path === 'play' ? (
								<Button variant="primary" onClick={enterLibrary}>
									{t('进入书库')}
								</Button>
							) : (
								<Button variant="primary" onClick={() => setStep(3)}>
									{t('继续')}
								</Button>
							)}
						</div>
					</section>
				)}
				{step === 3 && (
					<section className={`glass-panel ${styles.card}`} key={3}>
						<Steps current={3} path="create" onSelect={setStep} />
						<div className={styles.modelTitle}>
							<h1 className="headline">{t('模型配置')}</h1>
							<Tooltip text={t('Key 只保存在本机配置文件中')}>
								<Info size={15} strokeWidth={1.8} aria-hidden="true" />
							</Tooltip>
						</div>
						<p className={styles.modelIntro}>
							{t(
								'先配置一个供应商，再填写或拉取对应模型；之后可在设置中继续添加更多供应商。',
							)}
						</p>
						{config && 'models' in config ? (
							<WelcomeModels
								config={config}
								update={update}
								onDone={() => finishCreate()}
							/>
						) : configFailure ? (
							<div className={styles.configFailure} role="alert">
								<p>
									{t('无法读取设置。')}
									{configFailure.kind === 'configError'
										? ` ${formatConfigErrorReason(configFailure.error.reason)}`
										: ''}
								</p>
								{configFailure.kind === 'configError' && (
									<Details>
										<span className={styles.configPath}>
											{formatPath(configFailure.error.path, home)}
										</span>
									</Details>
								)}
								<div className={styles.configFailureActions}>
									<Button
										variant="secondary"
										onClick={() => retryConfig.current?.()}
									>
										{t('重试')}
									</Button>
									<Button variant="ghost" onClick={() => leave('/settings')}>
										{t('前往设置')}
									</Button>
								</div>
							</div>
						) : (
							<LoadingState text={t('正在读取设置…')} />
						)}
						<div className={styles.footer}>
							<Button variant="ghost" onClick={() => setStep(2)}>
								{t('上一步')}
							</Button>
							<div className={styles.footerActions}>
								<Button variant="ghost" onClick={() => leave('/')}>
									{t('跳过')}
								</Button>
								<Button
									variant="primary"
									type="submit"
									form="welcome-model-config"
									disabled={!config || !('models' in config)}
								>
									{t('测试并继续')}
								</Button>
							</div>
							{modelWarned && !hasModel && (
								<div className={styles.modelWarning} role="alert">
									<p>
										{t(
											'未配置模型，制作会在开始时失败。可以先去设置里配置，或仍然继续。',
										)}
									</p>
									<div className={styles.footerActions}>
										<Button
											variant="secondary"
											onClick={() => leave('/settings/models')}
										>
											{t('前往设置')}
										</Button>
										<Button
											variant="primary"
											onClick={() => leave(productionRoutes.import)}
										>
											{t('仍然继续')}
										</Button>
									</div>
								</div>
							)}
						</div>
					</section>
				)}
			</main>
		</ScrollArea>
	)
}
