import { randomUUID } from 'node:crypto'
import { compile } from '@earendil-works/pi-schema'
import { runCoreAgent } from '../../agent-runtime'
import { screeningVerdict } from '../../contract'
import { extractTextFromAssistantMessage, screenDraft } from '../../crew'
import { contentRevision, type DomainProject } from '../../domain/project'
import { preferences } from '../../domain/settings'
import { scopedUsage, usageConnections } from '../../usage'
import { screeningPrompt } from './screening-prompt'
import type { CapabilityHandlerModule, CrewHandlerContext } from './types'

const verdict = compile(screeningVerdict)

export const screeningHandlerModule: CapabilityHandlerModule<CrewHandlerContext> =
	{
		capability: 'screening',
		register(registry, ctx) {
			async function target(project: DomainProject, workId: string) {
				const resolved = await ctx.deps.resolveModel?.('art_supervisor', {
					workId,
					sessionId: randomUUID(),
					workOverrides: preferences(project, workId).memberModelOverrides,
				})
				if (!resolved?.model.input.includes('image')) return null
				const { model } = resolved
				const connection = usageConnections.get(model)
				return {
					...resolved,
					description: {
						name: [connection?.providerName, model.id]
							.filter(Boolean)
							.join(' / '),
						binding: contentRevision([
							connection?.providerId,
							model.baseUrl,
							model.api,
							model.id,
						]),
					},
				}
			}
			registry.register('screening.check', (input) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(input.workId)
					const result = screenDraft(input, project)
					const resolved = await target(project, input.workId).catch(
						(error: unknown) => {
							if (
								error &&
								typeof error === 'object' &&
								'code' in error &&
								(error.code === 'invalid_config' ||
									error.code === 'vision_unsupported')
							)
								return null
							throw error
						},
					)
					return { ...result, model: resolved?.description ?? null }
				}),
			)
			registry.register('screening.review', (input, signal) =>
				ctx.runWrapped(async () => {
					const { workId, binding, frames, compareToFirst } = input
					if (compareToFirst && compareToFirst > frames.length)
						throw { code: 'invalid_state', message: '缺少切换后的画面。' }
					const project = await ctx.openProjectForWork(workId)
					const resolved = await target(project, workId)
					if (!resolved || resolved.description.binding !== binding)
						throw {
							code: 'stale_revision',
							message: '视觉模型已改变，请重新检查后确认。',
						}
					const { model, apiKey } = resolved
					const usage = scopedUsage(
						project.database,
						workId,
						randomUUID(),
						'preview',
						'editor',
					)
					const { lastAssistantMessage } = await runCoreAgent({
						model,
						apiKey,
						signal,
						...screeningPrompt(input),
						streamFn: ctx.deps.streamFn,
						fetch: ctx.deps.fetch,
						images: frames.map(({ png }) => ({
							type: 'image',
							mimeType: 'image/png',
							data: png.slice('data:image/png;base64,'.length),
						})),
						beginUsage: (key) =>
							usage.begin('preview', model.id, 'text', model, key),
					})
					const raw = extractTextFromAssistantMessage(lastAssistantMessage)
						?.trim()
						.replace(/^```(?:json)?\s*|\s*```$/gi, '')
					const invalid = {
						code: 'invalid_state',
						message: '美术监修未能核对这些画面。',
					}
					if (!raw || lastAssistantMessage?.stopReason !== 'stop') throw invalid
					let result: unknown
					try {
						result = JSON.parse(raw)
					} catch {
						throw invalid
					}
					if (
						!verdict.check(result) ||
						result.issues.some((issue) =>
							compareToFirst
								? issue.frame !== compareToFirst
								: issue.frame > frames.length,
						)
					)
						throw invalid
					return result
				}),
			)
		},
	}
