import type { SyncCopilotOutput } from '@techspar/contracts'

export type CopilotPrepStatus = 'prepared' | 'running' | 'done' | 'error'

export type CopilotPrepRecord = {
  prep_id: string
  user_id: string
  company: string
  position: string
  jd_text: string
  status: CopilotPrepStatus
  progress: string
  error: string
  result?: Record<string, unknown> | null
  created_at: string
  read_only?: boolean
  source_revision?: string
}

export type CopilotConversationTurn = { role: 'hr' | 'candidate'; text: string; at: string; message_id?: string; parent_message_id?: string | null }
export type CopilotPrepListEntry = Omit<CopilotPrepRecord, 'jd_text' | 'result'> & { jd_excerpt: string }

export type CopilotSessionState = {
  session_id: string
  user_id: string
  prep_id: string
  conversation: CopilotConversationTurn[]
  last_node_id?: string | null
  turn_count: number
  status: 'active' | 'stopped'
  created_at: string
  updated_at: string
  read_only?: boolean
  source_revision?: string
  outputs?: SyncCopilotOutput[]
}

export type CopilotClientMessage =
  | { type: 'start'; prep_id?: string; audio_mode?: 'dual' }
  | { type: 'manual'; text?: string; message_id?: string; parent_message_id?: string | null }
  | { type: 'candidate_response'; text: string; message_id?: string; parent_message_id?: string | null }
  | { type: 'retry_answer'; request_id: string; input_message_id: string; expected_revision: string }
  | { type: 'stop' }

export type CopilotServerEvent =
  | { type: 'started'; session_id: string; audio_ready?: boolean; protocol_version?: 1; head_message_id?: string | null; retry_supported?: boolean }
  | { type: 'input_saved'; message_id: string; parent_message_id: string | null; head_message_id: string; role: 'hr' | 'candidate' }
  | { type: 'answer_restored'; input_message_id: string; text: string; request_id?: string }
  | { type: 'stopped' }
  | { type: 'progress'; message: string }
  | { type: 'error'; message: string }
  | { type: 'asr_interim'; text: string; role?: 'hr' | 'candidate' }
  | { type: 'asr_final'; text: string; role?: 'hr' | 'candidate'; message_id?: string }
  | { type: 'copilot_update'; intent: string; tree_position: string | null; topic: string; confidence: number; recommended_points: string[]; children: Array<{ topic: string; question: string }>; prep_hint: { safe_talking_points: string[]; redirect_suggestion: string } | null }
  | { type: 'risk_alert'; message: string; node_id: string | null }
  | { type: 'answer_chunk'; text: string }
  | { type: 'answer_meta'; first_token_ms: number }
  | { type: 'answer_done'; total_ms: number; chunk_count: number; request_id?: string; input_message_id?: string }
  // Transport compatibility permits partial historical events. Live producers
  // validate all required model fields before creating these events.
  | { type: 'hr_profile_update'; style?: string; focus?: string; satisfaction_signals?: string; advice?: string; [key: string]: unknown }
  | { type: 'monitor_update'; phase?: string; last_answer_feedback?: string; covered_topics?: string[]; uncovered_topics?: string[]; strategy_tip?: string; [key: string]: unknown }
