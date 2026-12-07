import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
	imageSize,
	resolveImageCapabilities,
} from '../../../../packages/creator/src/models/image'
import { createReplayFetch } from '../../../../packages/creator/src/replay'
import { runClassify } from '../../../../packages/creator/src/style-library/analysis/classify'
import { runDescribe } from '../../../../packages/creator/src/style-library/analysis/describe'
import { runSamples } from '../../../../packages/creator/src/style-library/analysis/samples'
import { runTrial } from '../../../../packages/creator/src/style-library/analysis/trial'
import { createStyleLibraryStore } from '../../../../packages/creator/src/style-library/store'
import {
	connection,
	directory,
	e2eEditedGeneratedDescription,
	e2eGeneratedDescription,
	e2eUserDescription,
	imageModel,
	referenceKeys,
	runnerReferenceKeys,
} from './fixture'
import { referencePng } from './images'
import { syntheticProvider, visionFor } from './provider'

/**
 * Cassette author entry: drives the real analysis step implementations
 * against the scripted provider in record mode. Every byte the pipeline
 * writes is synthetic; the cassette never sees a provider. Regenerate from
 * the repository root:
 *
 *   pnpm exec tsx tests/fixtures/cassettes/style-library/author.ts
 *
 * What gets recorded, per scenario (model id varied per scenario so replay
 * keys never collide across scenarios):
 *  - happy:   full four-step run over heroine/hero/rival/ink.
 *  - edited:  same uploads; classify runs once (the test re-runs it after a
 *             user edit — the rerun only classifies un-edited references,
 *             which are byte-identical repeats served by cursor position).
 *  - failing: describe answers the banned word once, then clean on retry.
 *  - runner-full: the runner orchestration set (runnerReferenceKeys — scene
 *             and cg originals join the sprites) so every sample slot type
 *             has usable originals and the ten-slot sample plan records.
 *             The runner tests replay these rows through the real
 *             startAnalysis/stopAnalysis/resumeAnalysis chain; repeated
 *             identical requests replay in recorded cursor order.
 *  - resume:  same uploads as happy; the test aborts mid-run and resumes —
 *             repeated identical requests replay in recorded cursor order.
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

		for (const scenario of [
			'happy',
			'edited',
			'failing',
			'runner-full',
			'runner-edited',
			'e2e',
		] as const) {
			const stylesDir = join(scratch, scenario, 'styles')
			const store = createStyleLibraryStore(stylesDir)
			// The e2e scenario creates the style with the user description the
			// spec types into the create dialog: the describe request embeds it,
			// so its rows differ from the unit-test scenarios and must be
			// recorded with exactly this text.
			const style = await store.create({
				name: `作者-${scenario}`,
				...(scenario === 'e2e' ? { userDescription: e2eUserDescription } : {}),
			})
			const keys =
				scenario === 'runner-full' ||
				scenario === 'runner-edited' ||
				scenario === 'e2e'
					? runnerReferenceKeys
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
				// 图片渲染句柄：与 commands.ts 的工厂同协议（prompt/refs/size/
				// transparent → { bytes } | { error }），底层走同一个 replay
				// fetch——样本/试画的图像请求因此进同一盒式磁带，回放键由
				// 请求内容（提示词 + 参考图字节散列）派生。
				const render = async (
					prompt: string,
					refs: readonly Buffer[],
					size: { width: number; height: number },
					transparent: boolean,
				) => {
					// JSON 请求体（seedream 协议的 data-url 参考图同形状）：
					// 录制身份按规范化 JSON 派生，回放键稳定覆盖提示词与
					// 参考图字节——multipart 边界在重放的 Request 重建中
					// 丢失，formData 解析不出边界，不能用表单协议录制。
					// e2e 场景按生产 wire 形状录制：真正的 imageRenderer 在
					// seedream 协议下除了作者的字段外还发 watermark:false 与
					// response_format:'b64_json'，且端点是 /images/generations
					// 而不是 /images/edits（生成端点）——回放键覆盖路径与规范化
					// 请求体，字段或路径不符都匹配不上 Electron 里的真实客户端。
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
					if (!response.ok)
						return {
							error: {
								code: 'unknown' as never,
								message: `图片生成失败：HTTP ${response.status}`,
							},
						}
					const payload = (await response.json()) as {
						data?: { b64_json?: string }[]
					}
					const b64 = payload.data?.[0]?.b64_json
					if (!b64)
						return {
							error: {
								code: 'unknown' as never,
								message: '图片生成失败：空响应',
							},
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
					// The picking test applies the user edit before analysis starts:
					// heroine becomes a mono cg (classificationEdited pins it against
					// the classify rerun, and mono never enters style references).
					// Recording with the edit in place captures the exact describe
					// image set and sample reference picks the test produces.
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
				await runTrial(ctx)
				let recorded = await store.get(style.id)
				assert.equal(recorded.steps.classify.state, 'done')
				assert.equal(recorded.steps.describe.state, 'done')
				assert.equal(recorded.steps.samples.state, 'done')
				assert.equal(recorded.steps.trial.state, 'done')
				assert.ok(recorded.generatedDescription.length > 0)
				assert.equal(recorded.trials.length, 1)
				if (scenario === 'e2e') {
					// The spec redraws the trial after editing the generated
					// description on the detail page: the exact edited text is a
					// shared constant, and the redraw draws the v2 pair with it.
					// Recording it here captures the two v2 image rows; the v1
					// rows above double as the analysis-run rows.
					assert.equal(
						recorded.generatedDescription,
						e2eGeneratedDescription,
						'scripted describe must land the clean eight items verbatim',
					)
					await store.update(style.id, (draft) => {
						draft.generatedDescription = e2eEditedGeneratedDescription
					})
					await runTrial(ctx)
					recorded = await store.get(style.id)
					assert.equal(recorded.trials.length, 2)
				}
				assert.equal(recorded.trials.length, scenario === 'e2e' ? 2 : 1)
			} finally {
				globalThis.fetch = previousFetch
			}
		}

		// Let lazy cassette writes land, then report coverage.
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
