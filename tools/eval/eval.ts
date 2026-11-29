/**
 * `pnpm eval` entry point: dispatches to the run driver, the comparison
 * tool, or the merge tool. The subcommand implementations own their
 * argument parsing; this file only routes.
 *
 *   pnpm eval run --label L --out DIR …
 *   pnpm eval compare <baseline-dir> <candidate-dir> [--out DIR]
 *   pnpm eval merge --label L --out DIR <partDir>…
 */
import { spawnSync } from 'node:child_process'

const commands: Record<string, string> = {
	run: new URL('./run.ts', import.meta.url).pathname,
	compare: new URL('./compare.ts', import.meta.url).pathname,
	merge: new URL('./merge.ts', import.meta.url).pathname,
}

const [subcommand, ...rest] = process.argv.slice(2)
const usageText =
	`Usage: pnpm eval <${Object.keys(commands).join('|')}> [args…]\n\n` +
	'  run      drive the real-model eval pipeline over the sample books\n' +
	'  compare  diff two eval run directories and write compare.json/md\n' +
	'  merge    combine per-sample run directories into one report'
if (subcommand === '--help' || subcommand === '-h') {
	console.log(usageText)
	process.exit(0)
}
const target = subcommand ? commands[subcommand] : undefined
if (!target) {
	console.error(usageText)
	process.exit(1)
}

const tsx = new URL('../../node_modules/.bin/tsx', import.meta.url).pathname
const result = spawnSync(tsx, [target, ...rest], {
	stdio: 'inherit',
	env: process.env,
})
if (result.error) throw result.error
if (result.signal) {
	console.error(`eval ${subcommand} terminated by ${result.signal}`)
	process.exit(1)
}
process.exit(result.status ?? 1)
