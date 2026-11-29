import { getEncoding } from 'js-tiktoken'

const framingAllowance = 1024
// js-tiktoken's BPE is quadratic in the length of one pre-tokenized piece:
// 16k unbroken CJK characters take minutes in one call. Encoding 128-unit
// slices bounds that at ~1s and overcounts by at most one token per slice.
const sliceLength = 128
let encodings: ReturnType<typeof getEncoding>[] | undefined

/** Tokens to reserve for a request: tokenizer estimate of the input plus the output cap. */
export function reserveTokenFields(fields: string[], outputCap: number) {
	encodings ??= [getEncoding('o200k_base'), getEncoding('cl100k_base')]
	const estimatedTokens = Math.max(
		...encodings.map((encoding) => {
			let sum = 0
			for (const field of fields)
				for (let i = 0; i < field.length; i += sliceLength)
					sum += encoding.encode(field.slice(i, i + sliceLength), [], []).length
			return sum
		}),
	)
	return Math.ceil((estimatedTokens * 115) / 100) + framingAllowance + outputCap
}
