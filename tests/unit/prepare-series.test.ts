import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { Project } from '../../packages/creator/src/project'
import * as pipeline from '../../packages/creator/src/project-pipeline'
import { prepareSeries } from '../../packages/creator/src/synthesis/incremental'
import { formatVersion, projectFiles } from '../../packages/format/src/model'
import { connection } from '../fixtures/cassettes/m1a-synthesis/fixture'

test('prepareSeries previews at most one volume ahead, preserving skipped digests and publication order', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'novelive-prepare-series-'))
	const previewed: string[] = []
	const preview = vi
		.spyOn(pipeline, 'prepareChapters')
		.mockImplementation(async (_project, volumeId) => {
			previewed.push(volumeId)
			return { chapterIds: [volumeId], previews: [], digests: [] }
		})
	const synthesize = vi
		.spyOn(pipeline, 'synthesizePreparedVolume')
		.mockImplementation(async (_project, volumeId, prepared) => ({
			...prepared,
			synthesis: {
				formatVersion,
				volumeId,
				overview: '',
				chapters: [],
				biblePatch: [],
				glossaryPatch: [],
				conflicts: [],
				glossaryConflicts: [],
			},
		}))
	try {
		const volumeIds = ['v1', 'v2', 'v3', 'v4', 'v5']
		using project = await Project.create(join(directory, 'project'), {
			formatVersion,
			seriesId: 'series',
			title: 'Series',
			volumeIds,
		})
		for (const volumeId of volumeIds) {
			await project.write(projectFiles.volume(volumeId), {
				formatVersion,
				volumeId,
				title: volumeId,
				workIds: [],
			})
		}
		const skippedDigest = {
			formatVersion,
			volumeId: 'v2',
			summary: 'Skipped',
		} as const
		await project.write(projectFiles.digest('v2'), skippedDigest)
		const atPublication: [string, string[]][] = []
		await prepareSeries(project, {
			previewConnection: connection,
			synthesisConnection: connection,
			language: 'en',
			skipVolume: async (volumeId) => volumeId === 'v2',
			onReady: (volumeId) => {
				atPublication.push([volumeId, [...previewed]])
			},
		})
		expect(atPublication).toEqual([
			['v1', ['v1', 'v3']],
			['v3', ['v1', 'v3', 'v4']],
			['v4', ['v1', 'v3', 'v4', 'v5']],
			['v5', ['v1', 'v3', 'v4', 'v5']],
		])
		expect(
			synthesize.mock.calls.map(
				([, , , { previousDigests }]) => previousDigests,
			),
		).toEqual([[], [skippedDigest], [skippedDigest], [skippedDigest]])
	} finally {
		synthesize.mockRestore()
		preview.mockRestore()
		await rm(directory, { recursive: true, force: true })
	}
})
