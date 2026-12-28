import { type StyleDto, styleConfirmBlockers } from '@novelive/creator/contract'
import { ChevronRight, Palette, Pencil, Plus, Trash2 } from 'lucide-react'
import { createContext, type ReactNode, useContext, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { useJob } from '../../hooks/useJob'
import {
	Button,
	Card,
	ConfirmDialog,
	EmptyState,
	ErrorNotice,
	ExpandableSearch,
	IconButton,
	LoadingState,
	Modal,
	ScrollArea,
	SegmentedTabs,
	StandardPage,
	StatusWord,
	Textarea,
	TextInput,
	Tile,
} from '../../kit'

import { Analysis, Originals, ReferenceMode, Samples } from './Analysis'
import { call, catalogCover, type Progress, useStyleCatalog } from './api'
import { Description, useDescriptionDraft } from './Description'
import { CatalogPicture } from './Media'
import s from './Styles.module.css'
import { Trial, useTrialDraft } from './Trial'

const Catalog = createContext<ReturnType<typeof useStyleCatalog> | null>(null)
export function StylesProvider({
	ready,
	children,
}: {
	ready: boolean
	children: ReactNode
}) {
	const catalog = useStyleCatalog(ready)
	return <Catalog.Provider value={catalog}>{children}</Catalog.Provider>
}
function useStyles() {
	const catalog = useContext(Catalog)
	if (!catalog) throw new Error('StylesProvider')
	return catalog
}

function Label() {
	const { t } = useTranslation('styles')
	return <>{t('画风库')}</>
}
export const stylesRoute = {
	path: '/styles',
	nav: { path: '/styles', icon: Palette, label: <Label /> },
	Component: Styles,
} as const
function Styles() {
	const { t } = useTranslation('styles')
	const navigate = useNavigate()
	const { styles, error, refresh } = useStyles()
	const [query, search] = useState('')
	const [creating, create] = useState(false)
	const visit = (id: string) =>
		navigate('/styles/detail?' + new URLSearchParams({ id }))
	const filtered = styles?.filter((x) =>
		x.name.toLowerCase().includes(query.trim().toLowerCase()),
	)
	const empty = styles?.length === 0
	const createButton = (
		<Button variant="primary" icon={Plus} onClick={() => create(true)}>
			{t('新建画风')}
		</Button>
	)
	return (
		<StandardPage
			title={t('画风库')}
			testId="styles"
			actions={
				!error &&
				styles &&
				styles.length > 0 && (
					<>
						{styles.length > 20 && (
							<ExpandableSearch
								value={query}
								onChange={search}
								placeholder={t('搜索画风')}
							/>
						)}
						{createButton}
					</>
				)
			}
		>
			{error ? (
				<ErrorNotice message={error} onRetry={refresh} />
			) : !filtered ? (
				<LoadingState delay={0} />
			) : !filtered.length ? (
				<EmptyState
					placement={empty ? 'page' : 'inline'}
					icon={Palette}
					title={empty ? t('建立自己的画风库') : t('没有匹配的画风')}
					text={t(
						'上传参考图，分析并确认样本。也可以先自由创作，再把定稿存到这里。',
					)}
					actions={
						!empty ? (
							<Button onClick={() => search('')}>{t('清空搜索')}</Button>
						) : (
							<>
								{createButton}
								<Button onClick={() => navigate('/')}>{t('前往书库')}</Button>
							</>
						)
					}
				/>
			) : (
				<div className={s.catalog}>
					{filtered.map((style) => {
						const sample = catalogCover(style)
						const running = Object.values(style.steps).some(
							(step) => step.state === 'running',
						)
						return (
							<Card
								key={style.id}
								padding="none"
								className={s.catalogCard}
								onClick={() => visit(style.id)}
							>
								<div className={s.cover}>
									<div className={s.scene}>
										{sample ? (
											<CatalogPicture {...sample} alt={style.name} />
										) : (
											<Tile
												variant="scene"
												fallback={
													<div className={s.placeholder}>
														<Palette />
													</div>
												}
											/>
										)}
									</div>
								</div>
								<div className={s.caption}>
									<div className={s.head}>
										<h2>{style.name}</h2>
										<ChevronRight size={16} aria-hidden />
									</div>
									<div className={s.batch}>
										<span className={s.note}>
											{t(
												'{{originals}} 张参考图 · {{confirmed}} 张已确认样本',
												{
													originals: style.references.filter(
														(r) => r.origin === 'original',
													).length,
													confirmed: style.references.filter(
														(r) => r.sampleStatus === 'confirmed',
													).length,
												},
											)}
										</span>
										<StatusWord
											tone={
												style.status === 'ready'
													? 'success'
													: style.status === 'needs_attention'
														? 'warning'
														: 'neutral'
											}
										>
											{style.status === 'ready'
												? t('已入库')
												: running
													? t('正在分析')
													: style.status === 'review'
														? t('待确认')
														: style.status === 'needs_attention'
															? t('需要处理')
															: t('待分析')}
										</StatusWord>
									</div>
								</div>
							</Card>
						)
					})}
				</div>
			)}
			{creating && <NewStyle close={() => create(false)} visit={visit} />}
		</StandardPage>
	)
}
function NewStyle({
	close,
	visit,
}: {
	close: () => void
	visit: (id: string) => void
}) {
	const { t } = useTranslation('styles')
	const { busy, run } = useJob()
	const { created } = useStyles()
	const [name, set] = useState('')
	const [userDescription, edit] = useState('')
	return (
		<Modal
			open
			title={t('新建画风')}
			onClose={close}
			closeDisabled={busy}
			footer={
				<Button
					disabled={busy || !name.trim()}
					variant="primary"
					onClick={() =>
						void run(async () => {
							const style = await call('styleLibrary.create', {
								name: name.trim(),
								userDescription,
							})
							created(style)
							visit(style.id)
						})
					}
				>
					{t('创建并添加参考图')}
				</Button>
			}
		>
			<ScrollArea className={s.scroll}>
				<div className={s.tight}>
					<h3>{t('画风名称')}</h3>
					<TextInput value={name} onChange={set} aria-label={t('画风名称')} />
					<h3>{t('画法')}</h3>
					<Textarea
						rows={3}
						aria-label={t('画法')}
						value={userDescription}
						onChange={edit}
						placeholder={t('可以留空，看过参考图后会写好')}
					/>
				</div>
			</ScrollArea>
		</Modal>
	)
}
export function StyleDetail({ back }: { back: () => void }) {
	const { t } = useTranslation('styles')
	const [query] = useSearchParams()
	const id = query.get('id') ?? ''
	const { styles, progress, error, refresh } = useStyles()
	const style = styles?.find((x) => x.id === id)
	if (!style || error)
		return (
			<StandardPage title={t('画风库')} parentLabel={t('返回')} onBack={back}>
				{error ? (
					<ErrorNotice message={error} onRetry={refresh} />
				) : styles ? (
					<ErrorNotice message={t('画风已移除')} />
				) : (
					<LoadingState delay={0} />
				)}
			</StandardPage>
		)
	return <Detail key={id} style={style} progress={progress[id]} back={back} />
}
type Tab = 'refs' | 'samples' | 'trial'
function Detail({
	style,
	progress,
	back,
}: {
	style: StyleDto
	progress?: Progress
	back: () => void
}) {
	const { t } = useTranslation('styles')
	const { busy, run } = useJob()
	const { removed } = useStyles()
	const [tab, change] = useState<Tab>(
		style.references.some((r) => r.origin === 'sample') ? 'samples' : 'refs',
	)
	const draft = useTrialDraft()
	const description = useDescriptionDraft(style)
	const [remove, ask] = useState(false)
	const [name, rename] = useState<string>()
	const [focus, select] = useState<string>()
	const blockers = styleConfirmBlockers(style)
	const running = Object.values(style.steps).some((x) => x.state === 'running')
	const styleId = style.id
	return (
		<StandardPage
			title={t('管理画风')}
			testId="style-detail"
			scroll={false}
			onBack={back}
			parentLabel={t('画风库')}
			actions={
				style.status === 'ready' ? (
					<StatusWord tone="success">
						{t('已入库')} v{style.version}
					</StatusWord>
				) : (
					<Button
						variant="primary"
						disabled={busy || running || !!blockers.length}
						onClick={() =>
							void run(() => call('styleLibrary.confirm', { styleId }))
						}
					>
						{t('确认入库')}
					</Button>
				)
			}
		>
			<div className={s.detail}>
				<div className={s.workspace}>
					<SegmentedTabs
						value={tab}
						onChange={change}
						items={[
							{ value: 'refs', label: t('参考图') },
							{ value: 'samples', label: t('样本') },
							{ value: 'trial', label: t('手动试画') },
						]}
					/>
					<ScrollArea className={s.scroll} viewportClassName={s.mediaViewport}>
						<div className={s.stack}>
							{tab !== 'trial' && (
								<Analysis style={style} progress={progress} running={running} />
							)}
							{tab === 'refs' && (
								<Originals
									style={style}
									locked={running}
									focus={focus}
									select={select}
								/>
							)}
							{tab === 'samples' && (
								<Samples
									style={style}
									locked={running}
									visit={(id) => {
										select(id)
										change('refs')
									}}
								/>
							)}
							{tab === 'trial' && (
								<Trial
									style={style}
									locked={running}
									draft={draft}
									unsaved={description.unsaved || description.busy}
								/>
							)}
						</div>
					</ScrollArea>
				</div>
				<Card className={s.workspace} padding="compact">
					<div className={s.head}>
						<h2>{style.name}</h2>
						<IconButton
							icon={Pencil}
							label={t('重命名')}
							onClick={() => rename(style.name)}
						/>
					</div>
					<ReferenceMode style={style} locked={running} />
					<Description draft={description} locked={running || draft.job.busy}>
						<Button
							size="sm"
							variant="ghost"
							icon={Trash2}
							onClick={() => ask(true)}
							disabled={busy || running}
						>
							{t('删除画风')}
						</Button>
					</Description>
				</Card>
			</div>
			<ConfirmDialog
				open={remove}
				title={t('删除画风')}
				danger
				busy={busy}
				message={t('将永久删除参考图、样本和试画，无法撤销。')}
				onCancel={() => ask(false)}
				onConfirm={() =>
					void run(async () => {
						await call('styleLibrary.deleteStyle', { styleId, trash: false })
						removed(styleId)
						back()
					})
				}
			/>
			<Modal
				open={name !== undefined}
				title={t('重命名')}
				size="input"
				onClose={() => rename(undefined)}
				footer={
					<Button
						variant="primary"
						disabled={busy || !name?.trim()}
						onClick={() =>
							void run(async () => {
								if (name) {
									await call('styleLibrary.rename', {
										styleId,
										name: name.trim(),
									})
									rename(undefined)
								}
							})
						}
					>
						{t('保存')}
					</Button>
				}
			>
				<TextInput
					value={name ?? ''}
					onChange={rename}
					aria-label={t('画风名称')}
				/>
			</Modal>
		</StandardPage>
	)
}
