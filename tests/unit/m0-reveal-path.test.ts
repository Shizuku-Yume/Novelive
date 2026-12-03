import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { resolveRevealPath } from '../../apps/desktop/src/main/reveal'

let root: string
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'novelive-reveal-'))
})
afterEach(async () => {
	await rm(root, { recursive: true, force: true })
})

test('resolveRevealPath accepts files inside the project root', async () => {
	await mkdir(join(root, 'bible'), { recursive: true })
	await writeFile(join(root, 'bible', 'x.json'), '{}')
	expect(await resolveRevealPath(root, 'bible/x.json')).toBe(
		join(root, 'bible', 'x.json'),
	)
})

test('resolveRevealPath rejects sibling-prefix escapes (missing separator boundary)', async () => {
	// root=/tmp/xxx/proj，目标 ../proj2/secret 解析为 /tmp/xxx/proj2/secret——
	// 裸 startsWith('/tmp/xxx/proj') 会错误放行，加分隔符边界后必须拒绝。
	const sibling = join(root, 'proj')
	const escaped = join(root, 'proj2')
	await mkdir(sibling, { recursive: true })
	await mkdir(escaped, { recursive: true })
	await writeFile(join(escaped, 'secret'), 'x')
	expect(await resolveRevealPath(sibling, '../proj2/secret')).toBeUndefined()
})

test('resolveRevealPath rejects plain parent traversal', async () => {
	await mkdir(join(root, 'proj'), { recursive: true })
	expect(
		await resolveRevealPath(join(root, 'proj'), '../../etc/passwd'),
	).toBeUndefined()
})

test('resolveRevealPath rejects symlink escapes inside the project', async () => {
	// 工程内的符号链接指向工程外：realpath 之后越界，必须拒绝。
	const outside = join(root, 'outside')
	const inside = join(root, 'proj')
	await mkdir(outside, { recursive: true })
	await mkdir(join(inside, 'bible'), { recursive: true })
	await writeFile(join(outside, 'secret.json'), '{}')
	await symlink(
		join(outside, 'secret.json'),
		join(inside, 'bible', 'evil.json'),
	)
	expect(await resolveRevealPath(inside, 'bible/evil.json')).toBeUndefined()
	// 指向工程内的链接仍然放行。
	await writeFile(join(inside, 'bible', 'real.json'), '{}')
	await symlink(
		join(inside, 'bible', 'real.json'),
		join(inside, 'bible', 'link.json'),
	)
	expect(await resolveRevealPath(inside, 'bible/link.json')).toBe(
		join(inside, 'bible', 'real.json'),
	)
})

test('resolveRevealPath keeps working for not-yet-existing targets', async () => {
	// 目标不存在时没有链接可跳：退化为字面拼合路径，仍在边界内。
	await mkdir(join(root, 'proj'), { recursive: true })
	expect(await resolveRevealPath(join(root, 'proj'), 'bible/new.json')).toBe(
		join(root, 'proj', 'bible', 'new.json'),
	)
})
