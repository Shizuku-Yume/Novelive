/** 代理与其原始对象的映射：playwright 内部按引用比较 _frame 等对象，传参前必须还原。 */
const RAW_TARGETS = new WeakMap<object, object>()

/** 还原代理包裹的对象；数组与 plain object 递归还原，其余（正则、函数、类实例）原样返回。 */
function unwrap<T>(value: T): T {
	if (!value || typeof value !== 'object') return value
	const raw = RAW_TARGETS.get(value)
	if (raw) return raw as T
	if (Array.isArray(value)) return value.map(unwrap) as T
	const prototype: unknown = Object.getPrototypeOf(value)
	if (prototype === Object.prototype || prototype === null) {
		const copy: Record<string, unknown> = {}
		for (const [key, entry] of Object.entries(value)) copy[key] = unwrap(entry)
		return copy as T
	}
	return value
}

const ACTIONS: Record<string, true> = {
	click: true,
	dblclick: true,
	fill: true,
	press: true,
	pressSequentially: true,
	type: true,
	check: true,
	uncheck: true,
	selectOption: true,
	setInputFiles: true,
	focus: true,
	hover: true,
	scrollIntoViewIfNeeded: true,
}

export class StageDeadline {
	private readonly expires: number

	constructor(
		readonly name: string,
		timeout: number,
	) {
		this.expires = performance.now() + timeout
	}

	get expired() {
		return performance.now() >= this.expires
	}

	remaining(cap = Number.POSITIVE_INFINITY) {
		const ms = this.expires - performance.now()
		if (ms <= 0) throw new Error(`${this.name} 阶段超时。`)
		return Math.min(Math.ceil(ms), cap)
	}

	options(cap = 15_000) {
		return { timeout: this.remaining(cap) }
	}

	page<T extends object>(target: T): T {
		// 返回值中的 thenable 先解出再包：all() 解决的数组经索引/迭代访问时
		// 元素才被包裹，数组里每个 locator 的动作才都带上截止时间。
		const wrap = (value: unknown): unknown => {
			if (!value || (typeof value !== 'object' && typeof value !== 'function'))
				return value
			const then: unknown = Reflect.get(value, 'then')
			if (typeof then === 'function') {
				// playwright 返回原生 Promise，thenable 结构即兑现契约。
				const promise: Promise<unknown> = value as Promise<unknown>
				return promise.then((resolved) => wrap(resolved))
			}
			return this.page(value as object)
		}
		const unwrappedTarget = unwrap(target)
		const proxy = new Proxy(unwrappedTarget, {
			get: (object, property) => {
				const value = Reflect.get(object, property, object)
				if (typeof value !== 'function') return wrap(value)
				return (...args: unknown[]) => {
					const remaining = this.remaining()
					// 传入 playwright 方法的参数一律还原：or/and/filter 内部按引用
					// 比较 _frame，代理对象不还原会被误判为不同 frame。
					const unwrappedArgs = args.map(unwrap)
					if (Object.hasOwn(ACTIONS, property)) {
						const last = unwrappedArgs.at(-1)
						const options =
							last && typeof last === 'object'
								? (last as Record<string, unknown>)
								: {}
						if (unwrappedArgs.length && last === options)
							unwrappedArgs[unwrappedArgs.length - 1] = {
								...options,
								timeout: Math.min(
									Number(options.timeout ?? remaining),
									remaining,
								),
							}
						else unwrappedArgs.push({ timeout: remaining })
					}
					return wrap(Reflect.apply(value, object, unwrappedArgs))
				}
			},
		})
		RAW_TARGETS.set(proxy, unwrappedTarget)
		return proxy
	}
}
