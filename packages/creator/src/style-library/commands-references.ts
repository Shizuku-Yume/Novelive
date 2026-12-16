import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { styleStepNameValues } from '../contract/style-library'
import type { CommandRegistryLike } from '../registry'
import { notFound, type StyleCommandContext } from './commands-context'
import { deriveStyleStatus } from './status'

const stepNames = styleStepNameValues

export function registerReferenceCommands(
	registry: CommandRegistryLike,
	ctx: StyleCommandContext,
) {
	const { store, updateAndPublish, publishChanged, toDto } = ctx

	registry.register('styleLibrary.uploadReference', async (input) => {
		await store.addReference(input.styleId, {
			fileName: input.fileName,
			bytes: new Uint8Array(Buffer.from(input.bytesBase64, 'base64')),
		})
		const style = await store.update(input.styleId, (draft) => {
			const needsReset = stepNames.some(
				(name) => draft.steps[name].state !== 'pending',
			)
			if (!needsReset) return
			for (const name of stepNames) {
				if (draft.steps[name].state !== 'running')
					draft.steps[name] = { state: 'pending' }
			}
			draft.droppedSampleSlots = []
			draft.conversionPending = []
			if (draft.status === 'ready') draft.status = 'analyzing'
			draft.status = deriveStyleStatus(draft)
		})
		publishChanged(input.styleId)
		return toDto(style)
	})

	registry.register('styleLibrary.deleteReference', async (input) => {
		await store.removeReference(input.styleId, input.referenceId)
		const style = await store.update(input.styleId, (draft) => {
			if (draft.steps.classify.state === 'failed') {
				draft.steps.classify = { state: 'pending' }
				draft.status = deriveStyleStatus(draft)
			}
		})
		publishChanged(input.styleId)
		return toDto(style)
	})

	registry.register('styleLibrary.updateReference', async (input) =>
		toDto(
			await updateAndPublish(input.styleId, (style) => {
				const reference = style.references.find(
					(entry) => entry.id === input.referenceId,
				)
				if (!reference) notFound('画风库中找不到这张参考图')
				if (
					input.assetType !== undefined &&
					input.assetType !== reference.assetType
				) {
					reference.assetType = input.assetType
					// 类型改为非立绘（如误判的立绘改为 CG/场景）或从 CG/场景改成立绘时，
					// 不能再沿用原先的 cleanSprite 直用标记，交由样本生成按新类型转换。
					reference.cleanSprite = false
				}
				if (input.tags !== undefined) {
					reference.tags =
						input.tags.gender !== undefined || input.tags.age !== undefined
							? input.tags
							: undefined
					if (reference.figures?.length === 1) {
						const [only] = reference.figures
						if (input.tags.gender) only.gender = input.tags.gender
						if (input.tags.age) only.age = input.tags.age
					}
				}
				if (input.color !== undefined) reference.color = input.color
				reference.classificationEdited = true
			}),
		),
	)

	registry.register('styleLibrary.confirmSamples', async (input) => {
		const deletions: string[] = []
		let clearedAll = false
		const style = await store.update(input.styleId, (draft) => {
			for (const referenceId of new Set([...input.keep, ...input.discard])) {
				const reference = draft.references.find(
					(entry) => entry.id === referenceId,
				)
				if (reference?.origin !== 'sample') notFound('画风库中找不到这张样本')
			}
			for (const referenceId of input.keep) {
				const reference = draft.references.find(
					(entry) => entry.id === referenceId,
				)
				if (reference) reference.sampleStatus = 'confirmed'
			}
			for (const referenceId of input.discard) {
				const index = draft.references.findIndex(
					(entry) => entry.id === referenceId,
				)
				if (index >= 0)
					deletions.push(
						...draft.references.splice(index, 1).map((entry) => entry.file),
					)
			}
			const hasRemainingSamples = draft.references.some(
				(entry) =>
					entry.origin === 'sample' && entry.sampleStatus !== 'discarded',
			)
			if (!hasRemainingSamples) {
				clearedAll = true
				draft.steps.samples = { state: 'pending' }
				draft.droppedSampleSlots = []
				draft.conversionPending = []
				if (draft.status === 'ready') draft.status = 'analyzing'
			}
			draft.status = deriveStyleStatus(draft)
		})
		for (const file of deletions) {
			await rm(store.referenceFilePath(input.styleId, file), { force: true })
		}
		if (clearedAll) {
			const samplesDir = join(store.styleDir(input.styleId), 'samples')
			const entries = await readdir(samplesDir).catch(() => [] as string[])
			for (const name of entries) {
				if (name.startsWith('pending-') && name.endsWith('.img')) {
					await rm(join(samplesDir, name), { force: true })
				}
			}
		}
		publishChanged(input.styleId)
		return toDto(style)
	})

	registry.register('styleLibrary.setReferenceMode', async (input) =>
		toDto(
			await updateAndPublish(input.styleId, (style) => {
				style.referenceMode = input.mode
				style.status = deriveStyleStatus(style)
			}),
		),
	)
}
