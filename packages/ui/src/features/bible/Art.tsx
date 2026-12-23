import { BookImage, Brush, Image, Upload, X, ZoomIn } from 'lucide-react'
import { useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { humanizeError } from '../../format/errors'
import { scoped } from '../../i18n'
import {
	Button,
	ErrorNotice,
	IconButton,
	ImageLightbox,
	SegmentedTabs,
	Textarea,
	Tile,
	TileActions,
	useToast,
	ZoomImage,
} from '../../kit'
import { type Art, image, upload } from './api'
import s from './Bible.module.css'

const t = scoped('bible')
export function ArtView({
	art,
	variant,
	name,
	select,
	selected,
	refresh,
}: {
	art: Art
	variant: 'portrait' | 'look' | 'expression' | 'scene' | 'location'
	name: string
	select?: () => void
	selected?: boolean
	refresh: () => void
}) {
	const go = useNavigate()
	const [zoom, setZoom] = useState(false)
	const src = image(art.cachePath)
	const picker = useRef<HTMLInputElement>(null)
	const toast = useToast()
	const actions = (
		<TileActions>
			{select && src && (
				<IconButton
					size="sm"
					icon={ZoomIn}
					label={t('查看大图', { ns: 'kit' })}
					onClick={() => setZoom(true)}
				/>
			)}
			<IconButton
				size="sm"
				icon={Upload}
				label={t('换成我的图')}
				onClick={() => picker.current?.click()}
			/>
			<IconButton
				size="sm"
				icon={Brush}
				label={t('重画这张')}
				onClick={() => go('/redraw', { state: { assetId: art.assetId } })}
			/>
		</TileActions>
	)
	return (
		<div className={s.art} data-testid="bible-picture">
			{variant === 'location' ? (
				<div className={s.hero} data-tile-frame="">
					{src ? (
						<ZoomImage src={src} alt={name} cap="location" zoomable />
					) : (
						<Image />
					)}
					{actions}
				</div>
			) : (
				<Tile
					fit={variant === 'expression' ? undefined : 'contain'}
					variant={variant}
					src={src}
					alt={name}
					selected={selected}
					onClick={select ?? (src ? () => setZoom(true) : undefined)}
					actions={actions}
					caption={variant === 'portrait' && !select ? undefined : name}
					fallback={<BookImage />}
				/>
			)}
			<input
				type="file"
				hidden
				ref={picker}
				accept="image/png,image/jpeg,image/webp"
				onChange={(event) => {
					const file = event.target.files?.[0]
					event.target.value = ''
					if (file)
						void upload(art, file, 'formal', '').then(
							() => {
								refresh()
								toast(t('正式图已替换'))
							},
							(err) => toast(humanizeError(err).message),
						)
				}}
			/>
			{src && (
				<ImageLightbox
					open={zoom}
					onClose={() => setZoom(false)}
					src={src}
					alt={name}
				/>
			)}
		</div>
	)
}
export function References({
	art,
	refresh,
}: {
	art: Art
	refresh: () => void
}) {
	const [editing, toggle] = useState(false)
	const [kind, choose] = useState<'full_body' | 'face' | 'other'>('full_body')
	const [note, write] = useState('')
	const [pending, busy] = useState(false)
	const [error, fail] = useState<string>()
	const picker = useRef<HTMLInputElement>(null)
	const toast = useToast()
	return editing ? (
		<div className={s.referenceForm} data-testid="reference-options">
			<SegmentedTabs
				size="sm"
				value={kind}
				items={[
					{ value: 'full_body', label: t('全身') },
					{ value: 'face', label: t('脸部') },
					{ value: 'other', label: t('其他') },
				]}
				onChange={choose}
			/>
			<Textarea
				rows={3}
				aria-label={t('补充说明')}
				placeholder={t('补充说明')}
				value={note}
				onChange={write}
			/>
			<div className={s.tools}>
				<Button
					size="sm"
					icon={Upload}
					loading={pending}
					onClick={() => picker.current?.click()}
				>
					{t('选择参考图')}
				</Button>
				<IconButton label={t('关闭')} icon={X} onClick={() => toggle(false)} />
			</div>
			<input
				ref={picker}
				type="file"
				hidden
				accept="image/png,image/jpeg,image/webp"
				onChange={(event) => {
					const file = event.target.files?.[0]
					event.target.value = ''
					if (!file) return
					busy(true)
					fail(undefined)
					void upload(art, file, kind, note)
						.then(
							() => {
								write('')
								toggle(false)
								refresh()
								toast(t('参考图已添加，正式图不变。'))
							},
							(err) => fail(humanizeError(err).message),
						)
						.finally(() => busy(false))
				}}
			/>
			{error && <ErrorNotice error={{ message: error }} />}
		</div>
	) : (
		<Button
			variant="ghost"
			className={s.referenceAction}
			size="sm"
			icon={Upload}
			onClick={() => toggle(true)}
		>
			{t('上传参考资料')}
		</Button>
	)
}
