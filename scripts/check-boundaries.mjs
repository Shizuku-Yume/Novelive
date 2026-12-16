import { existsSync, globSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import ts from 'typescript'

const MAX_FILE_LINES = 1500
const SOURCE = /\.[mc]?[jt]sx?$/
const EXTENSION = /\.(?:d\.)?[mc]?[jt]sx?$/
const PACKAGE_OUTPUTS = new Set([
	'node_modules',
	'dist',
	'out',
	'.git',
	'.turbo',
	'coverage',
])
const FORBIDDEN_RAW_CONTRACT_FIELDS = new Set([
	'rawJson',
	'rawPayload',
	'raw_json',
	'raw_payload',
])
const PACKAGE_DAG_FORBIDDEN = new Map([
	[
		'@novelive/format',
		new Set([
			'@novelive/player',
			'@novelive/creator',
			'@novelive/ui',
			'@novelive/desktop',
		]),
	],
	[
		'@novelive/player',
		new Set(['@novelive/creator', '@novelive/ui', '@novelive/desktop']),
	],
	[
		'@novelive/creator',
		new Set(['@novelive/player', '@novelive/ui', '@novelive/desktop']),
	],
	['@novelive/ui', new Set(['@novelive/desktop'])],
])
const DEPENDENCY_FIELDS = new Set([
	'dependencies',
	'devDependencies',
	'peerDependencies',
	'optionalDependencies',
])

// Upper layers may import lower ones. Contract is a leaf shared by all five.
const CREATOR_LAYERS = [
	'contract',
	'infra',
	'domain',
	'agent-runtime',
	'crew',
	'app',
]
const CREATOR_DIRECTORIES = new Map([
	...CREATOR_LAYERS.map((name) => [name, name]),
	['config', 'infra'],
	['models', 'infra'],
	['replay', 'infra'],
	['bible', 'domain'],
	['editor', 'domain'],
	['project', 'domain'],
	['share', 'domain'],
	['usage', 'domain'],
	['events', 'app'],
	['host-runtime', 'app'],
	['import', 'app'],
	['style-library', 'app'],
])
const CREATOR_FILES = new Map([
	['cache-copy.ts', 'infra'],
	['cache-sweep.ts', 'infra'],
	['containment.ts', 'infra'],
	['fs-error.ts', 'infra'],
	['style-reference-ranking.ts', 'domain'],
	['entry.ts', 'app'],
	['registry.ts', 'app'],
])
const UI_LAYERS = ['styles', 'kit', 'features', 'shell']

function getLine(source, node) {
	return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
}

// Type imports and dynamic imports are edges too. Computed specifiers do
// not describe a concrete edge and are not an independent policy violation.
export function moduleSpecifier(node) {
	let value
	if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
		value = node.moduleSpecifier
	} else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
		value = node.argument.literal
	} else if (
		ts.isImportEqualsDeclaration(node) &&
		ts.isExternalModuleReference(node.moduleReference)
	) {
		value = node.moduleReference.expression
	} else if (
		ts.isCallExpression(node) &&
		(node.expression.kind === ts.SyntaxKind.ImportKeyword ||
			(ts.isIdentifier(node.expression) && node.expression.text === 'require'))
	) {
		value = node.arguments[0]
		while (value && ts.isParenthesizedExpression(value))
			value = value.expression
	}
	return value && ts.isStringLiteralLike(value) ? value : undefined
}

function checkManifest(file, text, name, violations) {
	const source = ts.parseJsonText(file, text)
	for (const field of source.statements[0].expression.properties) {
		if (!DEPENDENCY_FIELDS.has(field.name.text)) continue
		for (const dep of field.initializer.properties) {
			const specifier = dep.name.text
			if (PACKAGE_DAG_FORBIDDEN.get(name)?.has(specifier)) {
				violations.push({
					rule: 'package-dag',
					file,
					line: getLine(source, dep),
					specifier,
					message: `${name} must not depend on "${specifier}" in ${field.name.text}`,
				})
			}
		}
	}
}

function checkCreatorEntries(root, src, violations) {
	const entries = readdirSync(path.join(root, src), { withFileTypes: true })
	for (const entry of entries) {
		const directory = entry.isDirectory()
		if (!directory && !SOURCE.test(entry.name)) continue
		const mapping = directory ? CREATOR_DIRECTORIES : CREATOR_FILES
		if (!mapping.has(entry.name)) {
			violations.push({
				rule: 'creator-unmapped-layer',
				file: src + entry.name,
				line: 1,
				message: `Map ${entry.name} to a creator layer`,
			})
		}
	}
}

function creatorLayer(file) {
	const [top] = file.split('/')
	return CREATOR_FILES.get(file) ?? CREATOR_DIRECTORIES.get(top)
}

function capability(file) {
	const [top, sub] = file.split('/')
	if (top === 'contract' || !sub) return
	if (!CREATOR_LAYERS.includes(top)) return top
	if (file.startsWith('infra/import/parsers/')) return 'infra/import/parsers'
	if (!SOURCE.test(sub)) return `${top}/${sub}`
}

function publicIndex(file, group) {
	return file === group || file.replace(EXTENSION, '') === `${group}/index`
}

function checkCreatorImport(from, to, reject) {
	const layer = creatorLayer(from)
	const target = creatorLayer(to)
	if (layer === 'contract') {
		if (target !== 'contract')
			reject(
				'creator-contract-isolation',
				'Contract must only import its own shards, format and schema validation',
			)
		return
	}
	if (
		!target ||
		CREATOR_LAYERS.indexOf(target) > CREATOR_LAYERS.indexOf(layer)
	) {
		reject('creator-layer-dag', `${layer} must not import ${target ?? to}`)
		return
	}
	// Consumers outside agent-runtime enter through its public barrel;
	// inside, its nested capabilities have their own index files.
	const group =
		target === 'agent-runtime' && layer !== 'agent-runtime'
			? 'agent-runtime'
			: capability(to)
	if (group && group !== capability(from) && !publicIndex(to, group)) {
		reject('creator-subdomain-index', `Import ${group} through its index.ts`)
	}
}

function checkUiImport(from, to, reject) {
	const [source] = from.split('/')
	const [target, feature] = to.split('/')
	if (
		UI_LAYERS.includes(source) &&
		UI_LAYERS.indexOf(target) > UI_LAYERS.indexOf(source)
	) {
		reject('ui-layer-dag', `UI layer ${source} must not import ${target}`)
	}
	if (target === 'features' && feature) {
		const group = `features/${feature}`
		if (!from.startsWith(`${group}/`) && !publicIndex(to, group)) {
			reject('ui-feature-isolation', `Import ${group} through its public index`)
		}
	}
	if (
		(target === 'kit' || target === 'shell') &&
		source !== target &&
		!publicIndex(to, target)
	) {
		reject(
			`ui-${target}-private-import`,
			`Import ${target} through its public index`,
		)
	}
}

function checkPackageImport(name, from, specifier, creatorExports, reject) {
	const target = specifier.split('/').slice(0, 2).join('/')
	if (PACKAGE_DAG_FORBIDDEN.get(name)?.has(target)) {
		reject('package-dag', `${name} must not import ${target}`)
	} else if (name === '@novelive/creator' && from.startsWith('contract/')) {
		if (
			target !== '@novelive/format' &&
			target !== '@earendil-works/pi-schema'
		) {
			reject(
				'creator-contract-isolation',
				'Contract may only import its own shards, format and schema validation',
			)
		}
	} else if (target === '@novelive/creator') {
		if (name === '@novelive/ui' && specifier !== '@novelive/creator/contract') {
			reject('package-dag', 'UI may only import @novelive/creator/contract')
		} else if (
			name === '@novelive/desktop' &&
			!creatorExports?.[`.${specifier.slice(target.length)}`]
		) {
			reject(
				'package-dag',
				'Desktop must use an explicit creator package export',
			)
		} else if (name === '@novelive/creator') {
			reject(
				'creator-layer-dag',
				'Use relative imports within creator so that layer rules apply',
			)
		}
	}
}

function getPropertyNameText(nameNode) {
	if (ts.isIdentifier(nameNode)) return nameNode.text
	if (ts.isPrivateIdentifier(nameNode)) return nameNode.text.replace(/^#/, '')
	if (ts.isStringLiteralLike(nameNode)) return nameNode.text
	if (
		ts.isComputedPropertyName(nameNode) &&
		ts.isStringLiteralLike(nameNode.expression)
	) {
		return nameNode.expression.text
	}
	return null
}

function checkRawJsonContract(sourceFile, fileRel, violations) {
	function visit(node) {
		if (
			ts.isPropertySignature(node) ||
			ts.isPropertyDeclaration(node) ||
			ts.isPropertyAssignment(node) ||
			ts.isShorthandPropertyAssignment(node) ||
			ts.isMethodSignature(node) ||
			ts.isMethodDeclaration(node) ||
			ts.isGetAccessorDeclaration(node) ||
			ts.isSetAccessorDeclaration(node) ||
			(ts.isParameter(node) &&
				ts.isParameterPropertyDeclaration(node, node.parent))
		) {
			const propName = getPropertyNameText(node.name)
			if (propName && FORBIDDEN_RAW_CONTRACT_FIELDS.has(propName)) {
				violations.push({
					rule: 'no-raw-json-contract',
					file: fileRel,
					line: getLine(sourceFile, node),
					message: `Contract DTO must not expose raw debug field "${propName}"`,
				})
			}
		}
		ts.forEachChild(node, visit)
	}
	visit(sourceFile)
}

// A dependency is cyclic exactly when both endpoints lie in the same
// strongly connected component. Report its actual import site, not a
// sorted list of filenames that may not describe a path.
function checkCycles(graph, rule, violations) {
	const indices = new Map()
	const low = new Map()
	const stack = []
	const active = new Set()
	function visit(file) {
		indices.set(file, indices.size)
		low.set(file, indices.get(file))
		stack.push(file)
		active.add(file)
		for (const { target } of graph.get(file)) {
			if (!indices.has(target)) {
				visit(target)
				low.set(file, Math.min(low.get(file), low.get(target)))
			} else if (active.has(target)) {
				low.set(file, Math.min(low.get(file), indices.get(target)))
			}
		}
		if (low.get(file) !== indices.get(file)) return
		const group = new Set()
		do {
			const member = stack.pop()
			active.delete(member)
			group.add(member)
		} while (!group.has(file))
		for (const member of group) {
			for (const { target, line, specifier } of graph.get(member)) {
				if (group.has(target)) {
					violations.push({
						rule,
						file: member,
						line,
						specifier,
						message: `Import "${specifier}" closes a dependency cycle with ${target}`,
					})
				}
			}
		}
	}
	for (const file of graph.keys()) if (!indices.has(file)) visit(file)
}

function* sourceFiles(root, dir, src) {
	for (const entry of readdirSync(path.join(root, dir), {
		withFileTypes: true,
	})) {
		const file = `${dir}/${entry.name}`
		if (entry.isDirectory()) {
			if (!file.startsWith(src) && PACKAGE_OUTPUTS.has(entry.name)) continue
			yield* sourceFiles(root, file, src)
		} else if (SOURCE.test(file) || file.endsWith('.css')) {
			yield file
		}
	}
}

function checkWorkspace(root, workspace, creatorExports, violations) {
	const { dir, name } = workspace
	const src = `${dir}/src/`
	const creator = name === '@novelive/creator'
	const ui = name === '@novelive/ui'
	if (creator && existsSync(path.join(root, src)))
		checkCreatorEntries(root, src, violations)
	const files = [...sourceFiles(root, dir, src)]
	const graph = new Map(
		files.filter((file) => file.startsWith(src)).map((file) => [file, []]),
	)
	const resolution = { moduleResolution: ts.ModuleResolutionKind.Bundler }
	for (const file of files) {
		const absolute = path.join(root, file)
		const text = readFileSync(absolute, 'utf8')
		const inScope = (creator || ui) && file.startsWith(src)
		if (inScope) {
			const lines = text.split(/\r?\n/).length - Number(text.endsWith('\n'))
			if (lines > MAX_FILE_LINES) {
				violations.push({
					rule: 'max-file-lines',
					file,
					line: MAX_FILE_LINES + 1,
					lines,
					limit: MAX_FILE_LINES,
					message: `${lines} lines exceeds ${MAX_FILE_LINES}`,
				})
			}
		}
		if (file.endsWith('.css')) continue
		const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
		const from = path.posix.relative(src, file)
		if (/^packages\/[^/]+\/src\/contract\//.test(file))
			checkRawJsonContract(source, file, violations)
		function checkImport(literal) {
			const specifier = literal.text
			const line = getLine(source, literal)
			const reject = (rule, reason) =>
				violations.push({
					rule,
					file,
					line,
					specifier,
					message: `${reason} ("${specifier}")`,
				})
			if (!specifier.startsWith('.')) {
				checkPackageImport(name, from, specifier, creatorExports, reject)
				return
			}
			const target = path.posix.join(path.posix.dirname(file), specifier)
			if (!target.startsWith(`${dir}/`)) {
				reject(
					'no-cross-package-relative',
					'Relative import escapes its package',
				)
				return
			}
			if (!inScope) return
			// Resolve .js → .ts and directory barrels just as the project does.
			const { resolvedModule } = ts.resolveModuleName(
				specifier,
				absolute,
				resolution,
				ts.sys,
			)
			const resolved = resolvedModule
				? path
						.relative(root, resolvedModule.resolvedFileName)
						.split(path.sep)
						.join('/')
				: target
			if (graph.has(resolved))
				graph.get(file).push({ target: resolved, line, specifier })
			const to = path.posix.relative(src, resolved)
			if (creator) checkCreatorImport(from, to, reject)
			if (ui) checkUiImport(from, to, reject)
		}
		function visit(node) {
			const literal = moduleSpecifier(node)
			if (literal) checkImport(literal)
			ts.forEachChild(node, visit)
		}
		visit(source)
	}
	if (creator || ui)
		checkCycles(graph, creator ? 'creator-cycle' : 'ui-cycle', violations)
}

export function checkBoundaries({ rootDir = process.cwd() } = {}) {
	const root = path.resolve(rootDir)
	const violations = []
	const workspaces = globSync('{apps,packages}/*/package.json', { cwd: root })
		.sort()
		.map((manifest) => {
			const file = manifest.split(path.sep).join('/')
			const text = readFileSync(path.join(root, file), 'utf8')
			const { name, exports } = JSON.parse(text)
			checkManifest(file, text, name, violations)
			return { dir: path.posix.dirname(file), name, exports }
		})
	const creatorExports = workspaces.find(
		(ws) => ws.name === '@novelive/creator',
	)?.exports
	for (const workspace of workspaces)
		checkWorkspace(root, workspace, creatorExports, violations)
	return { ok: violations.length === 0, violations }
}

if (import.meta.main) {
	const { values } = parseArgs({ options: { root: { type: 'string' } } })
	const { ok, violations } = checkBoundaries({ rootDir: values.root })
	for (const { rule, file, line, message } of violations) {
		console.error(`[${rule}] ${file}:${line} ${message}`)
	}
	if (!ok) process.exitCode = 1
}
