import type { AgentTool } from '@earendil-works/pi-agent-core'
import { listAssetsTool, viewAssetTool } from './assets'
import { readBibleEntryTool, searchBibleTool } from './bible'
import { diffVersionsTool } from './diff'
import { getProductionIssuesTool } from './issues'
import type { ReadToolsOptions } from './options'
import { getWorkOverviewTool } from './overview'
import { readRulesTool } from './rules'
import { readScriptTool } from './script'
import { readSourceTool, searchSourceTool } from './source'
import { readTraceTool } from './trace'

/* ---- assembly ---- */

export function readTools(options: ReadToolsOptions): AgentTool[] {
	return [
		getWorkOverviewTool(options),
		searchSourceTool(options),
		readSourceTool(options),
		readScriptTool(options),
		searchBibleTool(options),
		readBibleEntryTool(options),
		listAssetsTool(options),
		viewAssetTool(options),
		getProductionIssuesTool(options),
		readRulesTool(options),
		diffVersionsTool(options),
		readTraceTool(options),
	]
}

export type { ReadToolsOptions } from './options'
export { readTraceTool } from './trace'
