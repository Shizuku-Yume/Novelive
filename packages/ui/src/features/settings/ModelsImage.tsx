import {
	imageEdges,
	imageProfile,
	type ProviderModel,
} from '@novelive/creator/contract'
import { defaultImageQuality } from '../../format/models'
import { scoped } from '../../i18n'
import { SegmentedTabs } from '../../kit'
import { Choice, Row } from './Preferences'

const t = scoped('settings')
const qualityNames = () => ({ low: t('低'), medium: t('中'), high: t('高') })

export function modelKind(name: string) {
	return imageProfile(name.trim()) ? 'image' : 'text'
}

function profileFor({ name, family }: Pick<ProviderModel, 'name' | 'family'>) {
	const profile = imageProfile(name)
	return (
		profile ?? {
			family: family ?? 'openai',
			resolutions: [],
			edges: imageEdges,
		}
	)
}

// 接口导入和手填共用：只写当前类型和协议支持的字段，保留已有的显式协议。
export function modelEntry(
	input: Pick<ProviderModel, 'name' | 'id'> & Partial<ProviderModel>,
): ProviderModel {
	const { name, id, label, kind = modelKind(name) } = input
	const base = { id, name, label, kind }
	if (kind === 'text') {
		const { contextWindow, maxOutputTokens, vision, thinkingLevels } = input
		return { ...base, contextWindow, maxOutputTokens, vision, thinkingLevels }
	}
	const { family: inferred, edges, resolutions } = profileFor(input)
	const family = input.family ?? inferred
	return {
		...base,
		family,
		quality:
			family === 'openai' ? (input.quality ?? defaultImageQuality) : undefined,
		nativeMaxEdge:
			edges.find((edge) => edge === input.nativeMaxEdge) ?? edges[0],
		resolution:
			resolutions.find((size) => size === input.resolution) ?? resolutions[0],
	}
}

export function ImageFields({
	model,
	edit,
}: {
	model: ProviderModel
	edit: (patch: Partial<ProviderModel>) => void
}) {
	const profile = profileFor(model)
	return (
		<>
			{model.family === 'openai' && (
				<Row label={t('图片质量')}>
					<Choice
						label={t('图片质量')}
						value={model.quality ?? defaultImageQuality}
						options={qualityNames()}
						onChange={(quality) => edit({ quality })}
					/>
				</Row>
			)}
			{model.nativeMaxEdge && (
				<Row label={t('最长边')}>
					<SegmentedTabs
						ariaLabel={t('最长边')}
						value={String(model.nativeMaxEdge)}
						items={profile.edges.map((n) => ({
							value: String(n),
							label: String(n),
						}))}
						onChange={(value) =>
							edit({
								nativeMaxEdge: profile.edges.find((n) => String(n) === value),
							})
						}
					/>
				</Row>
			)}
			{model.resolution && (
				<Row label={t('分辨率')}>
					<SegmentedTabs
						ariaLabel={t('分辨率')}
						value={model.resolution}
						items={profile.resolutions.map((size) => ({
							value: size,
							label: size,
						}))}
						onChange={(resolution) => edit({ resolution })}
					/>
				</Row>
			)}
		</>
	)
}

export function ImageSummary({ model }: { model: ProviderModel }) {
	const { resolution, quality, nativeMaxEdge } = modelEntry(model)
	return (
		<>
			{resolution && (
				<span>
					{t('分辨率')} {resolution}
				</span>
			)}
			{quality && (
				<span>
					{t('质量')} {qualityNames()[quality]}
				</span>
			)}
			{nativeMaxEdge && (
				<span>
					{t('长边上限')} {nativeMaxEdge}
				</span>
			)}
		</>
	)
}
