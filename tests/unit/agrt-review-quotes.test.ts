import { describe, expect, it } from 'vitest'
import {
	matchQuote,
	normalizeQuote,
	quoteFuzzyThreshold,
} from '../../packages/creator/src/pipeline/writing/quotes'

describe('normalizeQuote', () => {
	it('folds fullwidth characters and CJK quote marks via NFKC + quote folding', () => {
		expect(normalizeQuote('「你好」“世界”‘test’')).toBe('"你好""世界"\'test\'')
	})

	it('collapses all whitespace runs including ideographic space', () => {
		expect(normalizeQuote('春は　あけぼの。\n やうやう')).toBe(
			'春は あけぼの。 やうやう',
		)
	})

	it('trims surrounding whitespace', () => {
		expect(normalizeQuote('  文本  ')).toBe('文本')
	})
})

describe('matchQuote', () => {
	const paragraph =
		'春はあけぼの。やうやう白くなりゆく山ぎは、すこしあかりて、紫だちたる雲のほそくたなびきたる。'

	it('accepts a verbatim substring exactly', () => {
		expect(matchQuote('やうやう白くなりゆく山ぎは', paragraph)).toEqual({
			ok: true,
			how: 'exact',
		})
	})

	it('accepts a quote whose quote marks differ after normalization', () => {
		const source = '彼女は「行かない」と言った。そして立ち去った。'
		expect(matchQuote('彼女は“行かない”と言った。', source)).toEqual({
			ok: true,
			how: 'exact',
		})
	})

	it('accepts whitespace-only differences exactly after collapsing whitespace', () => {
		const source = '春はあけぼの。 やうやう白くなりゆく'
		expect(matchQuote('春はあけぼの。　やうやう白くなりゆく', source)).toEqual({
			ok: true,
			how: 'exact',
		})
	})

	it('fuzzy-passes quotes that add or drop interior spaces beyond normalization', () => {
		// Spaces inside a CJK run are real edits once both sides are normalized.
		const source = '彼女は「行かない」と言った。\nそして立ち去った。'
		const match = matchQuote('彼女は “行かない” と言った。', source)
		expect(match.ok).toBe(true)
	})

	it('rejects an empty or whitespace-only quote', () => {
		expect(matchQuote('   ', paragraph).ok).toBe(false)
		expect(matchQuote('', paragraph).ok).toBe(false)
	})

	it('accepts small transcription drift inside the fuzzy threshold', () => {
		// 2 edits in a 24-code-unit quote: 2/24 <= quoteFuzzyThreshold.
		const drifted = 'やうやう黒くなりゆく山ぎは、すこしあかり' // 白→黒, plus tail cut
		const match = matchQuote(drifted, paragraph)
		expect(match.ok).toBe(true)
		expect(match.how).toBe('fuzzy')
	})

	it('rejects drift beyond the fuzzy threshold', () => {
		// Rewrite most of the quote: far beyond quoteFuzzyThreshold edits.
		const alien = '全然違う内容の引用で原文には存在しない文章'
		expect(matchQuote(alien, paragraph)).toEqual({ ok: false, how: 'miss' })
	})

	it('scales the edit allowance with quote length via quoteFuzzyThreshold', () => {
		// A 9-code-unit quote allows floor(9 * threshold) = 1 edit.
		const base = 'やうやう白くなりゆ'
		const oneOff = 'やうやう白くなりX'
		expect(normalizeQuote(base).length).toBe(9)
		expect(Math.floor(9 * quoteFuzzyThreshold)).toBe(1)
		expect(matchQuote(oneOff, paragraph).ok).toBe(true)
		// Two edits in a 9-unit quote exceed the allowance.
		const twoOff = 'やうやう白くなXY'
		expect(matchQuote(twoOff, paragraph).ok).toBe(false)
	})

	it('fuzzy-matches a quote inside a much longer paragraph', () => {
		const longParagraph = `${'前書きの文章。'.repeat(40)}${paragraph}${'後書きの文章。'.repeat(40)}`
		const drifted = 'やうやう黒くなりゆく山ぎは'
		expect(matchQuote(drifted, longParagraph).ok).toBe(true)
	})

	it('rejects quotes shorter than the fuzzy minimum edit allowance', () => {
		// Very short quotes have zero allowance: only exact matches pass.
		expect(matchQuote('春は', paragraph).how).toBe('exact')
		expect(matchQuote('春ば', paragraph).ok).toBe(false)
	})
})
