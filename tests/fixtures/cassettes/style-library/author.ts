import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createConfigStore } from '../../../../packages/creator/src/config'
import {
	imageSize,
	resolveImageCapabilities,
} from '../../../../packages/creator/src/models/image'
import { createRegistry } from '../../../../packages/creator/src/registry'
import { createReplayFetch } from '../../../../packages/creator/src/replay'
import { runClassify } from '../../../../packages/creator/src/style-library/analysis/classify'
import { runDescribe } from '../../../../packages/creator/src/style-library/analysis/describe'
import { runSamples } from '../../../../packages/creator/src/style-library/analysis/samples'
import { registerStyleLibraryCommands } from '../../../../packages/creator/src/style-library/commands'
import { createStyleLibraryStore } from '../../../../packages/creator/src/style-library/store'
import { createTestCipher } from '../../test-cipher'
import {
	connection,
	directory,
	e2eEditedGeneratedDescription,
	e2eGeneratedDescription,
	e2eTrialInputPrompt,
	e2eUserDescription,
	imageModel,
	referenceKeys,
	runnerReferenceKeys,
} from './fixture'
import { referencePng } from './images'
import { syntheticProvider, visionFor } from './provider'

/**
 * Cassette author entry: drives the real 3-step analysis pipeline and manual
 * trial/compose commands against the in-process scripted provider in record mode.
 *
 * Regenerate from the repository root:
 *   pnpm exec tsx tests/fixtures/cassettes/style-library/author.ts
 */
process.env.NL_REPLAY = ''

async function main() {
	const scratch = await mkdtemp(join(tmpdir(), 'novelive-style-author-'))
	try {
		await rm(join(directory, 'cassette.jsonl'), { force: true })
		await rm(join(directory, 'cassette-files'), {
			recursive: true,
			force: true,
		})

		const scenarios = [
			'happy',
			'edited',
			'failing',
			'failing-effect',
			'female-only',
			'review-retry-pass',
			'review-fail-drop',
			'runner-full',
			'runner-edited',
			'trial-commands',
			'e2e',
		] as const
		for (const scenario of scenarios) {
			const stylesDir = join(scratch, scenario, 'styles')
			const store = createStyleLibraryStore(stylesDir)
			const style = await store.create({
				name: `作者-${scenario}`,
				...(scenario === 'e2e' ? { userDescription: e2eUserDescription } : {}),
			})
			const keys: readonly string[] =
				scenario === 'runner-full' ||
				scenario === 'runner-edited' ||
				scenario === 'e2e'
					? runnerReferenceKeys
					: scenario === 'female-only'
						? ['heroine', 'rival']
						: scenario === 'review-retry-pass' ||
								scenario === 'review-fail-drop'
							? ['rival']
							: referenceKeys

			for (const key of keys) {
				await store.addReference(style.id, {
					fileName: `${key}.png`,
					bytes: new Uint8Array(
						await referencePng(key, { mono: key === 'ink' }),
					),
				})
			}

			const fetch = createReplayFetch({
				mode: 'record',
				directory,
				fetch: syntheticProvider(),
				case: `style-library-${scenario}`,
				tags: ['synthetic', 'not-a-provider-recording'],
			})
			const previousFetch = globalThis.fetch
			globalThis.fetch = fetch
			try {
				const vision = visionFor(scenario)
				const render = async (
					prompt: string,
					refs: readonly Buffer[],
					size: { width: number; height: number },
					transparent: boolean,
				) => {
					const productionWire = scenario === 'e2e'
					const wireSize = productionWire
						? imageSize(
								resolveImageCapabilities('seedream'),
								1536,
								size.height > size.width,
							)
						: size
					const response = await fetch(
						`${connection.baseUrl}/images/${productionWire ? 'generations' : 'edits'}`,
						{
							method: 'POST',
							headers: { 'content-type': 'application/json' },
							body: JSON.stringify({
								model: imageModel,
								prompt,
								size: `${wireSize.width}x${wireSize.height}`,
								...(transparent
									? { background: 'transparent', output_format: 'png' }
									: {}),
								...(productionWire
									? { watermark: false, response_format: 'b64_json' }
									: {}),
								image: refs.map(
									(ref) => `data:image/png;base64,${ref.toString('base64')}`,
								),
							}),
						},
					)
					if (!response.ok) {
						return {
							error: {
								code: 'unknown' as never,
								message: `图片生成失败：HTTP ${response.status}`,
							},
						}
					}
					const payload = (await response.json()) as {
						data?: { b64_json?: string }[]
					}
					const b64 = payload.data?.[0]?.b64_json
					if (!b64) {
						return {
							error: {
								code: 'unknown' as never,
								message: '图片生成失败：空响应',
							},
						}
					}
					return { bytes: Buffer.from(b64, 'base64') }
				}

				const ctx = {
					styleId: style.id,
					store,
					signal: new AbortController().signal,
					vision,
					render,
					progress: () => {},
					recordUsage: { text() {}, image() {} },
				}

				if (scenario === 'runner-edited') {
					await store.update(style.id, (draft) => {
						const heroine = draft.references[0]
						heroine.assetType = 'cg'
						heroine.tags = { gender: 'female', age: 'adult' }
						heroine.color = 'mono'
						heroine.classificationEdited = true
					})
				}

				await runClassify(ctx)
				await runDescribe(ctx)
				await runSamples(ctx)
				const recorded = await store.get(style.id)
				assert.equal(recorded.steps.describe.state, 'done')
				assert.equal(recorded.steps.samples.state, 'done')
				assert.ok(recorded.generatedDescription.length > 0)

				if (scenario === 'trial-commands') {
					const dataDir = join(scratch, 'trial-cmd')
					const config = createConfigStore(dataDir, createTestCipher(), true)
					await config.update({
						models: {
							visual: {
								baseUrl: connection.baseUrl,
								apiKey: connection.apiKey,
								model: vision.model,
								format: 'openai-completions',
								compat: 'auto',
								contextWindow: 100_000,
								inheritFast: false,
							},
						},
					})
					const registry = createRegistry()
					registerStyleLibraryCommands(registry, {
						dataDir,
						config,
						publish: () => {},
						strictReplayOptions: () => undefined,
					})
					const cmdStore = createStyleLibraryStore(join(dataDir, 'styles'))
					const cmdStyle = await cmdStore.create({ name: 'trial-cmd' })
					for (const key of referenceKeys) {
						await cmdStore.addReference(cmdStyle.id, {
							fileName: `${key}.png`,
							bytes: new Uint8Array(
								await referencePng(key, { mono: key === 'ink' }),
							),
						})
					}
					await cmdStore.update(cmdStyle.id, (draft) => {
						draft.generatedDescription = recorded.generatedDescription
						draft.references.forEach((ref, i) => {
							const src = recorded.references[i]
							if (src) {
								ref.assetType = src.assetType
								ref.color = src.color
								ref.tags = src.tags
								ref.cleanSprite = src.cleanSprite
								ref.figures = src.figures
								ref.classified = src.classified
							}
						})
					})
					const signal = new AbortController().signal
					await registry.run(
						'styleLibrary.composeTrialPrompt',
						{
							styleId: cmdStyle.id,
							assetType: 'sprite',
							mode: 'polish',
							prompt: '少女站在教室窗边',
							characterDescription: '黑长发，红瞳',
						},
						signal,
					)
					await registry.run(
						'styleLibrary.composeTrialPrompt',
						{
							styleId: cmdStyle.id,
							assetType: 'scene',
							mode: 'suggest',
						},
						signal,
					)
				}

				if (scenario === 'e2e') {
					assert.equal(recorded.generatedDescription, e2eGeneratedDescription)
					const dataDir = join(scratch, 'e2e-cmd')
					const config = createConfigStore(dataDir, createTestCipher(), true)
					await config.update({
						models: {
							visual: {
								baseUrl: connection.baseUrl,
								apiKey: connection.apiKey,
								model: vision.model,
								format: 'openai-completions',
								compat: 'auto',
								contextWindow: 100_000,
								inheritFast: false,
							},
							image: {
								baseUrl: connection.baseUrl,
								apiKey: connection.apiKey,
								model: imageModel,
								nativeMaxEdge: 1536,
								concurrency: 1,
								retries: 0,
								quality: 'medium',
								postProcess: 'off',
								upscaleTier: 'anime',
								family: 'seedream',
							},
						},
					})
					const registry = createRegistry()
					registerStyleLibraryCommands(registry, {
						dataDir,
						config,
						publish: () => {},
						strictReplayOptions: () => undefined,
					})
					const cmdStore = createStyleLibraryStore(join(dataDir, 'styles'))
					const cmdStyle = await cmdStore.create({
						name: 'e2e-cmd',
						userDescription: e2eUserDescription,
					})
					for (const key of runnerReferenceKeys) {
						await cmdStore.addReference(cmdStyle.id, {
							fileName: `${key}.png`,
							bytes: new Uint8Array(
								await referencePng(key, { mono: key === 'ink' }),
							),
						})
					}
					await cmdStore.update(cmdStyle.id, (draft) => {
						draft.generatedDescription = e2eEditedGeneratedDescription
						draft.references.forEach((ref, i) => {
							const src = recorded.references[i]
							if (src) {
								ref.assetType = src.assetType
								ref.color = src.color
								ref.tags = src.tags
								ref.cleanSprite = src.cleanSprite
								ref.figures = src.figures
								ref.classified = src.classified
							}
						})
						for (const sample of recorded.references.filter(
							(r) => r.origin === 'sample',
						)) {
							draft.references.push({
								...sample,
								sampleStatus: 'confirmed',
							})
						}
						draft.steps.classify = { state: 'done' }
						draft.steps.describe = { state: 'done' }
						draft.steps.samples = { state: 'done' }
					})
					// 复制 sample 文件以防 drawTrial 读 samples/。
					for (const sample of recorded.references.filter(
						(r) => r.origin === 'sample',
					)) {
						const bytes = await readFile(join(stylesDir, style.id, sample.file))
						const target = join(dataDir, 'styles', cmdStyle.id, sample.file)
						await mkdir(dirname(target), { recursive: true })
						await writeFile(target, bytes)
					}
					const signal = new AbortController().signal
					for (const desc of [
						e2eEditedGeneratedDescription,
						e2eGeneratedDescription,
					]) {
						await cmdStore.update(cmdStyle.id, (draft) => {
							draft.generatedDescription = desc
						})
						const polished = (await registry.run(
							'styleLibrary.composeTrialPrompt',
							{
								styleId: cmdStyle.id,
								assetType: 'sprite',
								mode: 'polish',
								prompt: e2eTrialInputPrompt,
							},
							signal,
						)) as { prompt: string }
						const suggested = (await registry.run(
							'styleLibrary.composeTrialPrompt',
							{
								styleId: cmdStyle.id,
								assetType: 'sprite',
								mode: 'suggest',
							},
							signal,
						)) as { prompt: string }
						for (const trialPrompt of [
							polished.prompt,
							suggested.prompt,
							e2eTrialInputPrompt,
						]) {
							await cmdStore.update(cmdStyle.id, (draft) => {
								draft.referenceMode = 'samples'
							})
							await registry.run(
								'styleLibrary.drawTrial',
								{
									styleId: cmdStyle.id,
									assetType: 'sprite',
									prompt: trialPrompt,
								},
								signal,
							)
							await cmdStore.update(cmdStyle.id, (draft) => {
								draft.referenceMode = 'originals'
							})
							await registry.run(
								'styleLibrary.drawTrial',
								{
									styleId: cmdStyle.id,
									assetType: 'sprite',
									prompt: trialPrompt,
								},
								signal,
							)
						}
					}
				}
			} finally {
				globalThis.fetch = previousFetch
			}
		}

		await delay(500)
		const rows = (await readFile(join(directory, 'cassette.jsonl'), 'utf8'))
			.split('\n')
			.filter(Boolean)
		console.log(`cassette: ${rows.length} rows`)
	} finally {
		await rm(scratch, { recursive: true, force: true })
	}
}

main().catch((error) => {
	console.error(error)
	process.exit(1)
})
