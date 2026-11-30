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

test('rejects reads through a dangling symlink that points outside the project', async () => {
	using project = await Project.open(root)
	// The link target does not exist: realpath reports ENOENT for the link
	// itself, so containment must inspect the link rather than treat it as a
	// missing component.
	await symlink(
		join(outside, 'missing-target'),
		join(root, 'source', 'dangling'),
	)
	await expect(project.readFile('source/dangling/secret.txt')).rejects.toThrow(
		/escapes the project directory/,
	)
})

test('rejects writes through a dangling symlink that points outside the project', async () => {
	using project = await Project.open(root)
	await symlink(
		join(outside, 'missing-target'),
		join(root, 'source', 'dangling'),
	)
	await expect(
		project.writeFile('source/dangling/injected.txt', 'injected'),
	).rejects.toThrow(/escapes the project directory/)
})

test('rejects a relative dangling symlink escaping through parent segments', async () => {
	using project = await Project.open(root)
	// Relative targets resolve against the link's parent directory; this one
	// climbs out of the project root.
	await symlink('../../../outside/missing', join(root, 'source', 'climbing'))
	await expect(
		project.writeFile('source/climbing/injected.txt', 'injected'),
	).rejects.toThrow(/escapes the project directory/)
})

test('rejects symlink loops entered through a missing descendant', async () => {
	using project = await Project.open(root)
	// loop-a ↔ loop-b: realpath of a missing path through them reports ENOENT
	// rather than ELOOP, so containment must detect the cycle itself.
	await symlink('loop-b', join(root, 'source', 'loop-a'))
	await symlink('loop-a', join(root, 'source', 'loop-b'))
	await expect(
		project.readFile('source/loop-a/missing/file.txt'),
	).rejects.toThrow(/escapes the project directory/)
})

test('an inside-project dangling symlink does not trip containment', async () => {
	using project = await Project.open(root)
	// A dangling link whose target is inside the project is walked like any
	// other path. The write itself cannot land (the target does not exist, so
	// the filesystem reports ENOENT/ENOTDIR); the assertion is that the
	// failure is the filesystem's, not a containment rejection.
	await symlink('../inside-missing', join(root, 'source', 'inner-dangling'))
	await expect(
		project.writeFile('source/inner-dangling/file.txt', 'inside'),
	).rejects.toThrow(/ENOENT|ENOTDIR/)
})
