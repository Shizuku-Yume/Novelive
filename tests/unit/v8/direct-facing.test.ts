import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatVersion, projectFiles } from '@novelive/format/model'
import { expect, it, onTestFinished } from 'vitest'
import { directPrompt } from '../../../packages/creator/src/crew/workflow/steps/direct'
import { makeProject, volumeId } from '../../fixtures/crew-decisions'
import { workA as workId } from '../../fixtures/work-packages/series'

const dialogue = 'ada: 谁来了？ #aaaa\nben: 是我。 #bbbb\n'
const heading = '### 双人初次站位参考'

async function fixture() {
	const root = await mkdtemp(join(tmpdir(), 'nl-direct-facing-'))
	const project = await makeProject(join(root, 'work'), workId, 1)
	onTestFinished(async () => {
		project.close()
		await rm(root, { recursive: true, force: true })
	})
	const [chapter] = project.store.listChapters(workId)
	const file = projectFiles.scene(chapter, '12345678')
	const write = (body: string) =>
		project.writeFile(file, `scene 庭院\nsource p0001-p0001\n${body}`)
	await write(dialogue)
	const pose = (
		id: string,
		direction: 'left' | 'right' | 'front' | 'unknown',
		asymmetric?: boolean,
	) =>
		project.write(
			projectFiles.character({ level: 'work', volumeId, workId }, id),
			{
				formatVersion,
				entries: [
					{
						id,
						name: id,
						aliases: [],
						status: 'confirmed',
						costumeFacings: [
							{
								assetId: `${id}/coat/neutral`,
								contentId: `${id}-original`,
								direction,
								...(asymmetric !== undefined ? { asymmetric } : {}),
							},
						],
					},
				],
			},
		)
	function draw(
		assetId: string,
		contentId: string,
		baseAssetId?: string,
		kind: 'expression' | 'character' = baseAssetId ? 'expression' : 'character',
	) {
		const path = `media/${assetId}.png`
		project.store.upsertAsset({
			workId,
			assetId,
			kind,
			baseAssetId,
			scopeId: workId,
			scopeLevel: 'work',
			filePath: path,
			status: 'drawn',
			currentContent: { contentId, path },
			metadata: {},
		})
	}
	await pose('ada', 'right', true)
	draw('ada/coat/neutral', 'ada-original')
	draw('ben/coat/neutral', 'ben-original')
	return {
		draw,
		pose,
		write,
		prompt: (request?: string) => directPrompt(project, chapter, request),
	}
}

it('gives the director optional opposite slots from the actual base portraits on first delivery only', async () => {
	const { prompt, draw, pose, write } = await fixture()
	await pose('ben', 'left', false)
	draw('ada/coat/smile', 'different-expression', 'ada/coat/neutral')
	const first = await prompt()
	expect(first).toContain(
		'场景 12345678：ada/coat/neutral 朝右，左右不对称，可先站 left；ben/coat/neutral 朝左，左右对称，可先站 right',
	)
	expect(await prompt()).toBe(first)
	await write(`@sound rain\n@music none\n${dialogue}`)
	expect(await prompt()).toContain(heading)
	expect(await prompt('两人背对')).not.toContain(heading)
	await write(
		`@show ada/coat/smile right\n@show ben/coat/neutral left\n${dialogue}`,
	)
	const staged = await prompt()
	expect(staged).not.toContain(heading)
	expect(staged).toContain(
		'@show ada/coat/smile right\n@show ben/coat/neutral left',
	)
})

it('uses the delivered costume’s own facing even if another outfit was its identity reference', async () => {
	const { prompt, draw } = await fixture()
	draw('ada/coat/neutral', 'ada-original', 'ada/casual/neutral', 'character')
	expect(await prompt()).toContain(
		'ada/coat/neutral 朝右，左右不对称，可先站 left',
	)
})
it('does not transfer a previous image, expression or ambiguous base to the current drawing', async () => {
	const { prompt, draw, pose } = await fixture()
	draw('ada/coat/neutral', 'redrawn')
	draw('ada/coat/smile', 'ada-original', 'ada/coat/neutral')
	expect(await prompt()).not.toContain(heading)
	draw('ada/coat/neutral', 'ada-original')
	draw('ada/coat/other', 'another-base')
	expect(await prompt()).not.toContain(heading)
	await pose('ben', 'unknown')
	expect(await prompt()).not.toContain(heading)
	await pose('ben', 'front')
	const front = await prompt()
	expect(front).toContain('ben/coat/neutral 正面')
	expect(front).not.toMatch(/可先站|左右对称|左右不对称/)
})

it('does not treat a monologue, a group or a CG as a face-to-face pair', async () => {
	const { write, prompt } = await fixture()
	for (const scene of [
		'ada: 你在哪？ #aaaa\n: 朝左看。 #bbbb\n',
		`${dialogue}eve: 还有我。 #cccc\n`,
		`@cg cg-yard\n${dialogue}`,
	]) {
		await write(scene)
		expect(await prompt()).not.toContain(heading)
	}
})
