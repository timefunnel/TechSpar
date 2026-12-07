import { PERSONAL_DOCUMENT_EXTENSION_VALUES } from '@techspar/contracts'
export { MAX_PERSONAL_DOCUMENT_BYTES } from '@techspar/contracts'
export const PERSONAL_DOCUMENT_EXTENSIONS = new Set<string>(PERSONAL_DOCUMENT_EXTENSION_VALUES)

export type PersonalDocument = {
  document_id: string
  user_id?: string
  filename: string
  stored_name?: string
  extension: string
  size_bytes: number
  status: 'indexing' | 'needs_reindex' | 'ready' | 'error'
  chunk_count: number
  error?: string | null
  created_at: string
  updated_at: string
  source_hash?: string
  index_signature?: string | null
  index_generation?: number
}

export type AgentMessage = {
  message_id?: string
  parent_message_id?: string | null
  role: 'user' | 'assistant'
  content: string
  created_at: string
  sources?: Array<{ document_id: string; filename: string; document_hash?: string; excerpt?: string }>
}

export type PersonalAgentChatResult = {
  conversation_id: string
  title: string
  message: AgentMessage
  cached?: boolean
}

export type PersonalConversation = {
  conversation_id: string
  user_id?: string
  title: string
  messages: AgentMessage[]
  created_at: string
  updated_at: string
  pending_input?: {message_id:string;status:'running'|'failed'|'unknown'}
  source_revision?: string
}

export type PersonalDocumentHit = { document_id: string; source: string; content: string; score: number; document_hash?: string }
