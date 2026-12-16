import stylelint from 'stylelint'

const { createPlugin, utils } = stylelint

const RADIUS_PROP_RE =
	/^(?:border-radius|border-(?:top|bottom)-(?:left|right)-radius|border-(?:start|end)-(?:start|end)-radius)$/i

const PHYSICAL_RADIUS_VAR_RE =
	/var\(\s*--radius-(?:sm|md|lg|xl|2xl|shell-px)\s*(?:,[^)]*)?\)/i

const SEMANTIC_RADIUS_VAR_RE =
	/var\(\s*--radius-(?:shell|card|inset|control|control-inset|tag|full|media-hero|media-tile|media-thumb)\s*(?:,[^)]*)?\)/i

const SEMANTIC_RADIUS_EXACT_RE =
	/^var\(\s*--radius-(?:shell|card|inset|control|control-inset|tag|full|media-hero|media-tile|media-thumb)\s*\)$/i

const PERCENT_RE = /^\d+(?:\.\d+)?%$/
const CSS_GLOBAL_KEYWORD_RE = /^(?:inherit|initial|unset|revert|revert-layer)$/i
const CALC_FN_RE = /^calc\(([\s\S]*)\)$/i

const SCROLLBAR_SELECTOR_RE = /::-?webkit-scrollbar(?:-[a-z-]+)?/i
const SCROLLBAR_PROP_RE = /^scrollbar-(?:width|color)$/i

const RADIUS_FULL_VAR_RE = /var\(\s*--radius-full\s*(?:,[^)]*)?\)/i
const RADIUS_FULL_PX_RE = /(?:^|[\s/])999\d*(?:\.\d+)?px(?=$|[\s/;])/i

const TEXT_PILL_SELECTOR_RE =
	/(?:^|[^a-zA-Z])(?:pill|tag|badge|chip|status|label|toast|step|crumb|breadcrumb|banner|card|tab|button|btn)(?=$|[^a-zA-Z])|(?:Pill|Tag|Badge|Chip|Status|Label|Toast|Step|Crumb|Banner|Card|Tab|Button|Btn)(?=$|[^a-zA-Z])/

const EXPLICIT_NON_PILL_SELECTOR_RE =
	/webkit-scrollbar|webkit-slider-thumb|moz-range-thumb|nl-scrollbar-thumb|nl-img-thumb-close|role\s*=\s*["']?switch["']?|input\[[^\]]*type\s*=\s*["']?range["']?[^\]]*\]|(?:^|[\s>+~.:_-])(?:thumb|track|fill|progress|progressTrack|progressFill|progressBar|toggle|toggleOn|knob|knobOn|radio|radioBox|switch|slider|sliderInput|spinner|avatar|typing-caret|caret|divider|handle|swatch|accentSwatch|lightboxPrev|lightboxNext|nav-btn|page-close|switcher|thinkingIcon)(?=$|[\s>+~.:,\[\]_-])/i

const CIRCULAR_ICON_SELECTOR_RE =
	/(?:^|[\s>+~.:_-])(?:icon|close|prev|next|regenBtn|menuButton)(?=$|[\s>+~.:,\[\]_-])|(?:Icon|Close|Prev|Next)(?=$|[^a-zA-Z])/

const STATUS_DOT_KEBAB_RE =
	/(?:^|[\s>+~.:#_-])(?:status[-_]?dot|dot[-_]?status|live[-_]?dot|pulse[-_]?dot|indicator[-_]?dot|online[-_]?dot|busy[-_]?dot|edited[-_]?dot|dot)(?=$|[\s>+~.:,\[\]_-])/i

const STATUS_DOT_CAMEL_RE =
	/[.#](?:[a-z][a-zA-Z]*Dot|dot[A-Z][a-zA-Z]*)(?=$|[\s>+~.:,\[\]_-])/

const DOT_OR_INDICATOR_SELECTOR_RE =
	/(?:^|[\s>+~.:#_-])(?:dot|indicator|status)(?=$|[\s>+~.:,\[\]_-])|(?:Dot|Indicator|Status)(?=$|[^a-zA-Z])/

const PULSE_ANIMATION_RE = /\b(?:pulse|dot[-_]?pulse|breath|breathing)\b/i
const DOT_KEYFRAME_NAME_RE = /^(?:dot[-_]?pulse|pulse[-_]?dot|status[-_]?pulse)$/i

const FOCUS_PSEUDO_RE = /:focus(?:-visible|-within)?(?=$|[\s>+~.:#\[,)])/i
const EXCLUDED_INPUT_TYPE_RE =
	/input\[[^\]]*type\s*=\s*["']?(?:checkbox|radio|range)["']?[^\]]*\]/i
const TEXT_INPUT_TARGET_RE =
	/(?:^|[\s>+~(,])(?:input|textarea|select)(?=$|[\s>+~.:#\[,)])|\.nl-input(?=$|[\s>+~.:#\[,)])/i
const TEXT_FIELD_CLASS_RE =
	/\.(?:(?:[\w-]*[-_])?(?:input|textarea|select|field)|[\w-]*(?:Input|Textarea|Select|Field))(?=$|[\s>+~.:#\[,)])/
const RAW_PX_RE = /(?<![\w.-])[+-]?(?:\d*\.\d+|\d+)(?:e[+-]?\d+)?px(?![\w-])/gi
const SPACING_PROP_RE =
	/^(?:(?:scroll-)?(?:margin|padding)(?:-[a-z]+)*|(?:row-|column-|grid-(?:row-|column-)?)?gap)$/

const ALL_KEYWORD_RE = /\ball\b/i

function stripComments(value) {
	return value.replace(/\/\*[\s\S]*?\*\//g, '')
}

function stripParensContent(value) {
	let out = ''
	let depth = 0
	for (let i = 0; i < value.length; i += 1) {
		const ch = value[i]
		if (ch === '(') {
			depth += 1
			out += '('
		} else if (ch === ')') {
			depth = Math.max(0, depth - 1)
			out += ')'
		} else if (depth === 0) {
			out += ch
		}
	}
	return out
}

function splitTopLevelWhitespace(value) {
	const tokens = []
	let current = ''
	let depth = 0
	for (let i = 0; i < value.length; i += 1) {
		const ch = value[i]
		if (ch === '(') {
			depth += 1
			current += ch
		} else if (ch === ')') {
			depth = Math.max(0, depth - 1)
			current += ch
		} else if (depth === 0 && ch === '/') {
			if (current.trim()) tokens.push(current.trim())
			tokens.push('/')
			current = ''
		} else if (depth === 0 && /\s/.test(ch)) {
			if (current.trim()) {
				tokens.push(current.trim())
				current = ''
			}
		} else {
			current += ch
		}
	}
	if (current.trim()) tokens.push(current.trim())
	return tokens
}

function getNormalizedPath(root, result) {
	const file = root.source?.input?.file ?? result.opts?.from ?? ''
	return String(file).replace(/\\/g, '/')
}

function isTokensFile(filePath) {
	return /(?:^|\/)packages\/ui\/src\/styles\/tokens\.css$/.test(filePath)
}

function isAllowedScrollbarFile(filePath) {
	return /(?:^|\/)packages\/ui\/src\/(?:styles\/base\.css|kit\/layout\/(?:ScrollArea|OverlayScrollbar)\.module\.css)$/.test(
		filePath,
	)
}

function isKeyframeChild(ruleNode) {
	return (
		ruleNode.parent?.type === 'atrule' &&
		/keyframes$/i.test(ruleNode.parent.name)
	)
}

function getSelectorSubject(selector) {
	let bracketDepth = 0
	let parenDepth = 0
	let lastSplit = 0
	for (let i = 0; i < selector.length; i += 1) {
		const ch = selector[i]
		if (ch === '[') bracketDepth += 1
		else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1)
		else if (ch === '(') parenDepth += 1
		else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1)
		else if (
			bracketDepth === 0 &&
			parenDepth === 0 &&
			(ch === '>' || ch === '+' || ch === '~' || /\s/.test(ch))
		) {
			lastSplit = i + 1
		}
	}
	return selector.slice(lastSplit).trim()
}

function hasEqualCircularDimensions(declMap) {
	const width = declMap.get('width')?.trim()
	const height = (declMap.get('height') ?? declMap.get('min-height'))?.trim()
	if (!width || !height) return false
	if (/^(?:auto|100%|0|0px|inherit|initial|unset)$/i.test(width)) return false
	return width === height
}

function isAsymmetricPadding(declMap) {
	const padding = declMap.get('padding')
	if (padding !== undefined) {
		const parts = splitTopLevelWhitespace(stripComments(padding))
		if (parts.length === 2) {
			const [v, h] = parts
			if (v !== h && !/^(?:0|0px)$/i.test(h)) return true
		} else if (parts.length === 3) {
			const [t, h, b] = parts
			if ((t !== h || b !== h) && !/^(?:0|0px)$/i.test(h)) return true
		} else if (parts.length === 4) {
			const [t, r, b, l] = parts
			if (
				(r !== t || l !== b || r !== b) &&
				(!/^(?:0|0px)$/i.test(r) || !/^(?:0|0px)$/i.test(l))
			) {
				return true
			}
		}
	}

	const paddingInline = declMap.get('padding-inline')
	const paddingBlock = declMap.get('padding-block')
	if (
		paddingInline !== undefined &&
		!/^(?:0|0px)$/i.test(paddingInline.trim()) &&
		paddingInline.trim() !== paddingBlock?.trim()
	) {
		return true
	}

	const padLeft = declMap.get('padding-left')?.trim()
	const padRight = declMap.get('padding-right')?.trim()
	const padTop = declMap.get('padding-top')?.trim()
	const padBottom = declMap.get('padding-bottom')?.trim()
	if (
		(padLeft && !/^(?:0|0px)$/i.test(padLeft) && padLeft !== padTop) ||
		(padRight && !/^(?:0|0px)$/i.test(padRight) && padRight !== padBottom)
	) {
		return true
	}

	return false
}

// 1. novelive/radius-token-only
const RADIUS_TOKEN_ONLY_RULE = 'novelive/radius-token-only'
const radiusTokenOnlyMessages = utils.ruleMessages(RADIUS_TOKEN_ONLY_RULE, {
	physical: (val) =>
		`Disallowed physical radius token in "${val}"; use semantic --radius-{shell,card,inset,control,control-inset,tag,full,media-hero,media-tile,media-thumb}`,
	raw: (val) =>
		`Disallowed raw border-radius value "${val}"; use semantic --radius-* token or calc(var(--radius-*) ...)`,
})

const radiusTokenOnlyRule = (primary) => (root, result) => {
	const validOptions = utils.validateOptions(result, RADIUS_TOKEN_ONLY_RULE, {
		actual: primary,
	})
	if (!validOptions) return

	const filePath = getNormalizedPath(root, result)
	if (isTokensFile(filePath)) return

	root.walkDecls((decl) => {
		if (!RADIUS_PROP_RE.test(decl.prop)) return

		const clean = stripComments(decl.value).trim()
		if (!clean) return

		if (PHYSICAL_RADIUS_VAR_RE.test(clean)) {
			utils.report({
				ruleName: RADIUS_TOKEN_ONLY_RULE,
				result,
				node: decl,
				message: radiusTokenOnlyMessages.physical(clean),
			})
			return
		}

		const tokens = splitTopLevelWhitespace(clean)
		for (const token of tokens) {
			if (token === '/' || token === '0') continue
			if (PERCENT_RE.test(token)) continue
			if (CSS_GLOBAL_KEYWORD_RE.test(token)) continue
			if (SEMANTIC_RADIUS_EXACT_RE.test(token)) continue

			const calcMatch = CALC_FN_RE.exec(token)
			if (calcMatch) {
				const inner = calcMatch[1]
				if (
					SEMANTIC_RADIUS_VAR_RE.test(inner) &&
					!PHYSICAL_RADIUS_VAR_RE.test(inner)
				) {
					continue
				}
			}

			utils.report({
				ruleName: RADIUS_TOKEN_ONLY_RULE,
				result,
				node: decl,
				message: radiusTokenOnlyMessages.raw(token),
			})
			return
		}
	})
}
radiusTokenOnlyRule.ruleName = RADIUS_TOKEN_ONLY_RULE
radiusTokenOnlyRule.messages = radiusTokenOnlyMessages

// 2. novelive/no-native-scrollbar
const NO_NATIVE_SCROLLBAR_RULE = 'novelive/no-native-scrollbar'
const noNativeScrollbarMessages = utils.ruleMessages(NO_NATIVE_SCROLLBAR_RULE, {
	selector: (selector) =>
		`Disallowed native scrollbar selector "${selector}"; use <ScrollArea> / <OverlayScrollbar>`,
	decl: (prop) =>
		`Disallowed native scrollbar property "${prop}"; use <ScrollArea> / <OverlayScrollbar>`,
})

const noNativeScrollbarRule = (primary) => (root, result) => {
	const validOptions = utils.validateOptions(result, NO_NATIVE_SCROLLBAR_RULE, {
		actual: primary,
	})
	if (!validOptions) return

	const filePath = getNormalizedPath(root, result)
	if (isTokensFile(filePath) || isAllowedScrollbarFile(filePath)) return

	root.walkRules((ruleNode) => {
		if (isKeyframeChild(ruleNode)) return
		if (SCROLLBAR_SELECTOR_RE.test(ruleNode.selector)) {
			utils.report({
				ruleName: NO_NATIVE_SCROLLBAR_RULE,
				result,
				node: ruleNode,
				message: noNativeScrollbarMessages.selector(ruleNode.selector),
			})
		}
	})

	root.walkDecls((decl) => {
		if (SCROLLBAR_PROP_RE.test(decl.prop)) {
			utils.report({
				ruleName: NO_NATIVE_SCROLLBAR_RULE,
				result,
				node: decl,
				message: noNativeScrollbarMessages.decl(decl.prop),
			})
		}
	})
}
noNativeScrollbarRule.ruleName = NO_NATIVE_SCROLLBAR_RULE
noNativeScrollbarRule.messages = noNativeScrollbarMessages

// 3. novelive/no-pill-radius-full
const NO_PILL_RADIUS_FULL_RULE = 'novelive/no-pill-radius-full'
const noPillRadiusFullMessages = utils.ruleMessages(NO_PILL_RADIUS_FULL_RULE, {
	rejected: (selector) =>
		`Disallowed pill border-radius: var(--radius-full) on "${selector}"; use semantic --radius-tag / --radius-control (var(--radius-full) is only for switches, radios, progress bars, sliders, thumbs, and circular icon buttons)`,
})

const noPillRadiusFullRule = (primary) => (root, result) => {
	const validOptions = utils.validateOptions(result, NO_PILL_RADIUS_FULL_RULE, {
		actual: primary,
	})
	if (!validOptions) return

	const filePath = getNormalizedPath(root, result)
	if (isTokensFile(filePath)) return

	root.walkRules((ruleNode) => {
		if (isKeyframeChild(ruleNode)) return

		const decls = []
		const declMap = new Map()
		for (const child of ruleNode.nodes ?? []) {
			if (child.type === 'decl') {
				decls.push(child)
				declMap.set(child.prop.toLowerCase(), stripComments(child.value))
			}
		}

		const fullRadiusDecls = decls.filter((decl) => {
			if (!RADIUS_PROP_RE.test(decl.prop)) return false
			const clean = stripComments(decl.value)
			return RADIUS_FULL_VAR_RE.test(clean) || RADIUS_FULL_PX_RE.test(clean)
		})
		if (fullRadiusDecls.length === 0) return

		const selector = ruleNode.selector
		const hasPillName = TEXT_PILL_SELECTOR_RE.test(selector)
		const isExplicitRoleOrPseudoControl =
			/role\s*=\s*["']?switch["']?|input\[[^\]]*type\s*=\s*["']?range["']?[^\]]*\]|webkit-scrollbar|webkit-slider-thumb|moz-range-thumb/i.test(
				selector,
			)
		const isAllowedControl =
			isExplicitRoleOrPseudoControl ||
			(!hasPillName && EXPLICIT_NON_PILL_SELECTOR_RE.test(selector))
		const isToggleOrSliderOrTrack =
			isExplicitRoleOrPseudoControl ||
			(/(?:^|[\s>+~.:_-])(?:thumb|track|fill|progress|toggle|knob|radio|slider|switch)(?=$|[\s>+~.:,\[\]_-])/i.test(
				selector,
			) &&
				!hasPillName)
		const equalCircle = hasEqualCircularDimensions(declMap)
		const hasFontSize = declMap.has('font-size')
		const hasNowrap = /nowrap/i.test(declMap.get('white-space') ?? '')
		const asymmetricPad = isAsymmetricPadding(declMap)
		const looksLikeTextPill =
			hasNowrap ||
			(asymmetricPad && !equalCircle && !isToggleOrSliderOrTrack) ||
			(hasFontSize && !equalCircle && !isToggleOrSliderOrTrack)

		const isCircularButtonOrIcon =
			equalCircle &&
			!hasNowrap &&
			!asymmetricPad &&
			(CIRCULAR_ICON_SELECTOR_RE.test(selector) ||
				!/(?:pill|tag|badge|chip|status|label|toast|crumb|banner|tab)/i.test(
					selector,
				))

		const selectorViolation =
			hasPillName && !isToggleOrSliderOrTrack && !isCircularButtonOrIcon

		if (
			selectorViolation ||
			(!isAllowedControl && !isToggleOrSliderOrTrack && looksLikeTextPill)
		) {
			for (const decl of fullRadiusDecls) {
				utils.report({
					ruleName: NO_PILL_RADIUS_FULL_RULE,
					result,
					node: decl,
					message: noPillRadiusFullMessages.rejected(selector),
				})
			}
		}
	})
}
noPillRadiusFullRule.ruleName = NO_PILL_RADIUS_FULL_RULE
noPillRadiusFullRule.messages = noPillRadiusFullMessages

// 4. novelive/no-status-dot
const NO_STATUS_DOT_RULE = 'novelive/no-status-dot'
const noStatusDotMessages = utils.ruleMessages(NO_STATUS_DOT_RULE, {
	selector: (selector) =>
		`Disallowed status dot indicator selector "${selector}"; use static lucide icons or <StatusTag>`,
	animation: (selector) =>
		`Disallowed pulsing/breathing status dot animation on "${selector}"`,
})

const noStatusDotRule = (primary) => (root, result) => {
	const validOptions = utils.validateOptions(result, NO_STATUS_DOT_RULE, {
		actual: primary,
	})
	if (!validOptions) return

	root.walkAtRules('keyframes', (atRule) => {
		if (DOT_KEYFRAME_NAME_RE.test(atRule.params.trim())) {
			utils.report({
				ruleName: NO_STATUS_DOT_RULE,
				result,
				node: atRule,
				message: noStatusDotMessages.animation(`@keyframes ${atRule.params}`),
			})
		}
	})

	root.walkRules((ruleNode) => {
		if (isKeyframeChild(ruleNode)) return

		const selector = ruleNode.selector
		if (
			STATUS_DOT_KEBAB_RE.test(selector) ||
			STATUS_DOT_CAMEL_RE.test(selector)
		) {
			utils.report({
				ruleName: NO_STATUS_DOT_RULE,
				result,
				node: ruleNode,
				message: noStatusDotMessages.selector(selector),
			})
			return
		}

		if (DOT_OR_INDICATOR_SELECTOR_RE.test(selector)) {
			for (const child of ruleNode.nodes ?? []) {
				if (child.type !== 'decl') continue
				if (!/^animation(?:-name)?$/i.test(child.prop)) continue
				const valueWithoutVars = stripComments(child.value).replace(
					/var\([^)]*\)/gi,
					'',
				)
				if (PULSE_ANIMATION_RE.test(valueWithoutVars)) {
					utils.report({
						ruleName: NO_STATUS_DOT_RULE,
						result,
						node: child,
						message: noStatusDotMessages.animation(selector),
					})
				}
			}
		}
	})
}
noStatusDotRule.ruleName = NO_STATUS_DOT_RULE
noStatusDotRule.messages = noStatusDotMessages

// 5. novelive/no-solid-input-focus-outline
const NO_SOLID_INPUT_FOCUS_OUTLINE_RULE = 'novelive/no-solid-input-focus-outline'
const noSolidInputFocusOutlineMessages = utils.ruleMessages(
	NO_SOLID_INPUT_FOCUS_OUTLINE_RULE,
	{
		rejected: (selector, val) =>
			`Disallowed solid focus outline "${val}" on "${selector}"; use outline: none with --shadow-focus / --white-90`,
	},
)

const noSolidInputFocusOutlineRule = (primary) => (root, result) => {
	const validOptions = utils.validateOptions(
		result,
		NO_SOLID_INPUT_FOCUS_OUTLINE_RULE,
		{ actual: primary },
	)
	if (!validOptions) return

	root.walkRules((ruleNode) => {
		if (isKeyframeChild(ruleNode)) return

		const targetsTextInputFocus = (ruleNode.selectors ?? []).some((sel) => {
			const subject = getSelectorSubject(sel)
			if (!FOCUS_PSEUDO_RE.test(subject)) return false
			if (EXCLUDED_INPUT_TYPE_RE.test(subject)) return false
			return TEXT_INPUT_TARGET_RE.test(subject) || TEXT_FIELD_CLASS_RE.test(subject)
		})
		if (!targetsTextInputFocus) return

		for (const child of ruleNode.nodes ?? []) {
			if (child.type !== 'decl') continue
			const prop = child.prop.toLowerCase()
			if (prop !== 'outline' && prop !== 'outline-style') continue

			const val = stripComments(child.value).trim().toLowerCase()
			if (!val) continue

			if (prop === 'outline-style') {
				if (
					val === 'none' ||
					CSS_GLOBAL_KEYWORD_RE.test(val)
				) {
					continue
				}
				utils.report({
					ruleName: NO_SOLID_INPUT_FOCUS_OUTLINE_RULE,
					result,
					node: child,
					message: noSolidInputFocusOutlineMessages.rejected(
						ruleNode.selector,
						child.value,
					),
				})
				continue
			}

			if (
				val === 'none' ||
				val === '0' ||
				val === '0px' ||
				CSS_GLOBAL_KEYWORD_RE.test(val)
			) {
				continue
			}

			utils.report({
				ruleName: NO_SOLID_INPUT_FOCUS_OUTLINE_RULE,
				result,
				node: child,
				message: noSolidInputFocusOutlineMessages.rejected(
					ruleNode.selector,
					child.value,
				),
			})
		}
	})
}
noSolidInputFocusOutlineRule.ruleName = NO_SOLID_INPUT_FOCUS_OUTLINE_RULE
noSolidInputFocusOutlineRule.messages = noSolidInputFocusOutlineMessages

// 6. novelive/no-transition-all
const NO_TRANSITION_ALL_RULE = 'novelive/no-transition-all'
const noTransitionAllMessages = utils.ruleMessages(NO_TRANSITION_ALL_RULE, {
	rejected: (prop, val) =>
		`Disallowed "${prop}: ${val}"; list explicit CSS properties instead of "all"`,
})

const noTransitionAllRule = (primary) => (root, result) => {
	const validOptions = utils.validateOptions(result, NO_TRANSITION_ALL_RULE, {
		actual: primary,
	})
	if (!validOptions) return

	root.walkDecls((decl) => {
		if (!/^transition(?:-property)?$/i.test(decl.prop)) return
		const stripped = stripParensContent(stripComments(decl.value))
		if (ALL_KEYWORD_RE.test(stripped)) {
			utils.report({
				ruleName: NO_TRANSITION_ALL_RULE,
				result,
				node: decl,
				message: noTransitionAllMessages.rejected(decl.prop, decl.value),
			})
		}
	})
}
noTransitionAllRule.ruleName = NO_TRANSITION_ALL_RULE
noTransitionAllRule.messages = noTransitionAllMessages

// 7. novelive/no-literal-layout-dimension
const NO_LITERAL_LAYOUT_DIMENSION_RULE = 'novelive/no-literal-layout-dimension'
const noLiteralLayoutDimensionMessages = utils.ruleMessages(
	NO_LITERAL_LAYOUT_DIMENSION_RULE,
	{
		rejected: (prop, atom) =>
			`Disallowed literal dimension "${atom}" in "${prop}"; take layout sizes from Tokens (allowed: 0, 100%, auto, <n>fr, var(--*) and sizing keywords)`,
	},
)

export const LAYOUT_DIMENSION_PROP_RE =
	/^(?:(?:(?:min|max)-)?(?:width|height|inline-size|block-size)|flex-basis|grid-template-columns|aspect-ratio)$/i
const MATH_DIMENSION_FN_RE = /^(?:calc|min|max|clamp)$/i
const DIMENSION_NUMBER_RE =
	/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?([a-zA-Z%]*)$/
const REPEAT_COUNT_RE = /^(?:\d+|auto-fill|auto-fit)$/i
const VAR_TOKEN_REF_RE = /var\(\s*--/i

// Split one parenthesis level into whitespace-separated atom runs, nested
// functions and comma separators.
function parseDimensionLevel(value) {
	const items = []
	let cur = ''
	let i = 0
	while (i < value.length) {
		const ch = value[i]
		if (ch === '(') {
			const head = cur.trim()
			cur = ''
			const nameMatch = /([^\s()]+)$/.exec(head)
			const name = nameMatch ? nameMatch[1] : ''
			const prefix = head.slice(0, head.length - name.length)
			if (prefix.trim()) items.push({ atoms: prefix })
			let depth = 1
			const start = ++i
			while (i < value.length && depth > 0) {
				if (value[i] === '(') depth += 1
				else if (value[i] === ')') depth -= 1
				i += 1
			}
			items.push({
				fn: name.toLowerCase(),
				inner: value.slice(start, depth ? value.length : i - 1),
			})
		} else if (ch === ',') {
			if (cur.trim()) items.push({ atoms: cur })
			items.push({ comma: true })
			cur = ''
			i += 1
		} else {
			cur += ch
			i += 1
		}
	}
	if (cur.trim()) items.push({ atoms: cur })
	return items
}

function topLevelCommaIndex(text) {
	let depth = 0
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i]
		if (ch === '(') depth += 1
		else if (ch === ')') depth -= 1
		else if (ch === ',' && depth === 0) return i
	}
	return -1
}

// Return the first offending literal dimension atom in a layout-size value, or
// null. `ctx.math`/`ctx.mathHasVar` mark arithmetic functions where unitless
// operands are allowed only when the expression derives from a var() Token.
export function literalLayoutDimension(value) {
	function checkAtom(atom, ctx) {
		for (const piece of atom.split(/[*/]/)) {
			if (!piece || piece === '+' || piece === '-') continue
			const match = DIMENSION_NUMBER_RE.exec(piece)
			if (!match) continue
			const unit = match[1].toLowerCase()
			const num = Number.parseFloat(piece)
			if (num === 0) continue
			if (unit === 'fr') continue
			if (unit === '%' && num === 100) continue
			if (unit === '' && ctx.math && ctx.mathHasVar) continue
			return piece
		}
		return null
	}

	function checkAtoms(atoms, ctx) {
		for (const atom of atoms.split(/\s+/)) {
			const found = checkAtom(atom, ctx)
			if (found) return found
		}
		return null
	}

	function checkRepeat(inner) {
		const items = parseDimensionLevel(inner)
		const countItem = items[0]
		if (countItem && countItem.atoms !== undefined) {
			const count = countItem.atoms.trim()
			if (!REPEAT_COUNT_RE.test(count)) {
				const found = checkAtoms(count, { math: false, mathHasVar: false })
				if (found) return found
			}
		} else if (countItem) {
			const found = checkFn(countItem)
			if (found) return found
		}
		for (let i = 1; i < items.length; i += 1) {
			const item = items[i]
			if (item.comma) continue
			const found =
				item.fn !== undefined
					? checkFn(item)
					: checkAtoms(item.atoms, { math: false, mathHasVar: false })
			if (found) return found
		}
		return null
	}

	function checkFn(item) {
		if (item.fn === 'var') {
			// The var() reference itself is the Token; only a fallback must pass.
			const idx = topLevelCommaIndex(item.inner)
			if (idx < 0) return null
			return checkLevel(item.inner.slice(idx + 1), {
				math: false,
				mathHasVar: false,
			})
		}
		if (item.fn === 'repeat') return checkRepeat(item.inner)
		if (MATH_DIMENSION_FN_RE.test(item.fn)) {
			return checkLevel(item.inner, {
				math: true,
				mathHasVar: VAR_TOKEN_REF_RE.test(item.inner),
			})
		}
		return checkLevel(item.inner, { math: false, mathHasVar: false })
	}

	function checkLevel(text, ctx) {
		for (const item of parseDimensionLevel(text)) {
			if (item.comma) continue
			const found =
				item.fn !== undefined ? checkFn(item) : checkAtoms(item.atoms, ctx)
			if (found) return found
		}
		return null
	}

	return checkLevel(value, { math: false, mathHasVar: false })
}

const noLiteralLayoutDimensionRule = (primary) => (root, result) => {
	const validOptions = utils.validateOptions(
		result,
		NO_LITERAL_LAYOUT_DIMENSION_RULE,
		{ actual: primary },
	)
	if (!validOptions) return

	const filePath = getNormalizedPath(root, result)
	if (isTokensFile(filePath)) return

	root.walkDecls((decl) => {
		if (!LAYOUT_DIMENSION_PROP_RE.test(decl.prop)) return
		const clean = stripComments(decl.value).trim()
		if (!clean) return
		const found = literalLayoutDimension(clean)
		if (found) {
			utils.report({
				ruleName: NO_LITERAL_LAYOUT_DIMENSION_RULE,
				result,
				node: decl,
				message: noLiteralLayoutDimensionMessages.rejected(decl.prop, found),
			})
		}
	})
}
noLiteralLayoutDimensionRule.ruleName = NO_LITERAL_LAYOUT_DIMENSION_RULE
noLiteralLayoutDimensionRule.messages = noLiteralLayoutDimensionMessages

// 8. novelive/no-kit-style-override
const NO_KIT_STYLE_OVERRIDE_RULE = 'novelive/no-kit-style-override'
const noKitStyleOverrideMessages = utils.ruleMessages(NO_KIT_STYLE_OVERRIDE_RULE, {
	rejected: (selector, cls) =>
		`Disallowed "${selector}"; feature/shell styles must not redefine or reach into kit class ".${cls}"`,
	rejectedElement: (selector, target) =>
		`Disallowed "${selector}"; feature/shell styles must not target kit-internal control "${target}"`,
})

const KIT_OVERRIDE_SCOPE_RE =
	/(?:^|\/)packages\/ui\/src\/(?:features|shell)\//
const KIT_PROTECTED_CLASS_RE =
	/^(?:page|standard|workbench|compact-head|panel|pane|main-pane|reading|stage|card|button|btn|ib|tabs|tile|tile-grid|tile-actions|chapter-nav|chapter-row|flow-rail|kv|row|nl-card|nl-btn|nl-input|nl-[a-z0-9][a-z0-9-]*)$/i
const SELECTOR_CLASS_RE = /\.(-?[_a-zA-Z][-_a-zA-Z0-9]*)/g
// Surfaces cannot render native controls (novelive/no-native-ui-control), so a
// descendant compound matching one of these always reaches into kit-internal
// DOM (e.g. ".editor-subtitle-select select" into CompactSelect).
const KIT_INTERNAL_ELEMENT_RE =
	/(?:^|[\s>+~(|])(select|input|textarea|button|svg)(?=$|[\s>+~.:#\[,)|])/i
const KIT_INTERNAL_HOOK_RE =
	/\[\s*role\s*=\s*["']?\s*(?:tablist|tab|switch|progressbar)\s*["']?(?:\s+[is])?\s*\]|\[\s*data-(?:scroll-viewport|overlay-scrollbar|overlay-thumb|tile-frame|tile-variant|pane-width|reading-width)(?:\s*=\s*[^\]]*)?\s*\]/i
// Pseudos whose arguments describe other elements, not the matched compound:
// ":has(...)"/":not(...)" never mean the compound itself is a control.
const SKIP_PSEUDO_ARGS_RE = /^:(?:has|not)\(/i

// Everything past the first top-level combinator is inside another selector.
function selectorDescendantTail(selector) {
	let bracketDepth = 0
	let parenDepth = 0
	for (let i = 0; i < selector.length; i += 1) {
		const ch = selector[i]
		if (ch === '[') {
			bracketDepth += 1
			continue
		}
		if (ch === ']') {
			bracketDepth = Math.max(0, bracketDepth - 1)
			continue
		}
		if (bracketDepth > 0) continue
		if (ch === '(') {
			parenDepth += 1
			continue
		}
		if (ch === ')') {
			parenDepth = Math.max(0, parenDepth - 1)
			continue
		}
		if (parenDepth > 0) continue
		if (ch === '>' || ch === '+' || ch === '~' || /\s/.test(ch)) {
			let end = i + 1
			while (end < selector.length && /[\s>+~]/.test(selector[end])) {
				end += 1
			}
			return selector.slice(end)
		}
	}
	return ''
}

function stripSkippedPseudos(text) {
	let result = ''
	let depth = 0
	for (let i = 0; i < text.length; i += 1) {
		if (depth > 0) {
			if (text[i] === '(') depth += 1
			else if (text[i] === ')') depth -= 1
			continue
		}
		const skip = SKIP_PSEUDO_ARGS_RE.exec(text.slice(i))
		if (skip) {
			depth = 1
			i += skip[0].length - 1
			continue
		}
		result += text[i]
	}
	return result
}

// Name of the kit-internal element/hook a selector reaches into via a
// descendant compound, or null when it only styles its own classes.
function internalControlTarget(selector, rule) {
	const clean = stripSkippedPseudos(selector)
	const hook = KIT_INTERNAL_HOOK_RE.exec(clean)
	if (hook) return hook[0]
	const tail = clean.startsWith(':global(') ? clean : selectorDescendantTail(clean)
	if (!tail.trim()) return null
	const element = KIT_INTERNAL_ELEMENT_RE.exec(
		tail.replace(/\[[^\]]*\]/g, ' '),
	)
	// A local illustration may simply inherit its foreground. Transforms and
	// geometry on descendant icons, however, belong to the primitive's API.
	if (
		element?.[1].toLowerCase() === 'svg' &&
		rule.nodes.every((node) =>
			node.type === 'comment' ||
			(node.type === 'decl' && /^(fill|stroke)$/i.test(node.prop) &&
				/^currentcolor$/i.test(node.value.trim())),
		)
	) return null
	return element ? element[1] : null
}

const noKitStyleOverrideRule = (primary) => (root, result) => {
	const validOptions = utils.validateOptions(
		result,
		NO_KIT_STYLE_OVERRIDE_RULE,
		{ actual: primary },
	)
	if (!validOptions) return

	const filePath = getNormalizedPath(root, result)
	if (!KIT_OVERRIDE_SCOPE_RE.test(filePath)) return

	root.walkRules((ruleNode) => {
		if (isKeyframeChild(ruleNode)) return
		for (const selector of ruleNode.selectors ?? [ruleNode.selector]) {
			const cleanSelector = stripComments(selector)
			let reported = false
			for (const match of cleanSelector.matchAll(SELECTOR_CLASS_RE)) {
				if (KIT_PROTECTED_CLASS_RE.test(match[1])) {
					utils.report({
						ruleName: NO_KIT_STYLE_OVERRIDE_RULE,
						result,
						node: ruleNode,
						message: noKitStyleOverrideMessages.rejected(
							selector,
							match[1],
						),
					})
					reported = true
					break
				}
			}
			if (!reported) {
				const target = internalControlTarget(cleanSelector, ruleNode)
				if (target) {
					utils.report({
						ruleName: NO_KIT_STYLE_OVERRIDE_RULE,
						result,
						node: ruleNode,
						message: noKitStyleOverrideMessages.rejectedElement(
							selector,
							target,
						),
					})
					reported = true
				}
			}
			if (reported) break
		}
	})
}
noKitStyleOverrideRule.ruleName = NO_KIT_STYLE_OVERRIDE_RULE
noKitStyleOverrideRule.messages = noKitStyleOverrideMessages

function declarationGuard(ruleName, rejected, message) {
	const messages = utils.ruleMessages(ruleName, { rejected: message })
	const guard = (primary) => (root, result) => {
		if (!utils.validateOptions(result, ruleName, { actual: primary })) return
		root.walkDecls((decl) => {
			if (rejected(decl.prop.toLowerCase(), stripComments(decl.value).trim())) {
				utils.report({
					ruleName,
					result,
					node: decl,
					message: messages.rejected(decl.prop, decl.value),
				})
			}
		})
	}
	guard.ruleName = ruleName
	guard.messages = messages
	return createPlugin(ruleName, guard)
}

const noRawPx = declarationGuard(
	'novelive/no-raw-spacing-or-font-size-px',
	(prop, value) => {
		if (prop !== 'font-size' && prop !== 'font' && !SPACING_PROP_RE.test(prop)) {
			return false
		}
		for (const [px] of value.matchAll(RAW_PX_RE)) {
			if (Number(px.slice(0, -2)) !== 0) return true
		}
		return false
	},
	(prop, value) =>
		`Disallowed "${prop}: ${value}"; take spacing and font sizes from design Tokens`,
)

const noFontWeight600 = declarationGuard(
	'novelive/no-font-weight-600',
	(prop, value) => {
		if (prop === 'font-weight') return Number(value) === 600
		if (prop !== 'font') return false
		for (const token of splitTopLevelWhitespace(value)) {
			if (Number(token) === 600) return true
			if (!/^(?:normal|italic|oblique|small-caps|(?:ultra-|extra-|semi-)?(?:condensed|expanded))$/i.test(token)) {
				return false
			}
		}
		return false
	},
	() => 'Disallowed font-weight: 600; use a loaded CJK weight (400, 500, or 700)',
)

export default [
	createPlugin(RADIUS_TOKEN_ONLY_RULE, radiusTokenOnlyRule),
	createPlugin(NO_NATIVE_SCROLLBAR_RULE, noNativeScrollbarRule),
	createPlugin(NO_PILL_RADIUS_FULL_RULE, noPillRadiusFullRule),
	createPlugin(NO_STATUS_DOT_RULE, noStatusDotRule),
	createPlugin(
		NO_SOLID_INPUT_FOCUS_OUTLINE_RULE,
		noSolidInputFocusOutlineRule,
	),
	createPlugin(NO_TRANSITION_ALL_RULE, noTransitionAllRule),
	createPlugin(
		NO_LITERAL_LAYOUT_DIMENSION_RULE,
		noLiteralLayoutDimensionRule,
	),
	createPlugin(NO_KIT_STYLE_OVERRIDE_RULE, noKitStyleOverrideRule),
	noRawPx,
	noFontWeight600,
]
