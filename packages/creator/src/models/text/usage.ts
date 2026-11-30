import type { Usage } from '@earendil-works/pi-ai'

export const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
export const noUsage: Usage = {
	...zeroCost,
	totalTokens: 0,
	cost: { ...zeroCost, total: 0 },
}

export function sumUsage(first: Usage, last: Usage): Usage {
	return {
		input: first.input + last.input,
		output: first.output + last.output,
		cacheRead: first.cacheRead + last.cacheRead,
		cacheWrite: first.cacheWrite + last.cacheWrite,
		...(first.cacheWrite1h !== undefined || last.cacheWrite1h !== undefined
			? { cacheWrite1h: (first.cacheWrite1h ?? 0) + (last.cacheWrite1h ?? 0) }
			: {}),
		...(first.reasoning !== undefined || last.reasoning !== undefined
			? { reasoning: (first.reasoning ?? 0) + (last.reasoning ?? 0) }
			: {}),
		totalTokens: first.totalTokens + last.totalTokens,
		cost: {
			input: first.cost.input + last.cost.input,
			output: first.cost.output + last.cost.output,
			cacheRead: first.cost.cacheRead + last.cost.cacheRead,
			cacheWrite: first.cost.cacheWrite + last.cost.cacheWrite,
			total: first.cost.total + last.cost.total,
			totalFromProvider:
				first.cost.totalFromProvider === true &&
				last.cost.totalFromProvider === true,
		},
	}
}
