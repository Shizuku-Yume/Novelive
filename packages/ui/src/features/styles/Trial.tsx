import type { StyleDto } from '@novelive/creator/contract'
import { Eraser, Sparkles, Trash2, WandSparkles } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button, FileDrop, IconButton, KvRow, Textarea } from '../../kit'
import { useJob } from '../review'
import { call, imageFile } from './api'
import { type Kind, Kinds, Picture } from './Media'
import s from './Styles.module.css'

export function useTrialDraft() {
	return {
		job: useJob(),
		kind: useState<Kind>('sprite'),
		prompt: useState(''),
		reference: useState<File>(),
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
	const [prompt, edit] = draft.prompt
	const [ref, pick] = draft.reference
	const [characterDescription, describe] = draft.description
	const disabled = busy || locked
	const styleId = style.id
	const request = {
		styleId,
		assetType,
		characterDescription: characterDescription.trim() || undefined,
	}
	const compose = (mode: 'polish' | 'suggest') =>
		void run(async () => {
			const reply = await call('styleLibrary.composeTrialPrompt', {
				...request,
				mode,
				prompt: mode === 'polish' ? prompt.trim() : undefined,
			})
			edit(reply.prompt)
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
								onClick={() => pick(undefined)}
							/>
						</div>
					) : (
						<FileDrop
							title={t('上传参考图')}
							testId="trial-reference"
							multiple={false}
							disabled={disabled}
							accept="image/png,image/jpeg,image/webp"
							onFiles={(files) => pick(files[0])}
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
						onChange={edit}
						disabled={disabled}
						aria-label={t('提示词')}
						placeholder={t('写下想试画的画面，或让 AI 想一张。')}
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
							{t('AI 想一张')}
						</Button>
					</div>
					<div>
						<Button
							icon={WandSparkles}
							disabled={disabled || !prompt.trim()}
							onClick={() =>
								void run(async () =>
									call('styleLibrary.drawTrial', {
										...request,
										prompt: prompt.trim(),
										characterReference: ref ? await imageFile(ref) : undefined,
									}),
								)
							}
						>
							{busy ? t('正在处理') : t('生成试画')}
						</Button>
					</div>
				</div>
			</div>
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
