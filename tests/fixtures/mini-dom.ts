/*
 * 100% 自包含的最小 DOM 实现，供 UI 行为测试使用（仓库不依赖 jsdom）。
 * 实现覆盖 React 19 事件委托所需的节点树、冒泡/捕获传播、选择器匹配、
 * 表单控件与焦点管理。
 *
 * 本模块被 import 时立即把 DOM 注入全局 —— 注入必须在任何 react/react-dom
 * 求值之前完成（canUseDOM 在模块加载时固定），因此测试文件必须在所有
 * React 相关动态 import 之前先静态 import 本模块。
 */

type MiniListener = {
	type: string
	listener: EventListenerOrEventListenerObject
	capture: boolean
}

class MiniEvent {
	type: string
	bubbles: boolean
	cancelable: boolean
	defaultPrevented = false
	propagationStopped = false
	immediatePropagationStopped = false
	target: MiniNode | null = null
	currentTarget: MiniNode | null = null
	eventPhase = 0
	button = 0
	key = ''

	constructor(
		type: string,
		init: { bubbles?: boolean; cancelable?: boolean; key?: string } = {},
	) {
		this.type = type
		this.bubbles = init.bubbles ?? false
		this.cancelable = init.cancelable ?? false
		this.key = init.key ?? ''
	}

	preventDefault() {
		if (this.cancelable) this.defaultPrevented = true
	}

	stopPropagation() {
		this.propagationStopped = true
	}

	stopImmediatePropagation() {
		this.immediatePropagationStopped = true
		this.propagationStopped = true
	}
}

class MiniMouseEvent extends MiniEvent {}
class MiniKeyboardEvent extends MiniEvent {}
class MiniFocusEvent extends MiniEvent {}
class MiniInputEvent extends MiniEvent {}
class MiniCustomEvent extends MiniEvent {
	detail: unknown
	constructor(
		type: string,
		init: { bubbles?: boolean; cancelable?: boolean; detail?: unknown } = {},
	) {
		super(type, init)
		this.detail = init.detail
	}
}

class MiniNode {
	readonly nodeType: number
	parentNode: MiniNode | null = null
	childNodes: MiniNode[] = []
	ownerDocument: MiniDocument
	listeners: MiniListener[] = []

	constructor(nodeType: number, ownerDocument: MiniDocument) {
		this.nodeType = nodeType
		this.ownerDocument = ownerDocument
	}

	get parentElement(): MiniElement | null {
		return this.parentNode instanceof MiniElement ? this.parentNode : null
	}

	get firstChild(): MiniNode | null {
		return this.childNodes[0] ?? null
	}

	get firstElementChild(): MiniElement | null {
		return (
			(this.childNodes.find((node) => node instanceof MiniElement) as
				| MiniElement
				| undefined) ?? null
		)
	}

	get nextSibling(): MiniNode | null {
		if (!this.parentNode) return null
		const siblings = this.parentNode.childNodes
		const index = siblings.indexOf(this)
		return siblings[index + 1] ?? null
	}

	get previousSibling(): MiniNode | null {
		if (!this.parentNode) return null
		const siblings = this.parentNode.childNodes
		const index = siblings.indexOf(this)
		return index > 0 ? (siblings[index - 1] ?? null) : null
	}

	appendChild<T extends MiniNode>(node: T): T {
		if (node.parentNode) node.parentNode.removeChild(node)
		node.parentNode = this
		this.childNodes.push(node)
		return node
	}

	insertBefore<T extends MiniNode>(node: T, ref: MiniNode | null): T {
		if (node.parentNode) node.parentNode.removeChild(node)
		node.parentNode = this
		if (ref === null) {
			this.childNodes.push(node)
		} else {
			const index = this.childNodes.indexOf(ref)
			if (index === -1) this.childNodes.push(node)
			else this.childNodes.splice(index, 0, node)
		}
		return node
	}

	removeChild<T extends MiniNode>(node: T): T {
		const index = this.childNodes.indexOf(node)
		if (index !== -1) this.childNodes.splice(index, 1)
		node.parentNode = null
		return node
	}

	remove() {
		this.parentNode?.removeChild(this)
	}

	contains(other: MiniNode | null): boolean {
		let node: MiniNode | null = other
		while (node) {
			if (node === this) return true
			node = node.parentNode
		}
		return false
	}

	get textContent(): string {
		return this.childNodes.map((node) => node.textContent).join('')
	}

	set textContent(value: string) {
		this.childNodes = []
		if (value) this.appendChild(new MiniText(value, this.ownerDocument))
	}

	addEventListener(
		type: string,
		listener: EventListenerOrEventListenerObject | null,
		options?: boolean | { capture?: boolean },
	) {
		if (!listener) return
		const capture =
			typeof options === 'boolean' ? options : (options?.capture ?? false)
		this.listeners.push({ type, listener, capture })
	}

	removeEventListener(
		type: string,
		listener: EventListenerOrEventListenerObject | null,
		options?: boolean | { capture?: boolean },
	) {
		if (!listener) return
		const capture =
			typeof options === 'boolean' ? options : (options?.capture ?? false)
		this.listeners = this.listeners.filter(
			(entry) =>
				!(
					entry.type === type &&
					entry.listener === listener &&
					entry.capture === capture
				),
		)
	}

	dispatchEvent(event: MiniEvent): boolean {
		if (!event.target) event.target = this
		// 构造从 window -> document -> ... -> target 的完整路径
		const path: MiniNode[] = []
		let node: MiniNode | null = this
		while (node) {
			path.unshift(node)
			node = node.parentNode
		}
		const doc = this.ownerDocument
		if (!path.includes(doc)) path.unshift(doc)
		const win = doc.defaultView as unknown as MiniNode | null
		if (win && !path.includes(win)) path.unshift(win)

		// 捕获阶段：从顶端向下到 target
		for (let index = 0; index < path.length - 1; index++) {
			if (event.propagationStopped) break
			const current = path[index]
			if (!current) continue
			invokeListeners(current, event, true)
		}
		// 目标阶段：先捕获监听后冒泡监听（DOM 规范简化为全部触发）
		const target = path[path.length - 1]
		if (!event.propagationStopped && target) {
			invokeListeners(target, event, true)
			if (!event.immediatePropagationStopped)
				invokeListeners(target, event, false)
		}
		// 冒泡阶段
		if (event.bubbles && !event.propagationStopped) {
			for (let index = path.length - 2; index >= 0; index--) {
				if (event.propagationStopped) break
				const current = path[index]
				if (!current) continue
				invokeListeners(current, event, false)
			}
		}
		return !event.defaultPrevented
	}
}

function invokeListeners(node: MiniNode, event: MiniEvent, capture: boolean) {
	event.currentTarget = node
	for (const entry of [...node.listeners]) {
		if (entry.type !== event.type || entry.capture !== capture) continue
		if (event.immediatePropagationStopped) break
		if (typeof entry.listener === 'function') {
			;(entry.listener as unknown as (e: MiniEvent) => void)(event)
		} else {
			;(
				entry.listener as unknown as { handleEvent(e: MiniEvent): void }
			).handleEvent(event)
		}
	}
}

class MiniText extends MiniNode {
	data: string
	constructor(data: string, ownerDocument: MiniDocument) {
		super(3, ownerDocument)
		this.data = data
	}

	// react-dom 的 setTextContent 走 nodeValue 赋值（单文本子节点快径）——
	// DOM 规范里 CharacterData 的 nodeValue 就是 data 的别名。
	get nodeValue(): string {
		return this.data
	}
	set nodeValue(value: string) {
		this.data = value
	}
	get nodeName(): string {
		return '#text'
	}

	override get textContent(): string {
		return this.data
	}
	override set textContent(value: string) {
		this.data = value
	}
}

class MiniComment extends MiniNode {
	data: string
	constructor(data: string, ownerDocument: MiniDocument) {
		super(8, ownerDocument)
		this.data = data
	}

	get nodeName(): string {
		return '#comment'
	}

	override get textContent(): string {
		return this.data
	}
	override set textContent(value: string) {
		this.data = value
	}
}

class MiniFragment extends MiniNode {
	constructor(ownerDocument: MiniDocument) {
		super(11, ownerDocument)
	}
}

class MiniStyleDeclaration {
	private backing = new Map<string, string>()
	setProperty(name: string, value: string) {
		this.backing.set(name, value)
	}
	getPropertyValue(name: string) {
		return this.backing.get(name) ?? ''
	}
	removeProperty(name: string) {
		this.backing.delete(name)
	}
	get cssText() {
		return [...this.backing.entries()].map(([k, v]) => `${k}: ${v};`).join(' ')
	}
	set cssText(text: string) {
		this.backing.clear()
		for (const part of text.split(';')) {
			const [name, ...rest] = part.split(':')
			if (name && rest.length)
				this.backing.set(name.trim(), rest.join(':').trim())
		}
	}
}

// 动态代理 style：支持 style.width / style.paddingTop 直读直写
function createStyle(): CSSStyleDeclaration {
	const decl = new MiniStyleDeclaration()
	return new Proxy(decl, {
		get(target, prop: string) {
			if (prop in target) {
				const value = (target as unknown as Record<string, unknown>)[prop]
				return typeof value === 'function' ? value.bind(target) : value
			}
			if (typeof prop === 'string') {
				const dashed = prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)
				return target.getPropertyValue(dashed)
			}
			return undefined
		},
		set(target, prop: string, value) {
			if (prop === 'cssText') {
				target.cssText = String(value)
				return true
			}
			const dashed = String(prop).replace(
				/[A-Z]/g,
				(c) => `-${c.toLowerCase()}`,
			)
			target.setProperty(dashed, String(value))
			return true
		},
	}) as unknown as CSSStyleDeclaration
}

type MiniClassList = {
	contains(name: string): boolean
	add(...names: string[]): void
	remove(...names: string[]): void
	toggle(name: string, force?: boolean): boolean
}

/** 简单选择器匹配：tag、[attr]、[attr="val"]、.class、#id、后代/逗号组合 */
function parseSimpleSelector(part: string): (el: MiniElement) => boolean {
	const matchers: ((el: MiniElement) => boolean)[] = []
	const segments: { kind: string; value: string }[] = []
	let rest = part.trim()
	while (rest.length) {
		if (rest.startsWith('.')) {
			const end = rest.slice(1).search(/[.#[]/) + 1
			const value = end === 0 ? rest.slice(1) : rest.slice(1, end)
			segments.push({ kind: 'class', value })
			rest = end === 0 ? '' : rest.slice(end)
		} else if (rest.startsWith('#')) {
			const end = rest.slice(1).search(/[.#[]/) + 1
			const value = end === 0 ? rest.slice(1) : rest.slice(1, end)
			segments.push({ kind: 'id', value })
			rest = end === 0 ? '' : rest.slice(end)
		} else if (rest.startsWith('[')) {
			const close = rest.indexOf(']')
			const inner = rest.slice(1, close)
			const eq = inner.indexOf('=')
			if (eq === -1) segments.push({ kind: 'attr', value: inner.trim() })
			else {
				const name = inner.slice(0, eq).trim()
				const value = inner
					.slice(eq + 1)
					.trim()
					.replace(/^["']|["']$/g, '')
				segments.push({ kind: 'attrEq', value: `${name}${value}` })
			}
			rest = rest.slice(close + 1)
		} else {
			const end = rest.search(/[.#[]/)
			const value = end === -1 ? rest : rest.slice(0, end)
			segments.push({ kind: 'tag', value: value.toLowerCase() })
			rest = end === -1 ? '' : rest.slice(end)
		}
	}
	for (const segment of segments) {
		if (segment.kind === 'tag')
			matchers.push((el) => el.tagName.toLowerCase() === segment.value)
		else if (segment.kind === 'class')
			matchers.push((el) => el.classList.contains(segment.value))
		else if (segment.kind === 'id')
			matchers.push((el) => el.getAttribute('id') === segment.value)
		else if (segment.kind === 'attr')
			matchers.push((el) => el.hasAttribute(segment.value))
		else if (segment.kind === 'attrEq') {
			const [name, value] = segment.value.split('')
			matchers.push((el) => el.getAttribute(name ?? '') === value)
		}
	}
	return (el) => matchers.every((fn) => fn(el))
}

function compileSelector(selector: string): (el: MiniElement) => boolean {
	// 支持逗号分组
	const groups = selector.split(',').map((group) => group.trim())
	const groupMatchers = groups.map((group) => {
		// 支持后代选择器（以空白分隔）
		const parts = group.split(/\s+/).filter(Boolean)
		const partMatchers = parts.map(parseSimpleSelector)
		return (el: MiniElement): boolean => {
			// 从最右向左匹配
			if (!partMatchers[partMatchers.length - 1]?.(el)) return false
			let current: MiniElement | null = el.parentElement
			for (let index = partMatchers.length - 2; index >= 0; index--) {
				const matcher = partMatchers[index]
				if (!matcher) continue
				let found: MiniElement | null = null
				let scan: MiniElement | null = current
				while (scan) {
					if (matcher(scan)) {
						found = scan
						break
					}
					scan = scan.parentElement
				}
				if (!found) return false
				current = found.parentElement
			}
			return true
		}
	})
	return (el) => groupMatchers.some((fn) => fn(el))
}

class MiniElement extends MiniNode {
	tagName: string
	attributes = new Map<string, string>()

	getAttributeNames(): string[] {
		return [...this.attributes.keys()]
	}

	getAttributeNode(name: string) {
		return this.attributes.has(name)
			? { name, value: this.attributes.get(name) ?? '' }
			: null
	}
	style: CSSStyleDeclaration = createStyle()
	classList: MiniClassList
	dataset: Record<string, string> = new Proxy({} as Record<string, string>, {
		get: (_target, prop: string) => {
			return (
				this.getAttribute(
					`data-${String(prop).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`,
				) ?? undefined
			)
		},
		set: (_target, prop: string, value) => {
			this.setAttribute(
				`data-${String(prop).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`,
				String(value),
			)
			return true
		},
	})

	constructor(tagName: string, ownerDocument: MiniDocument) {
		super(1, ownerDocument)
		this.tagName = tagName.toUpperCase()

		const self = this
		this.classList = {
			contains(name) {
				return (self.getAttribute('class') ?? '').split(/\s+/).includes(name)
			},
			add(...names) {
				const current = new Set(
					(self.getAttribute('class') ?? '').split(/\s+/).filter(Boolean),
				)
				for (const name of names) current.add(name)
				self.setAttribute('class', [...current].join(' '))
			},
			remove(...names) {
				const current = new Set(
					(self.getAttribute('class') ?? '').split(/\s+/).filter(Boolean),
				)
				for (const name of names) current.delete(name)
				self.setAttribute('class', [...current].join(' '))
			},
			toggle(name, force) {
				const has = this.contains(name)
				const shouldAdd = force ?? !has
				if (shouldAdd) this.add(name)
				else this.remove(name)
				return shouldAdd
			},
		}
	}

	get nodeName(): string {
		return this.tagName
	}

	get className(): string {
		return this.getAttribute('class') ?? ''
	}

	set className(value: string) {
		this.setAttribute('class', value)
	}

	get id(): string {
		return this.getAttribute('id') ?? ''
	}

	set id(value: string) {
		this.setAttribute('id', value)
	}

	getAttribute(name: string): string | null {
		return this.attributes.has(name)
			? (this.attributes.get(name) ?? null)
			: null
	}

	setAttribute(name: string, value: string) {
		this.attributes.set(name, String(value))
	}

	removeAttribute(name: string) {
		this.attributes.delete(name)
	}

	hasAttribute(name: string): boolean {
		return this.attributes.has(name)
	}

	get children(): MiniElement[] {
		return this.childNodes.filter(
			(node): node is MiniElement => node instanceof MiniElement,
		)
	}

	get innerHTML(): string {
		return this.childNodes.map((node) => serializeNode(node)).join('')
	}

	set innerHTML(html: string) {
		// 测试里只用于清空（innerHTML = ''），不支持完整 HTML 解析
		if (html !== '') throw new Error('MiniDOM only supports innerHTML = ""')
		this.childNodes = []
	}

	get outerHTML(): string {
		return serializeNode(this)
	}

	getBoundingClientRect() {
		return {
			x: 0,
			y: 0,
			left: 0,
			top: 0,
			right: 0,
			bottom: 0,
			width: 0,
			height: 0,
			toJSON: () => ({}),
		}
	}

	get offsetWidth() {
		return 0
	}

	get offsetHeight() {
		return 0
	}

	get clientHeight() {
		return 0
	}

	get clientWidth() {
		return 0
	}

	get scrollHeight() {
		return 0
	}

	get scrollWidth() {
		return 0
	}

	scrollTop = 0
	scrollLeft = 0

	focus() {
		this.ownerDocument.setActiveElement(this)
	}

	blur() {
		if (this.ownerDocument.activeElement === this)
			this.ownerDocument.setActiveElement(null)
	}

	click() {
		// checkbox/radio 先翻转 checked，再派发冒泡的 click 事件（与浏览器一致）。
		// 浏览器原生翻转不走属性 setter（React 的 valueTracker 不会被同步），
		// 这里同样直接写底层存储，让 React 在 click 事件里检测到 checked 变化。
		if (this instanceof MiniInputElement) {
			const protoChecked = Object.getOwnPropertyDescriptor(
				MiniInputElement.prototype,
				'checked',
			)
			const setRaw = (el: MiniInputElement, next: boolean) =>
				protoChecked?.set?.call(el, next)
			// 原型 setter 只写底层 storage；但实例级 tracker 覆盖在实例上，
			// 所以这里通过内部 backing 直接改。
			if (this.type === 'checkbox') {
				writeCheckedBacking(this, !readCheckedBacking(this))
			} else if (this.type === 'radio' && !readCheckedBacking(this)) {
				writeCheckedBacking(this, true)
				void setRaw
				// 同名单选互斥
				const root: MiniNode = this.ownerDocument
				for (const el of collectElements(root)) {
					if (
						el instanceof MiniInputElement &&
						el !== this &&
						el.type === 'radio' &&
						el.getAttribute('name') !== null &&
						el.getAttribute('name') === this.getAttribute('name')
					)
						writeCheckedBacking(el, false)
				}
			}
		}
		this.dispatchEvent(new MiniMouseEvent('click', { bubbles: true }))
	}

	matches(selector: string): boolean {
		return compileSelector(selector)(this)
	}

	closest(selector: string): MiniElement | null {
		const matcher = compileSelector(selector)
		let node: MiniElement | null = this
		while (node) {
			if (matcher(node)) return node
			node = node.parentElement
		}
		return null
	}

	querySelector(selector: string): MiniElement | null {
		const matcher = compileSelector(selector)
		for (const el of collectElements(this)) {
			if (el !== this && matcher(el)) return el
		}
		return null
	}

	querySelectorAll(selector: string): MiniElement[] {
		const matcher = compileSelector(selector)
		return collectElements(this).filter((el) => el !== this && matcher(el))
	}
}

function collectElements(root: MiniNode): MiniElement[] {
	const result: MiniElement[] = []
	const walk = (node: MiniNode) => {
		if (node instanceof MiniElement) result.push(node)
		for (const child of node.childNodes) walk(child)
	}
	walk(root)
	return result
}

function escapeAttr(value: string) {
	return value
		.replace(/&/g, '&amp;')
		.replace(/"/g, '&quot;')
		.replace(/</g, '&lt;')
}

function escapeText(value: string) {
	return value.replace(/&/g, '&amp;').replace(/</g, '&lt;')
}

function serializeNode(node: MiniNode): string {
	if (node instanceof MiniText) return escapeText(node.data)
	if (node instanceof MiniComment) return `<!--${node.data}-->`
	if (node instanceof MiniElement) {
		const attrs = [...node.attributes.entries()]
			.map(([name, value]) => ` ${name}="${escapeAttr(value)}"`)
			.join('')
		const tag = node.tagName.toLowerCase()
		const styleText = node.style.cssText
		const styleAttr = styleText ? ` style="${escapeAttr(styleText)}"` : ''
		const voids = ['input', 'br', 'img', 'hr', 'meta', 'link']
		if (voids.includes(tag)) return `<${tag}${attrs}${styleAttr}>`
		return `<${tag}${attrs}${styleAttr}>${node.innerHTML}</${tag}>`
	}
	return node.childNodes.map(serializeNode).join('')
}

class MiniInputElement extends MiniElement {
	_valueBacking = ''
	_checkedBacking = false
	placeholder = ''

	constructor(ownerDocument: MiniDocument) {
		super('input', ownerDocument)
	}

	// input.type 与 type 特性互相反射（React 以属性赋值，选择器按特性匹配）
	get type(): string {
		return this.getAttribute('type') ?? 'text'
	}

	set type(next: string) {
		this.setAttribute('type', next)
	}

	get disabled(): boolean {
		return this.hasAttribute('disabled')
	}

	set disabled(next: boolean) {
		if (next) this.setAttribute('disabled', '')
		else this.removeAttribute('disabled')
	}

	get value(): string {
		return this._valueBacking
	}

	set value(next: string) {
		this._valueBacking = next
	}

	get checked(): boolean {
		return this._checkedBacking
	}

	set checked(next: boolean) {
		this._checkedBacking = next
	}
}

function readCheckedBacking(el: MiniInputElement): boolean {
	return el._checkedBacking
}

function writeCheckedBacking(el: MiniInputElement, next: boolean) {
	el._checkedBacking = next
}

class MiniButtonElement extends MiniElement {
	constructor(ownerDocument: MiniDocument) {
		super('button', ownerDocument)
	}
	get disabled(): boolean {
		return this.hasAttribute('disabled')
	}
	set disabled(next: boolean) {
		if (next) this.setAttribute('disabled', '')
		else this.removeAttribute('disabled')
	}

	get type(): string {
		return this.getAttribute('type') ?? 'submit'
	}
	set type(value: string) {
		this.setAttribute('type', value)
	}
}

class MiniOptionElement extends MiniElement {
	selected = false
	defaultSelected = false
	disabled = false
	constructor(ownerDocument: MiniDocument) {
		super('option', ownerDocument)
	}
	get value(): string {
		const attr = this.getAttribute('value')
		return attr !== null ? attr : this.textContent
	}
	set value(next: string) {
		this.setAttribute('value', next)
	}
}

class MiniSelectElement extends MiniElement {
	disabled = false
	multiple = false
	constructor(ownerDocument: MiniDocument) {
		super('select', ownerDocument)
	}
	get options(): MiniOptionElement[] {
		return collectElements(this).filter(
			(el): el is MiniOptionElement => el instanceof MiniOptionElement,
		)
	}
	get value(): string {
		const hit = this.options.find((option) => option.selected)
		return (hit ?? this.options[0])?.value ?? ''
	}
	set value(next: string) {
		// 浏览器语义：设置 value 会选中匹配的 option
		for (const option of this.options) option.selected = option.value === next
	}
}

class MiniTextAreaElement extends MiniElement {
	value = ''
	disabled = false
	constructor(ownerDocument: MiniDocument) {
		super('textarea', ownerDocument)
	}
}

class MiniDocument extends MiniNode {
	// React 的 isEventSupported 用 'oninput' in document 探测事件支持：
	// 直接置 null 表示支持（浏览器里这些就是 null 初始值）。
	oninput: null = null
	onchange: null = null
	onclick: null = null
	onkeydown: null = null
	onfocusin: null = null
	onfocusout: null = null

	get nodeName(): string {
		return '#document'
	}

	documentElement: MiniElement
	body: MiniElement
	head: MiniElement
	defaultView: MiniWindow | null = null
	private innerActiveElement: MiniElement | null = null

	constructor() {
		super(9, null as unknown as MiniDocument)
		this.ownerDocument = this
		this.documentElement = new MiniElement('html', this)
		this.head = new MiniElement('head', this)
		this.body = new MiniElement('body', this)
		this.documentElement.appendChild(this.head)
		this.documentElement.appendChild(this.body)
		this.appendChild(this.documentElement)
	}

	get activeElement(): MiniElement | null {
		return this.innerActiveElement
	}

	setActiveElement(el: MiniElement | null) {
		this.innerActiveElement = el
	}

	createElement(tagName: string): MiniElement {
		const tag = tagName.toLowerCase()
		if (tag === 'input') return new MiniInputElement(this)
		if (tag === 'button') return new MiniButtonElement(this)
		if (tag === 'select') return new MiniSelectElement(this)
		if (tag === 'option') return new MiniOptionElement(this)
		if (tag === 'textarea') return new MiniTextAreaElement(this)
		return new MiniElement(tag, this)
	}

	createElementNS(_ns: string, tagName: string): MiniElement {
		return this.createElement(tagName)
	}

	createTextNode(data: string): MiniText {
		return new MiniText(data, this)
	}

	createComment(data: string): MiniComment {
		return new MiniComment(data, this)
	}

	createDocumentFragment(): MiniFragment {
		return new MiniFragment(this)
	}

	querySelector(selector: string): MiniElement | null {
		return this.documentElement.querySelector(selector)
	}

	querySelectorAll(selector: string): MiniElement[] {
		return this.documentElement.querySelectorAll(selector)
	}
}

class MiniWindow {
	document: MiniDocument
	listeners: MiniListener[] = []
	innerWidth = 1024
	innerHeight = 768
	parentNode: MiniNode | null = null
	nodeType = 0
	childNodes: MiniNode[] = []
	// React 在 window 上读取构造器（HTMLIFrameElement 等）做 instanceof 判断
	Event = MiniEvent
	MouseEvent = MiniMouseEvent
	KeyboardEvent = MiniKeyboardEvent
	FocusEvent = MiniFocusEvent
	InputEvent = MiniInputEvent
	CustomEvent = MiniCustomEvent
	Node = MiniNode
	Element = MiniElement
	HTMLElement = MiniElement
	HTMLIFrameElement = MiniElement
	HTMLInputElement = MiniInputElement
	HTMLButtonElement = MiniButtonElement
	HTMLSelectElement = MiniSelectElement
	HTMLTextAreaElement = MiniTextAreaElement
	SVGElement = MiniElement
	MutationObserver = MutationObserverStub
	ResizeObserver = ResizeObserverStub

	constructor(document: MiniDocument) {
		this.document = document
	}

	get ownerDocument(): MiniDocument {
		return this.document
	}

	addEventListener(
		type: string,
		listener: EventListenerOrEventListenerObject | null,
		options?: boolean | { capture?: boolean },
	) {
		if (!listener) return
		const capture =
			typeof options === 'boolean' ? options : (options?.capture ?? false)
		this.listeners.push({ type, listener, capture })
	}

	removeEventListener(
		type: string,
		listener: EventListenerOrEventListenerObject | null,
		options?: boolean | { capture?: boolean },
	) {
		if (!listener) return
		const capture =
			typeof options === 'boolean' ? options : (options?.capture ?? false)
		this.listeners = this.listeners.filter(
			(entry) =>
				!(
					entry.type === type &&
					entry.listener === listener &&
					entry.capture === capture
				),
		)
	}

	dispatchEvent(event: MiniEvent): boolean {
		// window 是传播终点：document.body 的冒泡路径在 MiniNode.dispatchEvent 里已包含 window
		event.target = event.target ?? (this as unknown as MiniNode)
		event.currentTarget = this as unknown as MiniNode
		for (const entry of [...this.listeners]) {
			if (entry.type !== event.type) continue
			if (typeof entry.listener === 'function')
				(entry.listener as unknown as (e: MiniEvent) => void)(event)
			else
				(
					entry.listener as unknown as { handleEvent(e: MiniEvent): void }
				).handleEvent(event)
		}
		return !event.defaultPrevented
	}

	// 动态转发到 globalThis：vi.useFakeTimers 替换全局后 window.* 跟随生效
	setTimeout(...args: Parameters<typeof setTimeout>) {
		return globalThis.setTimeout(...args)
	}

	clearTimeout(...args: Parameters<typeof clearTimeout>) {
		return globalThis.clearTimeout(...args)
	}

	setInterval(...args: Parameters<typeof setInterval>) {
		return globalThis.setInterval(...args)
	}

	clearInterval(...args: Parameters<typeof clearInterval>) {
		return globalThis.clearInterval(...args)
	}

	queueMicrotask(callback: () => void) {
		return globalThis.queueMicrotask(callback)
	}

	requestAnimationFrame(callback: () => void) {
		return globalThis.setTimeout(callback, 0)
	}

	cancelAnimationFrame(id: number) {
		globalThis.clearTimeout(id)
	}

	getComputedStyle(): Record<string, string> {
		return new Proxy({} as Record<string, string>, {
			get: () => '',
		})
	}
}

class ResizeObserverStub {
	observe() {}
	unobserve() {}
	disconnect() {}
}

class MutationObserverStub {
	observe() {}
	disconnect() {}
	takeRecords() {
		return []
	}
}

// ---- 构建并注入全局 DOM ----
const miniDocument = new MiniDocument()
const miniWindow = new MiniWindow(miniDocument)
miniDocument.defaultView = miniWindow

const g = globalThis as Record<string, unknown>
const globals: Record<string, unknown> = {
	window: miniWindow,
	document: miniDocument,
	HTMLElement: MiniElement,
	Element: MiniElement,
	Node: MiniNode,
	Text: MiniText,
	Comment: MiniComment,
	DocumentFragment: MiniFragment,
	HTMLInputElement: MiniInputElement,
	HTMLButtonElement: MiniButtonElement,
	HTMLSelectElement: MiniSelectElement,
	HTMLTextAreaElement: MiniTextAreaElement,
	HTMLOptionElement: MiniOptionElement,
	SVGElement: MiniElement,
	HTMLDialogElement: MiniElement,
	HTMLTemplateElement: MiniElement,
	HTMLAnchorElement: MiniElement,
	ShadowRoot: MiniFragment,
	Event: MiniEvent,
	MouseEvent: MiniMouseEvent,
	KeyboardEvent: MiniKeyboardEvent,
	FocusEvent: MiniFocusEvent,
	InputEvent: MiniInputEvent,
	CustomEvent: MiniCustomEvent,
	ResizeObserver: ResizeObserverStub,
	MutationObserver: MutationObserverStub,
	getComputedStyle: () => miniWindow.getComputedStyle(),
	requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
	cancelAnimationFrame: (id: number) => clearTimeout(id),
	IS_REACT_ACT_ENVIRONMENT: true,
}
for (const [key, value] of Object.entries(globals)) {
	try {
		Object.defineProperty(g, key, {
			value,
			configurable: true,
			writable: true,
		})
	} catch {
		// Node 自带的只读全局（如 navigator）跳过
	}
}
