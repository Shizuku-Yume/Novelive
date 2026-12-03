import type { WorkSettings } from '@novelive/format/model'
import { useRef } from 'react'
import { Button } from '../../components/Button'
import { Modal } from '../../components/Modal'
import { OverlayScrollbar } from '../../components/ScrollArea'
import { scoped } from '../../i18n'
import { RichText } from './RichText'
import { parseSentenceLines } from './sentence-lines'
import type { EditorCompare } from './useEditorActions'

const t = scoped('editor')

/**
 * ED-7 stale_revision 对比视图：章节在编辑期间被外部（Agent 重写、
 * 另一窗口、制作流水线）改动，自动重base失败后的最后退路。
 * 左边是服务器最新版本，右边是创作者的未保存草稿——两句一句对照，
 * 创作者选择采用哪边；草稿永远不会被静默丢弃。
 */
export function CompareModal({
	compare,
	customMarks,
	onResolve,
	onClose,
}: {
	compare: EditorCompare | undefined
	customMarks: WorkSettings['customMarks']
	onResolve(choice: 'mine' | 'latest'): void
	onClose(): void
}) {
	const rows = compare ? alignRows(compare.latest, compare.draft) : []
	const gridRef = useRef<HTMLDivElement>(null)
	return (
		<Modal
			open={compare !== undefined}
			title={t('本章已被修改，对照两个版本')}
			onClose={onClose}
			width={720}
			footer={
				<>
					<Button variant="ghost" onClick={() => onResolve('latest')}>
						{t('载入最新版本（草稿复制到剪贴板）')}
					</Button>
					<Button variant="primary" onClick={() => onResolve('mine')}>
						{t('采用我的版本（覆盖他们的改动）')}
					</Button>
				</>
			}
		>
			<p className="editor-compare-note">
				{t(
					'编辑期间本章在别处被修改了。对照两边：左边是最新版本，右边是你的草稿。采用我的版本会用草稿覆盖左边的新增和修改；对方调整过的行顺序保持不变。',
				)}
			</p>
			<div className="editor-compare-shell">
				<div ref={gridRef} className="editor-compare-grid nl-scroll-hidden">
					<section className="editor-compare-column" aria-label={t('最新版本')}>
						<span className="editor-compare-head">{t('最新版本')}</span>
						{rows.map((row) => (
							<CompareLine
								key={`l${row.key}`}
								raw={row.latest}
								other={row.draft}
								customMarks={customMarks}
							/>
						))}
					</section>
					<section className="editor-compare-column" aria-label={t('我的草稿')}>
						<span className="editor-compare-head">{t('我的草稿')}</span>
						{rows.map((row) => (
							<CompareLine
								key={`r${row.key}`}
								raw={row.draft}
								other={row.latest}
								customMarks={customMarks}
							/>
						))}
					</section>
				</div>
				<OverlayScrollbar targetRef={gridRef} />
			</div>
		</Modal>
	)
}

function CompareLine({
	raw,
	other,
	customMarks,
}: {
	raw: string | undefined
	other: string | undefined
	customMarks: WorkSettings['customMarks']
}) {
	if (raw === undefined) return <div className="editor-compare-line" />
	const changed = raw !== other
	const sentence = parseSentenceLines(raw)[0]
	return (
		<div className="editor-compare-line" data-changed={changed || undefined}>
			{sentence ? (
				<RichText src={sentence.text} base="list" customMarks={customMarks} />
			) : (
				<span className="editor-compare-raw">{raw.trim() || ' '}</span>
			)}
		</div>
	)
}

/** 逐行对齐两个版本：相同行配对，长度差用 undefined 补齐。 */
function alignRows(
	latest: string,
	draft: string,
): { key: number; latest: string | undefined; draft: string | undefined }[] {
	const a = latest.split(/\r\n?|\n/)
	const b = draft.split(/\r\n?|\n/)
	const rows: {
		key: number
		latest: string | undefined
		draft: string | undefined
	}[] = []
	const total = Math.max(a.length, b.length)
	for (let index = 0; index < total; index++)
		rows.push({ key: index, latest: a[index], draft: b[index] })
	return rows
}
