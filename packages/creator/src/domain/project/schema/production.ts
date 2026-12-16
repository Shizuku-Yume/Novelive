import type { SchemaFragment } from './types'

// 每次投影和对应行同时标记序号。增量只查询当前读模型，不保留可恢复的历史。
function mark(table: string, scope: string, columns: string, remove = false) {
	return ['INSERT', 'UPDATE OF ' + columns, ...(remove ? ['DELETE'] : [])].map(
		(action, i) => {
			const row = action === 'DELETE' ? 'OLD' : 'NEW'
			return `CREATE TRIGGER board_${table}_${i} AFTER ${action} ON ${table} BEGIN
 UPDATE work SET projection_seq=projection_seq+1 WHERE work_id=${row}.work_id;
 UPDATE chapter SET projection_seq=(SELECT projection_seq FROM work WHERE work_id=${row}.work_id)
 WHERE work_id=${row}.work_id AND chapter_id=${row}.${scope};
 END`
		},
	)
}
export const productionSchema: SchemaFragment = {
	id: 'production',
	coreTables: [
		'asset_attempt',
		'asset_resolution',
		'chapter_publication',
		'workflow_step_state',
		'chapter_asset_ref',
	],
	auxiliaryStatements: [
		`CREATE TABLE IF NOT EXISTS bible_object(scope TEXT NOT NULL,domain TEXT NOT NULL,object_id TEXT NOT NULL,path TEXT NOT NULL,body TEXT NOT NULL CHECK(json_valid(body)),PRIMARY KEY(scope,domain,object_id)) STRICT`,
		'CREATE INDEX IF NOT EXISTS bible_page ON bible_object(domain,object_id,scope)',
		'CREATE INDEX IF NOT EXISTS bible_file ON bible_object(path)',
	],
	statements: [
		`CREATE TABLE asset_attempt(
 attempt_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, execution_id TEXT NOT NULL,
 work_id TEXT NOT NULL REFERENCES work ON DELETE CASCADE, asset_id TEXT NOT NULL,
 item_id TEXT NOT NULL, input_ref TEXT NOT NULL CHECK(json_valid(input_ref)), chapter_id TEXT, scene_id TEXT, usage TEXT NOT NULL,
 session_id TEXT, supervisor_id TEXT, batch_id TEXT, request_key TEXT, provider_ref TEXT,
 status TEXT NOT NULL, error_ref TEXT, output_ref TEXT, candidate_id TEXT, instruction TEXT, timing TEXT,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
 ) STRICT`,
		'CREATE INDEX attempts_target ON asset_attempt(work_id,asset_id,created_at)',
		'CREATE INDEX attempts_execution ON asset_attempt(work_id,execution_id,status)',
		`CREATE TRIGGER attempt_request AFTER UPDATE OF provider_ref ON model_request BEGIN UPDATE asset_attempt SET provider_ref=NEW.provider_ref WHERE request_key=NEW.request_key; END`,
		'CREATE INDEX attempts_task ON asset_attempt(work_id,task_id)',
		"CREATE INDEX asset_assignment ON asset(work_id,json_extract(metadata_json,'$.chapterId'))",
		'CREATE INDEX attempt_chapter ON asset_attempt(work_id,chapter_id,asset_id)',
		'CREATE INDEX attempts_item ON asset_attempt(work_id,item_id,status)',
		`CREATE TABLE asset_resolution(
 work_id TEXT NOT NULL REFERENCES work ON DELETE CASCADE,item_id TEXT NOT NULL,
 failed_attempt_id TEXT PRIMARY KEY REFERENCES asset_attempt ON DELETE CASCADE,
 proposal_id TEXT,claim_id TEXT NOT NULL,choice TEXT NOT NULL,current_attempt_id TEXT,result_ref TEXT
 ) STRICT`,
		`CREATE TABLE chapter_publication(
 publication_id TEXT PRIMARY KEY,work_id TEXT NOT NULL,chapter_id TEXT NOT NULL,chapter_revision INTEGER NOT NULL,
 scene_refs TEXT NOT NULL CHECK(json_valid(scene_refs)),asset_refs TEXT NOT NULL CHECK(json_valid(asset_refs)),
 placeholder_ids TEXT NOT NULL CHECK(json_valid(placeholder_ids)), created_at INTEGER NOT NULL,
 FOREIGN KEY(work_id,chapter_id) REFERENCES chapter ON DELETE CASCADE
 ) STRICT`,
		`CREATE TRIGGER immutable_publication BEFORE UPDATE ON chapter_publication BEGIN SELECT RAISE(ABORT,'已发布的快照不可改写'); END`,
		'CREATE INDEX publications_chapter ON chapter_publication(work_id,chapter_id,chapter_revision)',
		`CREATE TABLE workflow_step_state(
 work_id TEXT NOT NULL REFERENCES work ON DELETE CASCADE,scope_id TEXT NOT NULL,step_id TEXT NOT NULL,
 execution_id TEXT NOT NULL,plan_revision TEXT NOT NULL,settings_revision INTEGER NOT NULL,input_revision INTEGER NOT NULL,
 status TEXT NOT NULL,role TEXT,session_id TEXT,action TEXT,output_ref TEXT,resume_ref TEXT,updated_at INTEGER NOT NULL,
 PRIMARY KEY(work_id,scope_id,step_id)
 ) STRICT`,
		`CREATE TABLE chapter_asset_ref(
 work_id TEXT NOT NULL,chapter_id TEXT NOT NULL,chapter_revision INTEGER NOT NULL,scene_id TEXT NOT NULL,asset_id TEXT NOT NULL,
 required_ref INTEGER NOT NULL,usage TEXT NOT NULL,PRIMARY KEY(work_id,chapter_id,scene_id,asset_id,usage),
 FOREIGN KEY(work_id,chapter_id) REFERENCES chapter ON DELETE CASCADE
 ) STRICT`,
		'CREATE INDEX refs_asset ON chapter_asset_ref(work_id,asset_id,chapter_id)',
		'CREATE INDEX chapter_cursor ON chapter(work_id,participates_in_adaptation,seq,chapter_id)',
		'CREATE INDEX chapter_status_cursor ON chapter(work_id,status,seq,chapter_id)',
		'CREATE INDEX chapter_delta ON chapter(work_id,projection_seq)',
		'CREATE INDEX chapter_items ON crew_item(work_id,chapter_id,status)',
		'CREATE INDEX session_page ON session(work_id,updated_at DESC,session_id)',
		"CREATE INDEX session_card ON session_entry(session_id,json_extract(content_json,'$.card.cardId')) WHERE kind='card'",
		'CREATE INDEX proposal_entry ON proposal(session_id,entry_id)',
		'CREATE INDEX asset_page ON asset(work_id,kind,asset_id)',
		'CREATE INDEX candidate_page ON asset_candidate(work_id,asset_id,group_id,created_at,candidate_id)',
		'CREATE INDEX candidate_targets ON asset_candidate_target(work_id,asset_id,decision,group_id)',
		...mark(
			'chapter',
			'chapter_id',
			'status,published,publication_id,seq,title,revision,participates_in_adaptation',
			true,
		),
		...mark(
			'workflow_step_state',
			'scope_id',
			'status,action,session_id,output_ref,resume_ref',
		),
		...mark(
			'chapter_asset_ref',
			'chapter_id',
			'chapter_revision,required_ref',
			true,
		),
		...mark('asset_attempt', 'chapter_id', 'status,candidate_id'),
		...mark(
			'crew_item',
			'chapter_id',
			'status,reason,target_ref,failed_attempt_id',
		),
		...mark('workflow_gate', 'scope_id', 'status'),
		...mark('workflow_plan', 'scope_id', 'steps_json', true),
		...mark('session', 'anchor_id', 'status,last_entry_id'),
		`CREATE TRIGGER board_work AFTER UPDATE OF status,manual_stop,queue_revision ON work BEGIN
 UPDATE work SET projection_seq=projection_seq+1 WHERE work_id=NEW.work_id;
 END`,
		`CREATE TRIGGER board_asset AFTER UPDATE OF current_content_json,status ON asset BEGIN
 UPDATE work SET projection_seq=projection_seq+1 WHERE work_id=NEW.work_id;
 UPDATE chapter SET projection_seq=(SELECT projection_seq FROM work WHERE work_id=NEW.work_id)
 WHERE work_id=NEW.work_id AND chapter_id IN (SELECT chapter_id FROM chapter_asset_ref WHERE work_id=NEW.work_id AND asset_id=NEW.asset_id);
 END`,
	],
}
