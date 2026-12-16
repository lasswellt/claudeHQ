import { z } from 'zod';

// -- Session Status --
export const sessionStatusSchema = z.enum(['queued', 'blocked', 'running', 'completed', 'failed', 'cancelled']);
export type SessionStatus = z.infer<typeof sessionStatusSchema>;

// -- tmux attach target (mirrors agentViewSessionSchema.tmux in protocol.ts; protocol.ts imports this file) --
export const tmuxTargetSchema = z.object({
  socket: z.enum(['chq', 'default']),
  session: z.string().max(128),
  pane: z.string().regex(/^%\d+$/),
});
export type TmuxTarget = z.infer<typeof tmuxTargetSchema>;

// -- Session Record --
export const sessionRecordSchema = z.object({
  id: z.string(),
  machine_id: z.string(),
  prompt: z.string(),
  cwd: z.string(),
  flags: z.array(z.string()).optional(),
  status: sessionStatusSchema,
  pid: z.number().optional(),
  exit_code: z.number().optional(),
  claude_session_id: z.string().optional(),
  parent_session_id: z.string().optional(),
  started_at: z.number().optional(),
  ended_at: z.number().optional(),
  last_activity_at: z.number().optional(),
  recording_path: z.string().optional(),
  recording_size_bytes: z.number().optional(),
  recording_chunk_count: z.number().optional(),
  // CAP-010: session tags for filtering + policy matching
  tags: z.array(z.string()).optional(),
  // Agent-view (claude --bg) sessions ingested from agents
  source: z.enum(['hub', 'agent_view']).optional(),
  kind: z.string().optional(),
  display_name: z.string().optional(),
  agent_status: z.string().optional(),
  attachable: z.boolean().optional(),
  // Attention engine state (sessions.attention_state); omitted when NULL
  attention_state: z.string().optional(),
  // Session facts (agent:session:facts): branch, diff stats, outcome, PR link, review time
  branch: z.string().optional(),
  head_sha: z.string().optional(),
  diff_files: z.number().int().optional(),
  diff_insertions: z.number().int().optional(),
  diff_deletions: z.number().int().optional(),
  outcome_summary: z.string().optional(),
  pr_url: z.string().optional(),
  reviewed_at: z.number().optional(),
  // Session history index (agent:history:index); omitted when NULL
  title: z.string().optional(),
  first_prompt: z.string().optional(),
  last_prompt: z.string().optional(),
  model: z.string().optional(),
  entrypoint: z.string().optional(),
  cc_version: z.string().optional(),
  first_message_at: z.number().optional(),
  last_message_at: z.number().optional(),
  message_count: z.number().int().optional(),
  turn_count: z.number().int().optional(),
  compaction_count: z.number().int().optional(),
  launch_cwd: z.string().optional(),
  lineage_via: z.string().optional(),
  discovered_via: z.string().optional(),
  sort_at: z.number().optional(),
  // Owning project (sessions.project_id); omitted when the session is unassigned
  project_id: z.string().optional(),
  // Where the session's tmux pane lives, for a local `tmux attach`; null/omitted when unknown
  tmux_target: tmuxTargetSchema.nullable().optional(),
  created_at: z.number(),
});
export type SessionRecord = z.infer<typeof sessionRecordSchema>;

// -- Machine Status --
export const machineStatusSchema = z.enum(['online', 'offline']);
export type MachineStatus = z.infer<typeof machineStatusSchema>;

// -- Machine Record --
export const machineRecordSchema = z.object({
  id: z.string(),
  display_name: z.string().optional(),
  last_seen: z.number(),
  status: machineStatusSchema,
  max_sessions: z.number().default(2),
  // ssh destination for attaching a local terminal to this machine's sessions
  ssh_host: z.string().nullable().optional(),
  meta: z.object({
    version: z.string(),
    os: z.string(),
    arch: z.string(),
    buildId: z.string().optional(),
    protocolVersion: z.number().optional(),
    capabilities: z.array(z.string()).optional(),
    outdated: z.boolean().optional(),
  }).optional(),
});
export type MachineRecord = z.infer<typeof machineRecordSchema>;

// -- Queue Task --
export const queueTaskSchema = z.object({
  id: z.string(),
  machine_id: z.string(),
  prompt: z.string(),
  cwd: z.string(),
  flags: z.array(z.string()).optional(),
  priority: z.number().default(100),
  position: z.number(),
  created_at: z.number(),
});
export type QueueTask = z.infer<typeof queueTaskSchema>;

// -- Notification Record --
export const notificationRecordSchema = z.object({
  id: z.string(),
  session_id: z.string().optional(),
  type: z.string(),
  channel: z.string(),
  payload: z.string(),
  sent_at: z.number(),
  delivered: z.boolean().default(false),
});
export type NotificationRecord = z.infer<typeof notificationRecordSchema>;

// -- Spawned Agent Status --
export const spawnedAgentStatusSchema = z.enum([
  'creating', 'starting', 'running', 'stopping', 'stopped', 'error', 'removed',
]);
export type SpawnedAgentStatus = z.infer<typeof spawnedAgentStatusSchema>;

// -- Spawned Agent Record --
export const spawnedAgentRecordSchema = z.object({
  id: z.string(),
  container_id: z.string().optional(),
  repo_id: z.string().optional(),
  repo_url: z.string(),
  branch: z.string().default('main'),
  worktree_path: z.string().optional(),
  status: spawnedAgentStatusSchema,
  error_message: z.string().optional(),
  created_at: z.number(),
  started_at: z.number().optional(),
  stopped_at: z.number().optional(),
});
export type SpawnedAgentRecord = z.infer<typeof spawnedAgentRecordSchema>;
