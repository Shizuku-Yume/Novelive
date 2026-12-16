import type { CommandOutput } from '@novelive/creator/contract'
import { ArrowRight, PackageOpen, PenLine } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { localeNames, locales, setLocale } from '../../i18n'
import { Button, Card, ScrollArea, Spinner, Stepper } from '../../kit'
import { completeOnboarding, type WelcomePath } from './api'
import styles from './Welcome.module.css'

export const welcomeRoute = { path: '/welcome', Component: Welcome } as const

export function Welcome({
	ready,
	markDark,
	markLight,
	onConfig,
}: {
	ready: boolean
	markDark: string
	markLight: string
	onConfig: (value: CommandOutput<'config.update'>) => void
}) {
	const { t, i18n } = useTranslation('welcome')
	const [step, setStep] = useState(0)
	const [pending, setPending] = useState<WelcomePath>()
	const saving = pending !== undefined
	const descriptionId = useId()
	const navigate = useNavigate()
	const finish = async (choice: WelcomePath) => {
		setPending(choice)
		try {
			const language = locales.find((code) => code === i18n.language) ?? 'zh-CN'
			const saved = await completeOnboarding(language, choice)
			onConfig(saved)
			navigate('/', { replace: true })
		} finally {
			setPending(undefined)
		}
	}

	useEffect(() => {
		if (step === 0 || saving) return
		const onKeyDown = (event: KeyboardEvent) => {
			if (
				event.key !== 'Escape' ||
				event.defaultPrevented ||
				document.querySelector('[aria-modal="true"]:not([data-state="exit"])')
			)
				return
			event.preventDefault()
			setStep(0)
		}
		window.addEventListener('keydown', onKeyDown)
		return () => window.removeEventListener('keydown', onKeyDown)
	}, [step, saving])

	const purpose = t('创作还是只游玩')
	const choices = [
		{
			id: 'create',
			icon: PenLine,
			title: t('创作'),
			detail: t('导入原文，由制作组改编为视觉小说。'),
		},
		{
			id: 'play',
			icon: PackageOpen,
			title: t('只游玩'),
			detail: t('导入作品包直接游玩，无需模型。'),
		},
	] as const

	return (
		<ScrollArea className={styles.scroll} fade={false}>
			<div className={styles.welcome} data-testid="welcome">
				<div className={styles.welcomeCard}>
					<div className={styles.welcomeBrand}>
						<img src={markLight} alt="" className={styles.lightMark} />
						<img src={markDark} alt="" className={styles.darkMark} />
						<span>NOVELIVE</span>
					</div>
					<Card padding="none">
						<Stepper
							className={styles.steps}
							steps={[t('界面语言'), purpose]}
							current={step}
						/>
						<div className={styles.body}>
							<h1>{step === 0 ? t('欢迎使用 Novelive') : purpose}</h1>
							{step === 0 && <p>{t('选择界面语言，随时可以在设置里改。')}</p>}
							<fieldset
								className={styles.options}
								aria-label={step === 0 ? t('选择界面语言') : purpose}
								disabled={saving || (step === 1 && !ready)}
							>
								{step === 0
									? locales.map((code) => (
											<Button
												key={code}
												variant="unstyled"
												className={styles.option}
												lang={code}
												aria-label={localeNames[code]}
												aria-describedby={`${descriptionId}-${code}`}
												aria-pressed={i18n.language === code}
												onClick={() => setLocale(code)}
											>
												<strong>{localeNames[code]}</strong>
												<span id={`${descriptionId}-${code}`}>
													{t('你好，欢迎来到 Novelive。', { lng: code })}
												</span>
											</Button>
										))
									: choices.map(({ id, icon: Icon, title, detail }) => (
											<Button
												key={id}
												variant="unstyled"
												className={styles.option}
												aria-label={title}
												aria-describedby={`${descriptionId}-${id}`}
												aria-busy={pending === id}
												onClick={() => void finish(id)}
											>
												<span className={styles.pedestal}>
													{pending === id ? (
														<Spinner size={24} />
													) : (
														<Icon
															size={24}
															strokeWidth={1.8}
															aria-hidden="true"
														/>
													)}
												</span>
												<strong>{title}</strong>
												<span id={`${descriptionId}-${id}`}>{detail}</span>
											</Button>
										))}
							</fieldset>
						</div>
						<div className={styles.footer}>
							{step === 0 ? (
								<>
									<Button
										variant="unstyled"
										className={styles.back}
										disabled={!ready || saving}
										onClick={() => void finish('create')}
									>
										{t('跳过引导')}
									</Button>
									<Button
										variant="primary"
										icon={ArrowRight}
										disabled={saving}
										onClick={() => setStep(1)}
									>
										{t('继续')}
									</Button>
								</>
							) : (
								<Button
									variant="unstyled"
									className={styles.back}
									disabled={saving}
									onClick={() => setStep(0)}
								>
									{t('上一步')}
								</Button>
							)}
						</div>
					</Card>
				</div>
			</div>
		</ScrollArea>
	)
}
