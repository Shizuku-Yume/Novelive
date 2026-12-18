import { commandError, type StyleDto } from '@novelive/creator/contract'
import { Eraser, Sparkles, Trash2, WandSparkles } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useJob } from '../../hooks/useJob'
import {
	Button,
	ConfirmDialog,
	FileDrop,
	IconButton,
	KvRow,
	Textarea,
} from '../../kit'

import { call, imageFile } from './api'
import { type Kind, Kinds, Picture } from './Media'
import s from './Styles.module.css'

export function useTrialDraft() {
	return {
		job: useJob(),
		kind: useState<Kind>('sprite'),
		content: useState<{ prompt: string; ref?: File }>({ prompt: '' }),
		description: useState(''),
	}
}

export function Trial({
	style,
	locked,
	draft,
}: {
	style: StyleDto
	locked: boolean
	draft: ReturnType<typeof useTrialDraft>
}) {
	const { t } = useTranslation('styles')
	const { run, busy } = draft.job
	const [assetType, change] = draft.kind
	const [content, update] = draft.content
	const { prompt, ref } = content
	const [characterDescription, describe] = draft.description
	const disabled = busy || locked
	const styleId = style.id
	const request = {
		styleId,
		assetType,
		characterDescription: characterDescription.trim() || undefined,
	}
	const [confirm, ask] = useState(false)
	const draw = (confirmResend = false) =>
		void run(async () => {
			ask(false)
			try {
				await call('styleLibrary.drawTrial', {
					...request,
					prompt: prompt.trim(),
					confirmResend,
					characterReference: ref ? await imageFile(ref) : undefined,
				})
			} catch (error) {
				if (
					!commandError.check(error) ||
					error.code !== 'image_delivery_unknown'
				)
					throw error
				ask(true)
			}
		})
	const compose = (mode: 'polish' | 'suggest') =>
		void run(async () => {
			const reply = await call('styleLibrary.composeTrialPrompt', {
				...request,
				mode,
				prompt: mode === 'polish' ? prompt.trim() : undefined,
				characterReference:
					mode === 'suggest' && ref ? await imageFile(ref) : undefined,
			})
			// 参考图清除或替换后，旧请求的结果不再属于当前草稿。
			update((current) =>
				mode === 'polish' || current === content
					? { ...current, prompt: reply.prompt }
					: current,
			)
		})
	return (
		<div className={s.stack} data-testid="style-trial">
			<div>
				<KvRow label={t('素材类型')}>
					<Kinds value={assetType} change={change} disabled={disabled} />
				</KvRow>
				<KvRow label={t('人物参考（可选）')}>
					{ref ? (
						<div className={s.inlineGroup}>
							<span className={s.note}>{ref.name}</span>
							<IconButton
								icon={Eraser}
								label={t('清除人物参考')}
								onClick={() => update({ prompt })}
							/>
						</div>
					) : (
						<FileDrop
							title={t('上传参考图')}
							testId="trial-reference"
							multiple={false}
							disabled={locked}
							accept="image/png,image/jpeg,image/webp"
							onFiles={(files) => update({ prompt, ref: files[0] })}
						/>
					)}
				</KvRow>
				<KvRow align="start" label={t('人物描述')}>
					<Textarea
						value={characterDescription}
						onChange={describe}
						disabled={disabled}
						aria-label={t('人物描述')}
						placeholder={t('人物描述（可选）')}
					/>
				</KvRow>
				<KvRow align="start" label={t('提示词')}>
					<Textarea
						rows={4}
						value={prompt}
						onChange={(prompt) => update({ prompt, ref })}
						disabled={disabled}
						aria-label={t('提示词')}
						placeholder={
							ref
								? t('写下想试画的画面。')
								: t('写下想试画的画面，或让 AI 想一张。')
						}
					/>
				</KvRow>
				<div className={s.batch}>
					<div className={s.inlineGroup}>
						<Button
							variant="ghost"
							icon={WandSparkles}
							size="sm"
							onClick={() => compose('polish')}
							disabled={disabled || !prompt.trim()}
						>
							{t('AI 润色')}
						</Button>
						<Button
							variant="ghost"
							icon={Sparkles}
							size="sm"
							onClick={() => compose('suggest')}
							disabled={disabled}
						>
							{ref ? t('根据图片写提示词') : t('AI 想一张')}
						</Button>
					</div>
					<div>
						<Button
							icon={WandSparkles}
							disabled={disabled || !prompt.trim()}
							onClick={() => draw()}
						>
							{busy ? t('正在处理') : t('生成试画')}
						</Button>
					</div>
				</div>
			</div>
			<ConfirmDialog
				open={confirm}
				title={t('重新发送这次试画？')}
				message={t('未收到图片，服务商可能已经生成。再次发送可能重复计费。')}
				confirmLabel={t('确认重发')}
				busy={busy}
				onCancel={() => ask(false)}
				onConfirm={() => draw(true)}
			/>
			<div className={s.history}>
				<h3>{t('试画结果')}</h3>
				{!style.trials.length && (
					<p>{t('调整提示词，点击生成试画后在这里查看。')}</p>
				)}
				{style.trials
					.toSorted((a, b) => b.at - a.at)
					.map((trial) => (
						<div key={trial.id} className={s.classify}>
							<Picture
								styleId={styleId}
								file={trial.file}
								alt={t('试画结果')}
								kind={trial.assetType}
								size="preview"
							/>
							<div className={s.trialNotes}>
								<p>{trial.prompt}</p>
								<IconButton
									icon={Trash2}
									label={t('删除试画')}
									disabled={disabled}
									onClick={() =>
										void run(() =>
											call('styleLibrary.deleteTrial', {
												styleId,
												trialId: trial.id,
											}),
										)
									}
								/>
							</div>
						</div>
					))}
			</div>
		</div>
	)
}
