import { globSync, readFileSync } from 'node:fs'
import path from 'node:path'
import stylelint from 'stylelint'
import ts from 'typescript'
import { moduleSpecifier } from './check-boundaries.mjs'
import {
	LAYOUT_DIMENSION_PROP_RE,
	literalLayoutDimension,
} from './stylelint-design-guard.mjs'

const root = path.resolve(import.meta.dirname, '..')
const uiRoot = 'packages/ui/src'
const nativeControls = new Set(['button', 'input', 'select', 'textarea'])
const inlineStyleProperty =
	/^(?:(?:scroll-?)?(?:margin|padding)\w*(?:-[a-z]+)*|(?:row-?|column-?|grid(?:-?row|-?column)?-?)?gap|inset[\w-]*|top|right|bottom|left|font-?size|color|background[\w-]*|border[\w-]*|outline[\w-]*|(?:box|text)-?shadow|fill|stroke|\w+-?color)$/i

function unwrap(value) {
	while (
		ts.isParenthesizedExpression(value) ||
		ts.isAsExpression(value) ||
		ts.isSatisfiesExpression(value) ||
		ts.isNonNullExpression(value)
	) {
		value = value.expression
	}
	return value
}

function attributeValue(attribute) {
	const value = attribute.initializer
	return value && ts.isJsxExpression(value) ? value.expression : value
}

function isHiddenFileInput(attributes) {
	let hidden = false
	let file = false
	for (const prop of attributes) {
		if (ts.isJsxSpreadAttribute(prop)) {
			hidden = false
			file = false
			continue
		}
		const name = prop.name.getText()
		const initializer = attributeValue(prop)
		const value = initializer && unwrap(initializer)
		if (name === 'type') {
			file = Boolean(
				value &&
					ts.isStringLiteralLike(value) &&
					value.text.toLowerCase() === 'file',
			)
		} else if (name === 'hidden') {
			hidden =
				!prop.initializer ||
				value?.kind === ts.SyntaxKind.TrueKeyword ||
				Boolean(
					value &&
						ts.isStringLiteralLike(value) &&
						value.text &&
						value.text.toLowerCase() !== 'until-found',
				)
		}
	}
	return file && hidden
}

const compilerOptions = {
	module: ts.ModuleKind.ESNext,
	moduleResolution: ts.ModuleResolutionKind.Bundler,
	jsx: ts.JsxEmit.Preserve,
	allowJs: true,
	noLib: true,
	noResolve: true,
	types: [],
}

function reference(checker, node) {
	return ts.isShorthandPropertyAssignment(node.parent)
		? checker.getShorthandAssignmentValueSymbol(node.parent)
		: checker.getSymbolAtLocation(node)
}

// Let TypeScript resolve lexical scope, including shadowed names. Only
// same-file const initializers are static; a destructuring default is
// evidence for a fixed dimension, not proof that a DOM style is safe.
function bindingOf(node, checker) {
	const declaration = reference(checker, node)?.valueDeclaration
	if (!declaration) return
	if (ts.isBindingElement(declaration)) return declaration
	if (
		ts.isVariableDeclaration(declaration) &&
		ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const
	) {
		return declaration.initializer
	}
}

function isHarmlessLiteral(value) {
	return (
		value.kind === ts.SyntaxKind.NullKeyword ||
		value.kind === ts.SyntaxKind.FalseKeyword ||
		value.kind === ts.SyntaxKind.TrueKeyword ||
		(ts.isIdentifier(value) && value.text === 'undefined')
	)
}

function isResolvableExpression(value) {
	return (
		ts.isObjectLiteralExpression(value) ||
		ts.isConditionalExpression(value) ||
		ts.isBinaryExpression(value) ||
		ts.isIdentifier(value)
	)
}

function propertyValue(property) {
	if (ts.isPropertyAssignment(property)) return property.initializer
	if (ts.isShorthandPropertyAssignment(property)) return property.name
}

// Trace literal sizes, not arbitrary runtime geometry. Reuse the CSS parser
// for tokens, percentages, calc(), minmax(), etc. Measurements such as
// rect.width or the scrollbar's geom.height are deliberately not evaluated.
function fixedStyleValue(expression, checker, dimension, seen = new Set()) {
	if (!expression) return false
	const value = unwrap(expression)
	if (seen.has(value)) return false
	seen.add(value)
	const fixed = (node) => fixedStyleValue(node, checker, dimension, seen)
	if (ts.isNumericLiteral(value) || ts.isStringLiteralLike(value)) {
		return dimension
			? Boolean(literalLayoutDimension(value.text))
			: !/^var\(.*\)$/.test(value.text)
	}
	if (ts.isPrefixUnaryExpression(value)) return fixed(value.operand)
	if (ts.isConditionalExpression(value)) {
		return fixed(value.whenTrue) || fixed(value.whenFalse)
	}
	if (ts.isBinaryExpression(value)) {
		switch (value.operatorToken.kind) {
			case ts.SyntaxKind.AmpersandAmpersandToken:
				return fixed(value.right)
			case ts.SyntaxKind.BarBarToken:
			case ts.SyntaxKind.QuestionQuestionToken:
				return fixed(value.left) || fixed(value.right)
		}
	}
	if (ts.isIdentifier(value)) {
		const binding = bindingOf(value, checker)
		if (!binding) return false
		if (ts.isBindingElement(binding))
			return dimension && fixed(binding.initializer)
		return fixed(binding)
	}
	if (
		ts.isPropertyAccessExpression(value) &&
		ts.isIdentifier(value.expression)
	) {
		const binding = bindingOf(value.expression, checker)
		if (!binding) return false
		let object = unwrap(binding)
		// A retained props snapshot preserves its fields for the exit transition.
		if (
			ts.isCallExpression(object) &&
			ts.isIdentifier(object.expression) &&
			object.expression.text === 'useRetained' &&
			object.arguments.length
		) {
			object = unwrap(object.arguments[0])
		}
		if (ts.isObjectLiteralExpression(object)) {
			const prop = object.properties.find(
				(p) => p.name?.text === value.name.text,
			)
			return prop && fixed(propertyValue(prop))
		}
	}
	return false
}

const offsetProperty = /^(?:inset[\w-]*|top|right|bottom|left)$/i
const sizingComponent = /^(?:Modal|Dialog|Drawer|Details|Skeleton)$/
const isDimension = (name) =>
	LAYOUT_DIMENSION_PROP_RE.test(
		name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`),
	)

const unverifiableStyleMessage =
	'Cannot verify the inline "style" expression; move it to a stylesheet'

// Check properties written in a JSX style expression without evaluating
// application code. `report` receives a node and a message for every forbidden
// property, and — when `strict` (DOM elements, whose style is always CSS) — for
// every part of the expression that cannot be proven free of forbidden
// properties. Component `style` props may carry domain objects, so their
// unverifiable expressions are not reported.
function styleProperties(expression, context, seen = new Set()) {
	const { checker, strict, report, kit } = context
	const value = unwrap(expression)
	if (isHarmlessLiteral(value)) return
	if (ts.isObjectLiteralExpression(value)) {
		for (const property of value.properties) {
			if (ts.isSpreadAssignment(property)) {
				styleProperties(property.expression, context, seen)
				continue
			}
			const propName = property.name
			if (!propName) continue
			const computed = ts.isComputedPropertyName(propName)
			const name = computed ? unwrap(propName.expression) : propName
			if (
				ts.isStringLiteralLike(name) ||
				ts.isNumericLiteral(name) ||
				(ts.isIdentifier(name) && !computed)
			) {
				const dimension = isDimension(name.text)
				const fixedOnly = dimension || kit || offsetProperty.test(name.text)
				if (
					(dimension || inlineStyleProperty.test(name.text)) &&
					(!fixedOnly ||
						fixedStyleValue(propertyValue(property), checker, dimension))
				) {
					report(name, `Move inline "${name.text}" styling to a stylesheet`)
				}
			} else if (strict) {
				report(propName, unverifiableStyleMessage)
			}
		}
	} else if (ts.isConditionalExpression(value)) {
		styleProperties(value.whenTrue, context, seen)
		styleProperties(value.whenFalse, context, seen)
	} else if (ts.isBinaryExpression(value)) {
		switch (value.operatorToken.kind) {
			case ts.SyntaxKind.AmpersandAmpersandToken:
				styleProperties(value.right, context, seen)
				break
			case ts.SyntaxKind.BarBarToken:
			case ts.SyntaxKind.QuestionQuestionToken:
				styleProperties(value.left, context, seen)
				styleProperties(value.right, context, seen)
				break
		}
	} else if (ts.isIdentifier(value)) {
		const binding = bindingOf(value, checker)
		if (binding && !seen.has(binding)) {
			seen.add(binding)
			const target = unwrap(binding)
			if (isHarmlessLiteral(target)) return
			if (isResolvableExpression(target)) {
				styleProperties(target, context, seen)
				return
			}
		}
		if (strict) report(value, unverifiableStyleMessage)
	} else {
		if (strict) report(value, unverifiableStyleMessage)
	}
}

// Check properties written in a JSX style expression without evaluating application code.
export function jsxViolations(file, text) {
	const host = ts.createCompilerHost(compilerOptions)
	host.readFile = (name) => (name === file ? text : undefined)
	const program = ts.createProgram([file], compilerOptions, host)
	const source = program.getSourceFile(file)
	const checker = program.getTypeChecker()
	const violations = []
	const kit = kitFile.test(file)
	const report = (node, rule, message) =>
		reportViolation(source, violations, file, node, rule, message)
	function checkStyle(expression, tag) {
		// Only DOM elements take CSSStyleDeclaration; a component's `style` prop
		// may carry a domain object, so unverifiable expressions are skipped there.
		styleProperties(expression, {
			checker,
			kit,
			strict: !kit && /^[a-z]/.test(tag),
			report: (node, message) =>
				report(node, 'novelive/no-inline-ui-style', message),
		})
	}
	function visit(node) {
		if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
			const tag = node.tagName.getText(source)
			if (
				!kit &&
				nativeControls.has(tag) &&
				!(tag === 'input' && isHiddenFileInput(node.attributes.properties))
			) {
				report(
					node.tagName,
					'novelive/no-native-ui-control',
					`Use a shared UI primitive instead of <${tag}>`,
				)
			}
		} else if (ts.isJsxAttribute(node)) {
			const name = node.name.getText(source)
			const value = attributeValue(node)
			const tag = node.parent.parent.tagName.getText(source)
			if ((name === 'style' || name === 'viewportStyle') && value) {
				checkStyle(value, tag)
			} else if (
				sizingComponent.test(tag) &&
				isDimension(name) &&
				fixedStyleValue(value, checker, true)
			) {
				report(
					node.name,
					'novelive/no-inline-ui-style',
					`Use a semantic size instead of a fixed "${name}" on <${tag}>`,
				)
			}
		} else if (ts.isJsxSpreadAttribute(node)) {
			// `<div {...{ style: {...} }}>` smuggles a style object through a spread.
			const spread = unwrap(node.expression)
			if (ts.isObjectLiteralExpression(spread)) {
				for (const property of spread.properties) {
					if (!ts.isPropertyAssignment(property)) continue
					const name = property.name
					const text =
						ts.isIdentifier(name) || ts.isStringLiteralLike(name)
							? name.text
							: undefined
					if (text === 'style' || text === 'viewportStyle') {
						checkStyle(
							property.initializer,
							node.parent.parent.tagName.getText(source),
						)
					}
				}
			}
		}
		ts.forEachChild(node, visit)
	}
	visit(source)
	return violations
}

const kitFile = /^packages\/ui\/src\/kit\/.+\.[jt]sx?$/
const CONTRACT_MODULE = '@novelive/creator/contract'
const commandTypes = new Set([
	'Command',
	'CommandInput',
	'CommandOutput',
	'CommandSpec',
	'CommandSpecMap',
	'CapabilityCommandModule',
	'MergedCommandSpecs',
	'SoftTimeoutCommand',
	'commands',
	'CONTRACT_COMMAND_MODULES',
	'composeCommandRegistry',
])

function reportViolation(source, violations, file, node, rule, message) {
	const { line, character } = source.getLineAndCharacterOfPosition(
		node.getStart(source),
	)
	violations.push({
		file,
		line: line + 1,
		column: character + 1,
		rule,
		message,
	})
}

export function kitImportViolations(file, text) {
	const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
	const violations = []
	function visit(node) {
		const literal = moduleSpecifier(node)
		if (literal?.text.startsWith('.')) {
			const target = path.posix
				.join(path.posix.dirname(file), literal.text)
				.replace(/\.[jt]sx?$/, '')
				.replace(/\/$/, '')
			if (
				target.startsWith(`${uiRoot}/kit/`) &&
				target !== `${uiRoot}/kit/index`
			) {
				reportViolation(
					source,
					violations,
					file,
					literal,
					'novelive/kit-import-only',
					`Deep import "${literal.text}" bypasses kit/index.ts`,
				)
			}
		}
		ts.forEachChild(node, visit)
	}
	visit(source)
	return violations
}

function isWindowOrGlobal(node) {
	const target = unwrap(node)
	return (
		ts.isIdentifier(target) &&
		(target.text === 'window' || target.text === 'globalThis')
	)
}

// Only pure, non-command contract types belong in presentational primitives.
export function kitIpcViolations(file, text) {
	const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
	const violations = []
	const report = (node, message) =>
		reportViolation(
			source,
			violations,
			file,
			node,
			'novelive/no-kit-ipc',
			message,
		)
	const namespaces = new Set()
	function checkName(name) {
		if (commandTypes.has(name.text) || /Commands?$/.test(name.text)) {
			report(name, `Kit must not import contract command "${name.text}"`)
		}
	}
	function checkContract(node) {
		const reason =
			'Kit may only import non-command types from the creator contract'
		if (ts.isImportTypeNode(node) && node.qualifier) {
			checkName(node.qualifier)
			return
		}
		const clause = ts.isImportDeclaration(node) ? node.importClause : node
		const bindings = ts.isImportDeclaration(node)
			? clause?.namedBindings
			: node.exportClause
		if (clause?.isTypeOnly && bindings && ts.isNamespaceImport(bindings)) {
			namespaces.add(bindings.name.text)
			return
		}
		if (!bindings?.elements?.length || clause.name) {
			report(node, reason)
			return
		}
		for (const item of bindings.elements) {
			if (clause.isTypeOnly || item.isTypeOnly)
				checkName(item.propertyName ?? item.name)
			else report(item, reason)
		}
	}

	function visit(node) {
		if (moduleSpecifier(node)?.text === CONTRACT_MODULE) {
			checkContract(node)
		} else if (ts.isQualifiedName(node) && namespaces.has(node.left.text)) {
			checkName(node.right)
		} else if (
			(ts.isPropertyAccessExpression(node) &&
				node.name.text === 'novelive' &&
				isWindowOrGlobal(node.expression)) ||
			(ts.isElementAccessExpression(node) &&
				isWindowOrGlobal(node.expression) &&
				ts.isStringLiteralLike(node.argumentExpression) &&
				node.argumentExpression.text === 'novelive')
		) {
			report(
				node,
				'Kit must not access window.novelive / globalThis.novelive; pass data and callbacks through props',
			)
		}
		ts.forEachChild(node, visit)
	}
	visit(source)
	return violations
}

// Start at the mounted UI, not all files importing the kit. Follow runtime
// references through route entries, barrels, hooks and composed primitives.
// Only JSX tags count: an unused import, a type or a namesake is not a screen.
export function kitUsageViolations(src = path.join(root, uiRoot)) {
	const names = globSync('**/*.{ts,tsx}', {
		cwd: src,
		exclude: ['dev/**'],
	}).map((file) => path.join(src, file))
	const program = ts.createProgram(names, compilerOptions)
	const checker = program.getTypeChecker()
	const entry = program.getSourceFile(path.join(src, 'main.tsx'))
	const kit = program.getSourceFile(path.join(src, 'kit/index.ts'))
	const rendered = new Set()
	const seen = new Set()
	const pending = []
	function resolve(symbol) {
		return symbol && symbol.flags & ts.SymbolFlags.Alias
			? checker.getAliasedSymbol(symbol)
			: symbol
	}
	function visit(node) {
		if (ts.isTypeNode(node)) return
		if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
			rendered.add(resolve(checker.getSymbolAtLocation(node.tagName)))
		}
		if (ts.isIdentifier(node)) {
			const symbol = reference(checker, node)
			const declaration = resolve(symbol)?.valueDeclaration
			if (
				declaration &&
				!seen.has(declaration) &&
				(ts.isVariableDeclaration(declaration) ||
					ts.isFunctionDeclaration(declaration))
			) {
				seen.add(declaration)
				pending.push(declaration)
			}
		}
		ts.forEachChild(node, visit)
	}
	for (const statement of entry.statements) {
		if (ts.isExpressionStatement(statement) || ts.isIfStatement(statement))
			visit(statement)
	}
	while (pending.length) visit(pending.pop())
	const violations = []
	for (const exported of checker.getExportsOfModule(
		checker.getSymbolAtLocation(kit),
	)) {
		const component = resolve(exported)
		if (
			!/^[A-Z].*[a-z]/.test(exported.name) ||
			!(component.flags & ts.SymbolFlags.Value) ||
			rendered.has(component)
		)
			continue
		const declaration = component.valueDeclaration
		const source = declaration.getSourceFile()
		const file = path.posix.join(
			uiRoot,
			path.relative(src, source.fileName).split(path.sep).join('/'),
		)
		reportViolation(
			source,
			violations,
			file,
			declaration,
			'novelive/unused-kit-primitive',
			`Kit primitive "${exported.name}" is not rendered by any production screen`,
		)
	}
	return violations.sort(
		(a, b) => a.file.localeCompare(b.file) || a.line - b.line,
	)
}

export function defaultJsxFiles() {
	return globSync(`${uiRoot}/**/*.{ts,tsx,js,jsx}`, { cwd: root })
}

export async function collectViolations(files = []) {
	const cssFiles = files.length
		? files.filter((file) => file.endsWith('.css'))
		: [`${uiRoot}/**/*.css`]
	const jsxFiles = files.length
		? files.filter((file) => /\.[jt]sx?$/.test(file))
		: defaultJsxFiles()
	const violations = []
	if (cssFiles.length) {
		const { results } = await stylelint.lint({
			files: cssFiles,
			cwd: root,
			configFile: path.join(root, 'stylelint.config.mjs'),
			ignoreDisables: true,
		})
		for (const {
			source,
			warnings,
			invalidOptionWarnings,
			deprecations,
		} of results) {
			const file = path.relative(root, source).split(path.sep).join('/')
			for (const { line, column, rule, text } of warnings) {
				violations.push({ file, line, column, rule, message: text })
			}
			for (const { text } of [...invalidOptionWarnings, ...deprecations]) {
				throw new Error(text)
			}
		}
	}
	for (const file of jsxFiles) {
		const absolute = path.resolve(root, file)
		const relative = path.relative(root, absolute).split(path.sep).join('/')
		const text = readFileSync(absolute, 'utf8')
		if (kitFile.test(relative)) {
			violations.push(...kitIpcViolations(relative, text))
		}
		violations.push(...jsxViolations(relative, text))
		if (!kitFile.test(relative)) {
			violations.push(...kitImportViolations(relative, text))
		}
	}
	if (!files.length) violations.push(...kitUsageViolations())
	return violations
}

if (import.meta.main) {
	const violations = await collectViolations(process.argv.slice(2))
	for (const { file, line, column, rule, message } of violations) {
		console.error(`${file}:${line}:${column}: ${rule}: ${message}`)
	}
	if (violations.length) process.exitCode = 1
}
