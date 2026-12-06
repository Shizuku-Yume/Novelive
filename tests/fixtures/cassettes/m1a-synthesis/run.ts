import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { Project } from '../../../../packages/creator/src/project'
import { createReplayFetch } from '../../../../packages/creator/src/replay'
import { synthesizeVolume } from '../../../../packages/creator/src/synthesis'
import { projectFiles } from '../../../../packages/format/src/model'
import {
	chapters,
	confirmed,
	connection,
	scope,
	seed,
	visionConnection,
} from './fixture'

const [directory, step] = process.argv.slice(2)
assert.ok(directory)
const root = resolve(directory)
const strict = createReplayFetch({
	mode: 'strict',
	directory: import.meta.dirname,
	fetch: async () => {
		throw new Error('Network forbidden')
	},
})
let requests = 0
const fetch: typeof globalThis.fetch = (...args) => {
	requests++
	return strict(...args)
}
const options = { connection, visionConnection, fetch, language: 'en' }

if (step === 'cold') await seed(root)
using project = await Project.open(root)
assert.ok(step === 'cold' || step === 'resume')
const result = await synthesizeVolume(project, 'v1', chapters, options)
// A cold volume authors every unit (three cards, importance, arcs); a resume
// after a completed run reuses the journaled units whose inputs are unchanged.
assert.ok(requests > 0)
assert.equal(
	(await project.read(projectFiles.character(scope, 'ada'))).entries[0].name,
	confirmed.name,
)
assert.equal(
	(await project.read(projectFiles.glossary(scope))).entries.length,
	2,
)
assert.deepEqual(
	(await project.read(projectFiles.skeleton('v1'))).chapters,
	result.chapters,
)
console.log(
	`${step}: ${requests} replay requests; skeleton, candidates and conflicts persisted; confirmed name preserved.`,
)
