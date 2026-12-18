import {
	type StyleDto,
	type StyleReferenceDto,
	styleStepNameValues,
	uncertainSample,
} from '@novelive/creator/contract'
import { CircleStop, Images, Play, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { display } from '../../format/display'
import { useJob } from '../../hooks/useJob'
import {
	Button,
	ConfirmDialog,
	Details,
	EmptyState,
	FileDrop,
	KvRow,
	ProgressMeter,
	SegmentedTabs,
	StatusWord,
	Stepper,
} from '../../kit'

import { call, imageFile, type Progress } from './api'
import { Kinds, Picture } from './Media'
import s from './Styles.module.css'

export function Analysis({
	style,
	progress,
	running,
}: {
	style: StyleDto
	progress?: Progress
	running: boolean
}) {
	const { t } = useTranslation('styles')
	const { busy, run } = useJob()
	const [paused, pause] = useState(false)
	const steps = styleStepNameValues.map((k) => style.steps[k])
	const done = steps.filter((x) => x.state === 'done').length
	const failed = steps.find((x) => x.state === 'failed')
	const hasImages = style.references.some((r) => r.origin === 'original')
	const ready = style.references.some((r) => r.sampleStatus === 'confirmed')
	const unknown = failed?.error === uncertainSample
	const toggle = () =>
		void run(async () => {
			if (running)
				await call('styleLibrary.stopAnalysis', { styleId: style.id })
			else
				await call('styleLibrary.startAnalysis', {
					styleId: style.id,
					confirmResend: unknown,
				})
			pause(running)
		})
	return (
		<div className={s.analysis} data-testid="style-analysis">
			<div className={s.batch}>
				<h3>
					{t('画风分析')} · {done} / {steps.length}
				</h3>
				{done === 3 ? (
					<StatusWord tone={ready ? 'success' : 'warning'}>
						{ready ? t('分析完成') : t('请至少确认一张样本，再确认入库。')}
					</StatusWord>
				) : (
					<Button
						size="sm"
						icon={running ? CircleStop : Play}
						disabled={!hasImages || busy}
						onClick={toggle}
					>
						{running
							? t('暂停分析')
							: failed
								? unknown
									? t('确认重发')
									: t('重试这一步')
								: paused || done
									? t('继续分析')
									: t('开始分析')}
					</Button>
				)}
			</div>
			<Stepper
				steps={[t('逐张分类'), t('描述画法'), t('制作样本')]}
				current={done}
			/>
			{running && progress?.state === 'running' && (
				<>
					<ProgressMeter
						indeterminate={!progress.imagesTotal}
						value={progress.imagesDone}
						max={progress.imagesTotal}
					/>
					<p role="status">
						{progress.imagesTotal
							? t('已完成 {{done}} / {{total}} 张', {
									done: progress.imagesDone ?? 0,
									total: progress.imagesTotal,
								})
							: t('正在分析')}
					</p>
				</>
			)}
			{failed && (
				<div role="alert">
					<StatusWord tone="danger">
						{unknown
							? t('未收到图片，服务商可能已经生成。再次发送可能重复计费。')
							: display(failed.error, t('分析失败，请检查模型设置后重试。'))}
					</StatusWord>
					{!!failed.details?.length && (
						<Details summary={t('失败详情')}>
							{failed.details.map((d) => (
								<p key={d.index}>
									{display(d.unit, t('第 {{n}} 张', { n: d.index }))} ·{' '}
									{display(d.message, t('处理失败，请检查图片和模型设置。'))}
								</p>
							))}
						</Details>
					)}
				</div>
			)}
		</div>
	)
}
type Props = { style: StyleDto; locked: boolean }
export function ReferenceMode({ style, locked }: Props) {
	const { t } = useTranslation('styles')
	const { busy, run } = useJob()
	const disabled = locked || busy
	const styleId = style.id
	return (
		<div className={s.tight}>
			<div className={s.batch}>
				<h3>{t('创作时使用')}</h3>
				<SegmentedTabs
					size="sm"
					value={style.referenceMode}
					onChange={(mode) =>
						void run(() =>
							call('styleLibrary.setReferenceMode', { styleId, mode }),
						)
					}
					items={[
						{ value: 'samples', label: t('确认的样本'), disabled },
						{ value: 'originals', label: t('原始参考图'), disabled },
					]}
				/>
			</div>
		</div>
	)
}
export function Originals({
	style,
	locked,
	focus,
	select,
}: Props & { focus?: string; select: (id: string) => void }) {
	const { t } = useTranslation('styles')
	const { busy, run } = useJob()
	const refs = style.references.filter((r) => r.origin === 'original')
	const ref = refs.find((r) => r.id === focus) ?? refs[0]
	const disabled = locked || busy
	const [remove, ask] = useState(false)
	const styleId = style.id
	function update(
		changes: Partial<Pick<StyleReferenceDto, 'assetType' | 'tags' | 'color'>>,
	) {
		void run(() =>
			call('styleLibrary.updateReference', {
				styleId,
				referenceId: ref.id,
				...changes,
			}),
		)
	}
	return (
		<div className={s.stack}>
			<div className={s.upload}>
				{refs.length > 0 && (
					<div className={s.wrap}>
						{refs.map((r, i) => (
							<Picture
								key={r.id}
								styleId={styleId}
								file={r.file}
								alt={t('参考图 {{n}}', { n: i + 1 })}
								kind={r.assetType}
								size="thumb"
								onClick={() => select(r.id)}
								selected={ref === r}
							/>
						))}
					</div>
				)}
				<div className={ref ? s.additional : undefined}>
					<FileDrop
						title={t('上传参考图')}
						testId="reference-files"
						disabled={disabled}
						accept="image/png,image/jpeg,image/webp"
						onFiles={(files) =>
							void run(async () => {
								for (const file of files) {
									const result = await call('styleLibrary.uploadReference', {
										styleId,
										...(await imageFile(file)),
									})
									const last = result.references.findLast(
										(r) => r.origin === 'original',
									)
									if (last) select(last.id)
								}
							})
						}
					/>
				</div>
			</div>
			{ref && (
				<>
					<div className={s.classify}>
						<Picture
							styleId={styleId}
							file={ref.file}
							alt={t('参考图预览')}
							kind={ref.assetType}
							size="preview"
						/>
						<div className={s.classifiers}>
							<KvRow label={t('素材类型')}>
								<Kinds
									value={ref.assetType}
									change={(assetType) => update({ assetType })}
									disabled={disabled}
								/>
							</KvRow>
							<KvRow label={t('色彩')}>
								<SegmentedTabs
									size="sm"
									value={ref.color}
									onChange={(color) => update({ color })}
									items={[
										{ value: 'color', label: t('彩色'), disabled },
										{ value: 'mono', label: t('黑白'), disabled },
									]}
								/>
							</KvRow>
							{ref.assetType !== 'scene' && (
								<>
									<KvRow label={t('性别')}>
										<SegmentedTabs
											size="sm"
											value={ref.tags?.gender ?? 'none'}
											onChange={(value) =>
												update({
													tags: {
														...ref.tags,
														gender: value === 'none' ? undefined : value,
													},
												})
											}
											items={[
												{ value: 'none', label: t('未指定'), disabled },
												{ value: 'female', label: t('女性'), disabled },
												{ value: 'male', label: t('男性'), disabled },
											]}
										/>
									</KvRow>
									<KvRow label={t('年龄')}>
										<SegmentedTabs
											size="sm"
											value={ref.tags?.age ?? 'none'}
											onChange={(value) =>
												update({
													tags: {
														...ref.tags,
														age: value === 'none' ? undefined : value,
													},
												})
											}
											items={[
												{ value: 'none', label: t('未指定'), disabled },
												{ value: 'child', label: t('儿童'), disabled },
												{ value: 'teen', label: t('少年'), disabled },
												{ value: 'adult', label: t('成年'), disabled },
												{ value: 'elder', label: t('老年'), disabled },
											]}
										/>
									</KvRow>
								</>
							)}
							<div>
								<Button
									icon={Trash2}
									size="sm"
									variant="ghost"
									disabled={disabled}
									onClick={() => ask(true)}
								>
									{t('移除参考图')}
								</Button>
							</div>
						</div>
					</div>
					<ConfirmDialog
						open={remove}
						title={t('移除参考图')}
						message={t('移除这张原图后无法恢复。')}
						danger
						busy={busy}
						onCancel={() => ask(false)}
						onConfirm={() =>
							void run(async () => {
								await call('styleLibrary.deleteReference', {
									styleId,
									referenceId: ref.id,
								})
								ask(false)
							})
						}
					/>
				</>
			)}
		</div>
	)
}
export function Samples({
	style,
	locked,
	visit,
}: Props & { visit: (id: string) => void }) {
	const { t } = useTranslation('styles')
	const { run, busy } = useJob()
	const samples = style.references.filter((r) => r.origin === 'sample')
	const source = {
		original: t('原图直用'),
		converted: t('原图转换'),
		fill: t('补画角色'),
		adopted: t('作品定稿'),
	}
	const decide = (id: string, keep: boolean) =>
		void run(() =>
			call('styleLibrary.confirmSamples', {
				styleId: style.id,
				keep: keep ? [id] : [],
				discard: keep ? [] : [id],
			}),
		)
	if (!samples.length)
		return (
			<EmptyState
				icon={Images}
				title={t('还没有样本')}
				text={t('先在参考图页完成分析，再逐张确认或弃用样本。')}
			/>
		)
	return (
		<div className={s.gallery} data-testid="style-samples">
			{samples.map((r, i) => {
				const origin = style.references.find(
					(o) => o.id === r.sourceReferenceId,
				)
				const confirmed = r.sampleStatus === 'confirmed'
				return (
					<div className={s.tight} key={r.id}>
						<Picture
							styleId={style.id}
							file={r.file}
							size="sample"
							alt={t('样本 {{n}}', { n: i + 1 })}
							kind={r.assetType}
						/>
						<div className={s.batch}>
							<div className={s.wrap}>
								<span className={s.note}>
									{r.sampleSource ? source[r.sampleSource] : t('样本')}
								</span>
								{origin && (
									<Button
										size="sm"
										variant="ghost"
										onClick={() => visit(origin.id)}
									>
										{t('查看原图')}
									</Button>
								)}
							</div>
							<div className={s.wrap}>
								{confirmed ? (
									<StatusWord tone="success">{t('已确认')}</StatusWord>
								) : (
									<Button
										size="sm"
										disabled={locked || busy}
										onClick={() => decide(r.id, true)}
									>
										{t('确认')}
									</Button>
								)}
								<Button
									size="sm"
									variant="ghost"
									disabled={locked || busy}
									onClick={() => decide(r.id, false)}
								>
									{t('弃用')}
								</Button>
							</div>
						</div>
					</div>
				)
			})}
		</div>
	)
}
