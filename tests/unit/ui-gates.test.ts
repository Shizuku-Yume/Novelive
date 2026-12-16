import { spawnSync } from 'node:child_process'
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const root = fileURLToPath(new URL('../../', import.meta.url))
const scriptUrl = new URL(
	'../../scripts/check-ui-components.mjs',
	import.meta.url,
)
const {
	kitUsageViolations,
}: {
	kitUsageViolations(
		src: string,
	): { rule: string; file: string; line: number; message: string }[]
} = await import(scriptUrl.href)

it('counts mounted JSX through routes, alias imports and composed kit children, not gallery or dormant code', ({
	onTestFinished,
}) => {
	const src = mkdtempSync(join(tmpdir(), 'novelive-kit-usage-'))
	onTestFinished(() => rmSync(src, { recursive: true, force: true }))
	const files = {
		'main.tsx': `import { routes } from './routes'
const Screen = routes[0].Component
mount(<Screen />)`,
		'routes.ts': `import { Studio } from './features/studio'
import { Gallery } from './dev/Gallery'
export const routes = [{Component: Studio}, {Component: Gallery}]`,
		'features/studio/index.ts': "export { Studio } from './Studio'",
		'features/studio/Studio.tsx': `import { Panel as Surface, ImportedOnly, TypeOnly } from '../../kit'
import { useCaption } from '../../hooks/caption'
type Caption = typeof TypeOnly
function Page() { return <span /> }
export function Studio() { return <Surface><Page />{useCaption()}</Surface> }`,
		'hooks/caption.tsx': `import { Caption, Orphan } from '../kit'
export function useCaption() { return <Caption /> }
export function unused() { return <Orphan /> }`,
		'dev/Gallery.tsx': `import { Demo } from '../kit'
export function Gallery() { return <Demo /> }`,
		'kit/index.ts': "export * from './layout'\nexport * from './content'",
		'kit/layout/index.ts': "export { Panel, Inner } from './Panel'",
		'kit/layout/Panel.tsx': `export function Inner() { return <article /> }
export function Panel({children}) { return <Inner>{children}</Inner> }`,
		'kit/content.tsx': `export const Caption = () => <span/>
export const ImportedOnly = () => <div/>
export const TypeOnly = () => <div/>
export function Page() { return <main/> }
export function Orphan() { return <span/> }
export function Demo() { return <aside/> }
export type CaptionProps = { text: string }
export const LABELS = ['hello']
export function usePresence() { return true }`,
	}
	for (const [file, contents] of Object.entries(files)) {
		const target = join(src, file)
		mkdirSync(dirname(target), { recursive: true })
		writeFileSync(target, contents)
	}
	const violations = kitUsageViolations(src)
	expect(violations.map(({ file, line, rule }) => [file, line, rule])).toEqual(
		[2, 3, 4, 5, 6].map((line) => [
			'packages/ui/src/kit/content.tsx',
			line,
			'novelive/unused-kit-primitive',
		]),
	)
	for (const [i, name] of [
		'ImportedOnly',
		'TypeOnly',
		'Page',
		'Orphan',
		'Demo',
	].entries()) {
		expect(violations[i].message).toContain(`"${name}"`)
	}
	writeFileSync(
		join(src, 'features/studio/Studio.tsx'),
		`import {Panel, Caption, ImportedOnly, TypeOnly, Page, Orphan, Demo} from '../../kit'
export function Studio() {
return <Panel><Caption/><ImportedOnly/><TypeOnly/><Page/><Orphan/><Demo/></Panel>
}`,
	)
	expect(kitUsageViolations(src)).toEqual([])
})

it('rejects a Biome warning even when there are no formatter or lint errors', ({
	onTestFinished,
}) => {
	const cwd = mkdtempSync(join(tmpdir(), 'novelive-lint-'))
	onTestFinished(() => rmSync(cwd, { recursive: true, force: true }))
	writeFileSync(
		join(cwd, 'warning.ts'),
		'export function f(unused: number) {\n\treturn 1;\n}\n',
	)
	const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
	const [command, ...args] = manifest.scripts.lint.split(' && ')[0].split(' ')
	expect(command).toBe('biome')
	const biome = createRequire(import.meta.url).resolve(
		'@biomejs/biome/bin/biome',
	)
	const cli = spawnSync(
		process.execPath,
		[biome, ...args, '--reporter=json', 'warning.ts'],
		{ cwd, encoding: 'utf8' },
	)
	expect(cli.error).toBeUndefined()
	expect(JSON.parse(cli.stdout).summary).toMatchObject({
		warnings: 1,
		errors: 0,
	})
	expect(cli.status).toBe(1)
})

it('fails the design CLI and prints the offending line instead of consuming an allowance', ({
	onTestFinished,
}) => {
	const cwd = mkdtempSync(join(tmpdir(), 'novelive-design-'))
	onTestFinished(() => rmSync(cwd, { recursive: true, force: true }))
	const file = join(cwd, 'Screen.tsx')
	writeFileSync(
		file,
		'export const Screen = () => (\n  <button>Submit</button>\n)\n',
	)
	const cli = spawnSync(process.execPath, [fileURLToPath(scriptUrl), file], {
		cwd,
		encoding: 'utf8',
	})
	expect(cli.error).toBeUndefined()
	expect(cli.status).toBe(1)
	expect(cli.stderr).toContain('Screen.tsx:2:4: novelive/no-native-ui-control')
})
