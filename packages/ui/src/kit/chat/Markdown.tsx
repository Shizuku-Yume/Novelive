import { type Components, Streamdown, type StreamdownProps } from 'streamdown'
import { ScrollArea } from '../layout/ScrollArea'
import styles from './Markdown.module.css'

// 不启用默认的 HTML 解析插件。图片只保留替代文字，链接只接受绝对 HTTP(S) 地址。
const rehypePlugins: StreamdownProps['rehypePlugins'] = []
const components: Components = {
	img: ({ alt }) => alt,
	a: ({ href, children }) => {
		if (!href || !/^https?:\/\//iu.test(href)) return children
		const url = URL.parse(href)
		if (!url?.hostname || url.username || url.password) return children
		return (
			<a
				data-chat-link=""
				href={url.href}
				title={url.href}
				target="_blank"
				rel="noopener noreferrer"
				onClick={(event) => {
					if (!event.isTrusted) event.preventDefault()
				}}
			>
				{children}
			</a>
		)
	},
	strong: ({ children }) => <strong>{children}</strong>,
	code: ({ children }) => <code>{children}</code>,
	pre: ({ children }) => (
		<ScrollArea direction="horizontal">
			<pre>{children}</pre>
		</ScrollArea>
	),
	table: ({ children }) => (
		<ScrollArea direction="horizontal">
			<table>{children}</table>
		</ScrollArea>
	),
}

const streamingComponents: Components = {
	...components,
	p: ({ children }) => <p className="ink-shimmer">{children}</p>,
}

export function Markdown({
	text,
	streaming = false,
}: {
	text: string
	streaming?: boolean
}) {
	return (
		<Streamdown
			className={styles.content}
			mode={streaming ? 'streaming' : 'static'}
			isAnimating={streaming}
			rehypePlugins={rehypePlugins}
			skipHtml
			controls={false}
			components={streaming ? streamingComponents : components}
		>
			{text}
		</Streamdown>
	)
}
