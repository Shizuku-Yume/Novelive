import type { SchemaFragment } from './types'

// 事项以来源唯一，seq 只随业务写入递增；读取不推进流程。
export const decisionsSchema: SchemaFragment = {
	id: 'decisions',
	coreTables: ['workflow_gate', 'gate_part', 'crew_item', 'decision'],
	statements: [
		`CREATE TABLE workflow_gate (
 gate_id TEXT PRIMARY KEY, work_id TEXT NOT NULL REFERENCES work ON DELETE CASCADE,
 scope_kind TEXT NOT NULL,scope_id TEXT NOT NULL, step_id TEXT NOT NULL,
 execution_id TEXT NOT NULL, plan_revision TEXT NOT NULL,
 input_ref TEXT NOT NULL CHECK(json_valid(input_ref)), status TEXT NOT NULL,
 UNIQUE(work_id,scope_kind,scope_id,step_id,execution_id)
 ) STRICT`,
		`CREATE UNIQUE INDEX gate_current ON workflow_gate(work_id,scope_kind,scope_id,step_id) WHERE status!='superseded'`,
		`CREATE TABLE gate_part (
 gate_id TEXT NOT NULL REFERENCES workflow_gate ON DELETE CASCADE,part_id TEXT NOT NULL,
 kind TEXT NOT NULL,target_id TEXT NOT NULL,required INTEGER NOT NULL DEFAULT 1,
 result_revision INTEGER NOT NULL,result_ref TEXT,style_ref TEXT,adopted_ref TEXT,
 inspection TEXT NOT NULL,status TEXT NOT NULL,proposal_id TEXT REFERENCES proposal ON DELETE SET NULL,
 character_id TEXT,outfit_id TEXT, publication_id TEXT, target_ref TEXT NOT NULL,
 draft TEXT, PRIMARY KEY(gate_id,part_id), UNIQUE(gate_id,character_id,outfit_id)
 ) STRICT`,
		`CREATE TABLE crew_item (
 work_id TEXT NOT NULL REFERENCES work ON DELETE CASCADE,item_id TEXT NOT NULL,
 source_kind TEXT NOT NULL,source_id TEXT NOT NULL,status TEXT NOT NULL,
 priority INTEGER NOT NULL DEFAULT 0,blocking_scope TEXT NOT NULL DEFAULT 'none',
 blocked_ids TEXT NOT NULL DEFAULT '[]',target_ref TEXT NOT NULL,owner_route TEXT NOT NULL,
 result_route TEXT,superseded_by TEXT,created_at INTEGER NOT NULL,
 reason TEXT NOT NULL,impact TEXT NOT NULL DEFAULT '',actions TEXT NOT NULL DEFAULT '[]',
 session_id TEXT,chapter_id TEXT,group_id TEXT,failed_attempt_id TEXT,seq INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(work_id,item_id),UNIQUE(work_id,source_kind,source_id)
 ) STRICT`,
		`CREATE INDEX crew_items_status ON crew_item(work_id,status,priority,created_at)`,
		...[
			'INSERT',
			'UPDATE OF status, blocked_ids, target_ref, owner_route, reason, actions, result_route, superseded_by',
		].map(
			(
				operation,
				i,
			) => `CREATE TRIGGER crew_item_seq_${i} AFTER ${operation} ON crew_item BEGIN
 UPDATE work SET items_seq=items_seq+1 WHERE work_id=NEW.work_id;
 UPDATE crew_item SET seq=(SELECT items_seq FROM work WHERE work_id=NEW.work_id) WHERE rowid=NEW.rowid;
 END`,
		),
		`CREATE TABLE decision (
 decision_id TEXT PRIMARY KEY, work_id TEXT NOT NULL REFERENCES work ON DELETE CASCADE,
 proposal_id TEXT NOT NULL UNIQUE REFERENCES proposal ON DELETE CASCADE, choice TEXT NOT NULL,
 selection TEXT, reason TEXT,source_entry_id TEXT,state TEXT NOT NULL,
 writes TEXT NOT NULL DEFAULT '[]', execution_ids TEXT NOT NULL DEFAULT '[]',
 queue_effect TEXT,receipt TEXT, target_ref TEXT NOT NULL
 ) STRICT`,
		`CREATE INDEX decision_state ON decision(work_id,state)`,
		`CREATE TRIGGER proposal_item AFTER INSERT ON proposal WHEN NEW.status='pending' AND NEW.action_kind!='workflow.gate_approve' BEGIN
 UPDATE proposal SET item_id=coalesce((SELECT item_id FROM crew_item WHERE work_id=NEW.work_id AND failed_attempt_id=json_extract(NEW.summary_json,'$.payload.failedAttemptId') AND source_kind='asset_failure' AND json_extract(target_ref,'$.id')=NEW.target_id AND status='open'),NEW.proposal_id),
 decision_kind=CASE NEW.action_kind WHEN 'batch_redraw' THEN 'execute_batch' WHEN 'art.desensitize' THEN 'change_visual' ELSE NEW.action_kind END,
 allowed_actions='["approve","reject"]',result_revision=NEW.target_revision,
 result_ref=json_object('id',NEW.target_id,'kind',NEW.target_kind,'revision',NEW.target_revision)
 WHERE proposal_id=NEW.proposal_id;
 INSERT INTO crew_item(work_id,item_id,source_kind,source_id,status,created_at,target_ref,owner_route,reason,actions,session_id,chapter_id,failed_attempt_id,group_id)
 SELECT NEW.work_id,NEW.proposal_id,'proposal',NEW.proposal_id,'open',NEW.created_at,
 json_object('id',NEW.target_id,'kind',NEW.target_kind,'revision',NEW.target_revision),
 json_object('view','session','workId',NEW.work_id,'sessionId',NEW.session_id,'proposalId',NEW.proposal_id,'itemId',NEW.proposal_id),
 coalesce(json_extract(NEW.summary_json,'$.title'),'需要你决定'),'["approve","reject"]',NEW.session_id,
 CASE WHEN NEW.target_kind='chapter' THEN NEW.target_id END,
 json_extract(NEW.summary_json,'$.payload.failedAttemptId'),json_extract(NEW.summary_json,'$.payload.groupId') WHERE (SELECT item_id FROM proposal WHERE proposal_id=NEW.proposal_id)=NEW.proposal_id;
 END`,
		`CREATE TRIGGER proposal_resolution AFTER UPDATE OF status ON proposal WHEN NEW.status!='pending' AND NEW.gate_id IS NULL BEGIN
 UPDATE crew_item SET status=CASE NEW.status WHEN 'approved' THEN 'in_progress' WHEN 'expired' THEN 'superseded' ELSE 'resolved' END
 WHERE work_id=NEW.work_id AND source_kind='proposal' AND source_id=NEW.proposal_id;
 END`,
	],
	auxiliaryStatements: [
		`CREATE TRIGGER IF NOT EXISTS pending_item AFTER INSERT ON pending_action BEGIN
 INSERT INTO crew_item(work_id,item_id,source_kind,source_id,status,created_at,target_ref,owner_route,reason,actions,chapter_id,group_id)
 VALUES(NEW.work_id,NEW.pending_id,NEW.kind,NEW.pending_id,'open',NEW.created_at,
 json_object('id',coalesce(NEW.asset_id,NEW.scene_id,NEW.chapter_id,NEW.pending_id),'kind',NEW.kind,'revision',NEW.created_at),
 json_object('view','editor','workId',NEW.work_id,'itemId',NEW.pending_id),
 CASE NEW.kind WHEN 'rewrite' THEN '选择改写差异' WHEN 'candidates' THEN '选择图片' ELSE '查看标记提议' END,
 '["review"]',NEW.chapter_id,json_extract(NEW.payload,'$.groupId'))
 ON CONFLICT(work_id,item_id) DO UPDATE SET status='open',target_ref=excluded.target_ref,group_id=excluded.group_id;
 END`,
		`CREATE TRIGGER IF NOT EXISTS pending_item_done AFTER DELETE ON pending_action BEGIN
 UPDATE crew_item SET status='resolved' WHERE work_id=OLD.work_id AND item_id=OLD.pending_id;
 END`,
	],
}
