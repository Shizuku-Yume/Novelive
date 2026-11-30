import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { Project } from '../../packages/creator/src/project'
import { seed } from '../fixtures/project-schema/seed'

let directory: string
let root: string
let outside: string
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), 'novelive-project-containment-'))
	root = join(directory, 'project')
	outside = join(directory, 'outside')
	await mkdir(outside)
	await writeFile(join(outside, 'secret.txt'), 'outside-bytes')
	await seed(root)
})
afterEach(async () => {
	await rm(directory, { recursive: true, force: true })
})

test('rejects reads through a symlinked file that escapes the project', async () => {
	using project = await Project.open(root)
	await symlink(
		join(outside, 'secret.txt'),
		join(root, 'source', 'chapters', 'escape.txt'),
	)
	await expect(project.readFile('source/chapters/escape.txt')).rejects.toThrow(
		/escapes the project directory/,
	)
})

test('rejects reads through a symlinked directory that escapes the project', async () => {
	using project = await Project.open(root)
	await symlink(outside, join(root, 'source', 'linked'))
	await expect(project.readFile('source/linked/secret.txt')).rejects.toThrow(
		/escapes the project directory/,
	)
})

test('rejects writes through a symlinked directory that escapes the project', async () => {
	using project = await Project.open(root)
	await symlink(outside, join(root, 'source', 'linked'))
	await expect(
		project.writeFile('source/linked/injected.txt', 'injected'),
	).rejects.toThrow(/escapes the project directory/)
})

test('reads and writes normal inside-project paths', async () => {
	using project = await Project.open(root)
	await project.writeFile('notes/memo.txt', 'inside')
	expect((await project.readFile('notes/memo.txt')).toString('utf8')).toBe(
		'inside',
	)
	expect(
		(await project.readFile('source/chapters/ch1.txt')).toString('utf8'),
	).toContain('她推开了门。')
})

test('writes to not-yet-existing nested directories inside the project', async () => {
	using project = await Project.open(root)
	await project.writeFile('deeply/nested/dir/file.txt', 'created')
	expect(
		(await project.readFile('deeply/nested/dir/file.txt')).toString('utf8'),
	).toBe('created')
})
