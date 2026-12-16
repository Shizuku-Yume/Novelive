export default {
	ignoreFiles: ['packages/ui/src/styles/tokens.css'],
	plugins: ['./scripts/stylelint-design-guard.mjs'],
	rules: {
		'color-no-hex': true,
		'color-named': 'never',
		'function-disallowed-list': [
			'rgb',
			'rgba',
			'hsl',
			'hsla',
			'hwb',
			'lab',
			'lch',
			'oklab',
			'oklch',
			'color',
		],
		'declaration-property-value-disallowed-list': {
			'/^(?:color|background-color|border(?:-[a-z]+)*-color|outline-color|fill|stroke)$/':
				[
					'/^(?!(?:var|color-mix|light-dark)\\(|(?:transparent|currentcolor|inherit|initial|unset|revert|revert-layer|none)$)[a-z]+$/i',
				],
		},
		'novelive/radius-token-only': true,
		'novelive/no-native-scrollbar': true,
		'novelive/no-pill-radius-full': true,
		'novelive/no-status-dot': true,
		'novelive/no-solid-input-focus-outline': true,
		'novelive/no-transition-all': true,
		'novelive/no-literal-layout-dimension': true,
		'novelive/no-kit-style-override': true,
		'novelive/no-raw-spacing-or-font-size-px': true,
		'novelive/no-font-weight-600': true,
	},
}
