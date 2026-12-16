import { getEncoding, type Tiktoken } from 'js-tiktoken'

const framingAllowance = 1024
// js-tiktoken's BPE is quadratic in the length of one pre-tokenized piece:
// 16k unbroken CJK characters take minutes in one call. Encoding 128-unit
// slices bounds that at ~1s and overcounts by at most one token per slice.
const sliceLength = 128
let encodings: Tiktoken[] | undefined

/**
 * The repository's one token estimator: the maximum over the two encodings
 * the supported endpoints use (o200k_base, cl100k_base), plus the 15%
 * estimation margin provider accounting is charged against.
 */
export function estimateTokens(text: string): number {
	encodings ??= [getEncoding('o200k_base'), getEncoding('cl100k_base')]
	const estimatedTokens = Math.max(
		...encodings.map((encoding) => {
			let sum = 0
			for (let i = 0; i < text.length; i += sliceLength)
				sum += encoding.encode(text.slice(i, i + sliceLength), [], []).length
			return sum
		}),
	)
	return Math.ceil((estimatedTokens * 115) / 100)
}

/** Tokens to reserve for a request: tokenizer estimate of the input plus the output cap. */
export function reserveTokenFields(fields: string[], outputCap: number) {
	const estimatedTokens = fields.reduce(
		(total, field) => total + estimateTokens(field),
		0,
	)
	return estimatedTokens + framingAllowance + outputCap
}
