import { readFile } from 'node:fs/promises'
import { projectFiles } from '@novelive/format/model'
import {
	contentRefForBytes,
	DomainProjectError,
	primaryStyle,
	replaceAssetWithLocalUpload,
} from '../../domain'
import {
	effectiveDescription,
	registerStyleLibraryCommands,
} from '../../style-library'
import type { CapabilityHandlerModule, HostHandlerContext } from './types'

export const styleLibraryHostModule: CapabilityHandlerModule<HostHandlerContext> =
	{
		capability: 'styleLibrary',
		register(registry, ctx) {
			registerStyleLibraryCommands(registry, {
				dataDir: ctx.dataDir,
				registerWorkCommands({ store, publishChanged, toDto }) {
					async function open(workId: string) {
						const project = await ctx.crewApp.openStyleProject(workId)
						const work = project.store.getWork(workId)
						if (!work)
							throw new DomainProjectError('not_found', '找不到这部作品。')
						const file = projectFiles.work(work.volumeId, workId)
						return { project, volumeId: work.volumeId, file }
					}
					async function selected(workId: string) {
						const { project, file } = await open(workId)
						const ref = (await project.read(file)).styleReference
						if (!ref)
							throw new DomainProjectError('not_found', '尚未选择画风参考。')
						return ref
					}
					registry.register(
						'styleLibrary.selectForWork',
						async ({ workId, styleId }, signal) => {
							const style = await store.get(styleId)
							if (style.status !== 'ready')
								throw new DomainProjectError('conflict', '请先确认画风入库。')
							const { project, volumeId, file } = await open(workId)
							return project.locks.withLock(`work:${workId}`, () =>
								project.withFileRollback(signal, async (files) => {
									const samples = []
									for (const ref of style.references) {
										if (
											ref.origin !== 'sample' ||
											ref.sampleStatus !== 'confirmed'
										)
											continue
										const bytes = await readFile(
											store.referenceFilePath(styleId, ref.file),
										)
										const { contentId } = contentRefForBytes(ref.file, bytes)
										const path = `volumes/${volumeId}/works/${workId}/assets/style/samples/${contentId}.webp`
										await files.writeFile(path, bytes)
										samples.push({
											referenceId: ref.id,
											assetType: ref.assetType,
											contentRef: { contentId, path },
										})
									}
									if (!samples.length)
										throw new DomainProjectError(
											'conflict',
											'没有已确认的画风样本。',
										)
									const styleReference = {
										styleId,
										name: style.name,
										version: style.version,
										description: effectiveDescription(style),
										negativePrompts: style.negativePrompts ?? [],
										samples,
									}
									await files.write(file, {
										...(await project.read(file)),
										styleReference,
									})
									return styleReference
								}),
							)
						},
					)
					registry.register('styleLibrary.workReference', ({ workId }) =>
						selected(workId),
					)
					registry.register(
						'styleLibrary.adoptForWork',
						async ({ workId, referenceId, expectedRevision }, signal) => {
							const { project, volumeId } = await open(workId)
							const reference = await selected(workId)
							const sample = reference.samples.find(
								(s) => s.referenceId === referenceId,
							)
							if (!sample)
								throw new DomainProjectError(
									'not_found',
									'此样本不在本作参考内。',
								)
							const bytes = await project.readFile(sample.contentRef.path)
							if (
								contentRefForBytes(sample.contentRef.path, bytes).contentId !==
								sample.contentRef.contentId
							)
								throw new DomainProjectError('conflict', '画风样本内容已变更。')
							const assetId =
								primaryStyle(project, workId)?.assetId ?? 'main_visual'
							const result = await replaceAssetWithLocalUpload(project, {
								workId,
								volumeId,
								assetId,
								kind: 'style',
								targetRevision: expectedRevision,
								imageData: bytes,
								actor: 'user',
								signal,
								metadata: {
									primaryStyle: true,
									description: reference.description,
									negativePrompts: reference.negativePrompts,
									sampleType: sample.assetType,
								},
							})
							ctx.publish({
								scope: 'work',
								scopeId: workId,
								seq: 0,
								at: new Date().toISOString(),
								event: {
									type: 'asset.changed',
									payload: {
										workId,
										assetId,
										kind: 'style',
										reason: 'adopted',
										revision: result.revision,
										activeRef: result.currentContent,
									},
								},
							})
							ctx.publishLibraryChanged(workId)
							return {
								styleRef: result.currentContent,
								revision: result.revision,
								staleDependentAssetIds: result.staleDependentAssetIds,
							}
						},
					)
					registry.register(
						'styleLibrary.createFromWork',
						async ({ workId, styleRef, name }) => {
							const { project, volumeId } = await open(workId)
							const active = primaryStyle(project, workId)
							if (
								active?.status !== 'drawn' ||
								active.currentContent?.contentId !== styleRef.contentId ||
								active.currentContent.path !== styleRef.path
							)
								throw new DomainProjectError(
									'conflict',
									'请重新选择已采用的正式画风。',
								)
							const formal = await project.readOptional(
								projectFiles.style({ level: 'work', workId, volumeId }),
							)
							const entry = formal?.entries.find(
								(e) => e.status === 'confirmed',
							)
							const { description, negativePrompts, sampleType } =
								active.metadata
							const adopted = []
							for (const asset of project.store.listAssets(workId)) {
								if (
									asset.kind !== 'style' ||
									asset.status !== 'drawn' ||
									!asset.currentContent
								)
									continue
								if (
									asset.assetId !== active.assetId &&
									(
										asset.metadata.styleRef as
											| { contentId?: string }
											| undefined
									)?.contentId !== styleRef.contentId
								)
									continue
								const bytes = await project.readFile(asset.currentContent.path)
								if (
									contentRefForBytes(asset.currentContent.path, bytes)
										.contentId !== asset.currentContent.contentId
								)
									throw new DomainProjectError(
										'conflict',
										'样张与正式内容不一致。',
									)
								const kind =
									asset.assetId === active.assetId
										? sampleType
										: asset.metadata.sampleType
								const assetType: 'sprite' | 'scene' | 'cg' =
									kind === 'sprite' || kind === 'scene' ? kind : 'cg'
								adopted.push({ bytes, assetType })
							}
							const style = await store.create({
								name,
								userDescription:
									typeof description === 'string'
										? description
										: entry?.description,
								negativePrompts: Array.isArray(negativePrompts)
									? negativePrompts
									: entry?.negativePrompts,
								adopted,
							})
							publishChanged(style.id)
							return toDto(style)
						},
					)
				},
				config: ctx.config,
				publish: (envelope) => ctx.publish(envelope),
				trashItems: ctx.trashItems,
				strictReplayOptions: () => ctx.strictReplayOptions(),
			})
		},
	}
