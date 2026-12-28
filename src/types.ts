export interface Position {
  x: number;
  y: number;
}

export interface Step {
  id: string;
  type: string;
  name: string;
  description: string;
  config: Record<string, string>;
  position?: Position;
}

export interface FlowEdge {
  id: string;
  source: string;
  target: string;
}

export interface Flow {
  id: string;
  name: string;
  description: string;
  updatedAt: number;
  nodes: Step[];
  edges: FlowEdge[];
  /** How the workflow was tested by running it after it was generated (the agent's rounds), if it was. */
  checks?: AgentRound[];
  /** A second plan, written separately and compared by running both (src/lib/secondOpinion.ts), if there was one. */
  secondOpinion?: SecondOpinion;
  /** The last approval of a reviewed result. It stops counting once the workflow changes (see `workflowHash`). */
  approval?: ApprovalRecord;
}

export interface SecondOpinion {
  /** The workflow it was made for: it stops counting once the workflow changes (see `workflowKey`). */
  workflowKey: string;
  outcome: 'same_plan' | 'same_answer' | 'similar_answer' | 'different' | 'not_done';
  /** The outcome in plain words. */
  detail: string;
  /** The second plan, one sentence per step. Empty when there is nothing to show. */
  secondPlan: string[];
  /** How many rows each plan returned, when both ran. */
  rows?: { first: number; second: number };
}

/** One round of the generate-and-check loop: run the plan, observe, and revise if something looked wrong. */
export interface AgentRound {
  round: number;
  /** What the run showed, as short signal names (e.g. no_rows, skipped_step). Empty means nothing looked wrong. */
  signals: string[];
  /** Exactly what was sent to the AI about the run: counts and column names, never data values. Empty if nothing was sent. */
  sent: string;
  outcome: 'clean' | 'revised' | 'repaired' | 'unchanged' | 'invalid' | 'failed' | 'untestable' | 'limit';
  /** What happened, in plain English. */
  detail: string;
}

/** A reviewed result someone approved: what was checked, what was accepted and why, and fingerprints to detect change. */
export interface ApprovalRecord {
  approvedAt: number;
  approver: string;
  /** SHA-256 of the steps (types and parameters, in order). */
  workflowHash: string;
  /** SHA-256 of the source table as read, or null when the workflow reads no data. */
  inputHash: string | null;
  /** SHA-256 of the result table. */
  outputHash: string;
  source: string | null;
  counts: { total: number; kept: number; excluded: number; flagged: number } | null;
  resultRows: number;
  /** Critical exceptions the approver accepted, with their reasons. */
  resolutions: { exceptionId: string; message: string; note: string }[];
  /** Warnings shown at approval time. */
  warnings: string[];
  /** Assumptions the approver confirmed. */
  assumptions: string[];
  /** SHA-256 of the steps without the file they read: the same method on another file (src/lib/compareRuns.ts). */
  methodHash?: string;
  /** What was approved, kept to say what changed when the workflow runs on a newer file. Absent when too big to keep. */
  snapshot?: RunSnapshot;
  /** Approved after a run on another file: what had changed since the approval before it, as the approver saw it. */
  since?: SinceRecord;
}

export type ChangeKind = 'joined' | 'left' | 'changed' | 'unchecked' | 'checked';

/** One row that differs between an approved result and a later run (src/lib/compareRuns.ts). */
export interface RowChange {
  kind: ChangeKind;
  key: string;
  /** A second value that says what the row is ("Hand Sanitiser 500ml"), when there is one. */
  label: string;
  /** Values that differ, in the columns both rows have (at most three). */
  cells: { column: string; before: string; after: string }[];
  /** For `unchecked`: why it cannot be checked now. */
  reason?: string;
}

/** What changed since an earlier approval. */
export interface SinceRecord {
  approver: string;
  approvedAt: number;
  /** The file the earlier approval was for. */
  from: string | null;
  /** The column rows were matched on. */
  key: string;
  changes: RowChange[];
  unchanged: number;
}

/** The approved result, as an approval keeps it (src/lib/compareRuns.ts). */
export interface RunSnapshot {
  source: string | null;
  columns: string[];
  rows: Record<string, string>[];
  /** The source rows that could not be checked, as read, with the reason. */
  flagged: { row: Record<string, string>; reason: string }[];
}

export interface KnowledgeEntry {
  id: string;
  title: string;
  category: string;
  summary: string;
  detail: string;
  imported?: boolean;
}

export interface DatasetInfo {
  id: number;
  name: string;
  filename: string;
  columns: string[];
  rowCount: number;
  createdAt: number;
  updatedAt: number;
  /**
   * 'result' = a table a workflow saved. 'database' = a table in the company's own database, read through the connector
   * when a workflow runs (no rows are kept here). Absent or 'upload' = the user's own file (also every dataset saved
   * before this field existed).
   */
  origin?: 'upload' | 'result' | 'database';
  /** Where a 'database' dataset is read from. */
  link?: DatabaseLink;
}

/** A table in a company database, read through jwork's connector (backend/app/connector.py). */
export interface DatabaseLink {
  /** The connector's address, for example http://localhost:8000. */
  connector: string;
  /** The connection's name in the connector's settings, for example "test". */
  connection: string;
  /** What people call it ("Test", "Production"). */
  label: string;
  production: boolean;
  /** The table's name in the database. */
  table: string;
}

export interface Dataset extends DatasetInfo {
  rows: Record<string, string>[];
}

export type RunState = 'waiting' | 'running' | 'complete' | 'error';

export interface NodeRun {
  state: RunState;
  message: string;
}

/**
 * A change to the outside world that a run worked out but did not make. It is carried out only after the person approves
 * the result (engine `carryOut`): a table is saved, or the emails become drafts the person opens and sends.
 */
export interface PlannedSave {
  kind: 'save';
  stepId: string;
  stepName: string;
  /** The table in the Data library. */
  table: string;
  mode: 'replace' | 'append';
  columns: string[];
  rows: Record<string, string>[];
}
/** One person's email, filled in from their row. `rows` are the source rows it comes from. */
export interface PlannedMessage {
  to: string;
  subject: string;
  body: string;
  rows: number[];
}
/** The emails of an "Email each person" step. jwork sends none of them: after approval each opens as a draft. */
export interface PlannedEmails {
  kind: 'email';
  stepId: string;
  stepName: string;
  /** The column the addresses come from. */
  column: string;
  messages: PlannedMessage[];
}
/** One memo: what goes in each blank of the template (by the blank's id). `rows` are the source rows it comes from. */
export interface PlannedMemo {
  title: string;
  values: Record<string, string>;
  rows: number[];
}
/** The memos of a "Fill in a memo" step. The Word files are made after approval, when the person downloads them. */
export interface PlannedMemos {
  kind: 'memo';
  stepId: string;
  stepName: string;
  /** The template's file name in the template library, and what the memo is about. */
  template: string;
  subject: string;
  /** Made without a list: one memo only. */
  single: boolean;
  /** What each blank is called, by its id. */
  names: Record<string, string>;
  memos: PlannedMemo[];
}
export type PlannedAction = PlannedSave | PlannedEmails | PlannedMemos;

export interface RunResult {
  columns: string[];
  rows: Record<string, string>[];
  message: string;
  /** For each result row, the source row numbers it comes from (1 = the first row under the header): one for a plain row, several for a group. */
  lineage: number[][];
  /** What each step did, in order. */
  trace: StepTrace[];
  /** What the run could not handle cleanly. Critical ones must be resolved before the result can be approved. */
  exceptions: RunException[];
  /** Every source row and what happened to it, or null when the workflow reads no data. */
  register: RunRegister | null;
  /** The source table as read (kept in memory for the audit record; never stored or sent anywhere). */
  /** `from` says where a database table was read: "the Production database". */
  input?: { name: string; columns: string[]; rows: Record<string, string>[]; from?: string };
  /** The date "today" meant in this run's conditions and calculations (2026-12-12). Absent in older results. */
  today?: string;
  /** What the workflow will do once the result is approved, in step order. Absent in a preview and in older results. */
  actions?: PlannedAction[];
}

export interface StepTrace {
  stepId: string;
  stepName: string;
  type: string;
  rowsIn: number;
  rowsOut: number;
  columnsIn: string[];
  columnsOut: string[];
  message: string;
  /** The step did not do its job (it passed rows through unchanged). */
  skipped: boolean;
  /** The first rows the step passed on and the source row numbers of each, for the Logs panel. Shown on screen only; never sent to the AI. */
  sample?: { rows: Record<string, string>[]; source: number[][] };
}

export type ExceptionKind =
  | 'partial_read'       // a database table had more rows than the connection's row limit, so only the first ones were read
  | 'undecided_rows'     // rows left out because the condition could not be checked on them (blank or not a number)
  | 'kept_undecided'     // rows kept although the condition could not really be checked on them
  | 'skipped_step'       // a step that did not run; rows passed through unchanged
  | 'sort_values'        // blanks or text in a column sorted as numbers
  | 'no_rows'            // the result is empty
  | 'aggregate_skipped'  // cells left out of an average/sum, or rows with a blank group name
  | 'join_unmatched'     // rows with no match in the joined dataset
  | 'join_unused'        // rows found only in the joined dataset, so they are not in the result
  | 'join_multiple'      // rows matching several rows in the joined dataset; only the first is used
  | 'duplicate_rows'     // identical rows that all reach the result and are counted again
  | 'replaced_source'    // a later step read another source, so earlier rows were not used
  | 'second_opinion'     // a second plan, written separately, gave a different answer
  | 'calc_blank'         // a calculated column left blank on rows whose cells could not be used
  | 'no_email'           // rows with a blank email address: no email is prepared for them
  | 'bad_email'          // rows whose address does not look like an email address
  | 'same_email'         // several rows go to the same address, so that person gets several emails
  | 'memo_blank'         // blanks of a memo that have nothing to put in them
  | 'unbalanced';        // the row register does not add up (a bug guard)

export interface RunException {
  /** Stable for the same workflow and data, e.g. `stepId:undecided:Stock:blank`. */
  id: string;
  stepId: string;
  stepName: string;
  kind: ExceptionKind;
  severity: 'critical' | 'warning';
  message: string;
  /** Source row numbers concerned. */
  rows: number[];
  column?: string;
  /** Rows of a joined dataset, with their value in the matched column. For the screen and the report only: `message` goes to the AI, this does not. */
  other?: { dataset: string; rows: number[]; values: string[] };
}

export type RowStatus = 'kept' | 'excluded' | 'flagged';

export interface RowRecord {
  /** Row number in the source, 1-based. */
  row: number;
  status: RowStatus;
  /** For excluded and flagged rows: the step that removed the row, and why. */
  stepId?: string;
  reason?: string;
}

export interface RunRegister {
  /** The dataset name or web address the rows came from. */
  source: string;
  total: number;
  kept: number;
  excluded: number;
  flagged: number;
  rows: RowRecord[];
  /** kept + excluded + flagged = total, and the result holds exactly the kept rows. */
  balanced: boolean;
}

export interface ValidationIssue {
  level: 'ERROR' | 'WARNING';
  message: string;
  nodeId?: string;
}

export type AvatarColor = 'teal' | 'blue' | 'violet' | 'amber' | 'rose' | 'slate';

export interface Profile {
  name: string;
  role: string;
  email: string;
  color: AvatarColor;
}

export type ThemePreference = 'light' | 'dark' | 'system';
export type Density = 'comfortable' | 'compact';
export type ModelStatus = 'unknown' | 'checking' | 'online' | 'offline';
