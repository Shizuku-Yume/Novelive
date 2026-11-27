import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { Project } from '../../packages/creator/src/project'
import { formatVersion } from '../../packages/format/src/model'

test('Project.open works when series references volumes without files (create contract)', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'novelive-open-check-'))
	try {
		const root = join(directory, 'project')
		{
			using _project = await Project.create(root, {
				formatVersion,
				seriesId: 'synthetic',
				title: 'Paper sea',
				volumeIds: ['v1', 'v2'],
			})
		}
		// No volume.json/work.json exist for v1/v2 — open must not throw.
		using project = await Project.open(root)
		const series = await project.read(
			(await import('../../packages/format/src/model')).projectFiles.series,
		)
		expect(series.volumeIds).toEqual(['v1', 'v2'])
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
})
