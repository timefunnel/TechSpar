import { API_BASE, authFetch } from "./client";

export interface DocumentItem {
  document_id: string;
  filename: string;
  extension: string;
  size_bytes: number;
  status: "indexing" | "needs_reindex" | "ready" | "error";
  chunk_count: number;
  error?: string | null;
  created_at: string;
  updated_at: string;
  source_hash?: string;
}

export interface AgentSource {
  document_hash?: string;
  excerpt?: string;
  document_id: string;
  filename: string;
}

export interface AgentMessage {
  message_id?: string;
  parent_message_id?: string | null;
  role: "user" | "assistant";
  content: string;
  created_at: string;
  sources?: AgentSource[];
}

export interface ConversationSummary {
  conversation_id: string;
  title: string;
  message_count: number;
  created_at: string;
  updated_at: string;
}

interface DocumentsResponse {
  items: DocumentItem[];
  supported_extensions: string[];
  max_upload_bytes: number;
}

interface ConversationsResponse {
  items: ConversationSummary[];
}

export interface ConversationDetail extends ConversationSummary {
  user_id?: string;
  pending_input?: {message_id:string;status:"running"|"failed"|"unknown"};
  messages: AgentMessage[];
}

export class PersonalAgentRequestError extends Error {
  constructor(message:string,readonly status:number,readonly code?:string,readonly conversationId?:string,readonly userMessageId?:string){super(message)}
}
async function parseResponse<T>(response:Response):Promise<T>{
  if(!response.ok){
    let data:Record<string,unknown>
    try{data=await response.json()}catch{throw new PersonalAgentRequestError(`服务器返回了无法识别的错误（HTTP ${response.status}）`,response.status)}
    throw new PersonalAgentRequestError(typeof data.detail==='string'?data.detail:`请求失败（HTTP ${response.status}）`,response.status,typeof data.code==='string'?data.code:undefined,typeof data.conversation_id==='string'?data.conversation_id:undefined,typeof data.user_message_id==='string'?data.user_message_id:undefined)
  }
  return response.json() as Promise<T>
}
export async function downloadDocument(documentId:string,filename:string,expectedHash?:string):Promise<void>{
  const query=expectedHash?`?expected_hash=${encodeURIComponent(expectedHash)}`:''
  const response=await authFetch(`${API_BASE}/personal-agent/documents/${encodeURIComponent(documentId)}/file${query}`)
  if(!response.ok){await parseResponse(response);return}
  const url=URL.createObjectURL(await response.blob()),anchor=document.createElement('a')
  try{anchor.href=url;anchor.download=filename;document.body.appendChild(anchor);anchor.click()}finally{anchor.remove();URL.revokeObjectURL(url)}
}
export async function getDocuments(): Promise<DocumentsResponse> {
  return parseResponse(await authFetch(`${API_BASE}/personal-agent/documents`));
}

export async function uploadDocument(file: File): Promise<DocumentItem> {
  const form = new FormData();
  form.append("file", file);
  return parseResponse(await authFetch(`${API_BASE}/personal-agent/documents`, {
    method: "POST",
    body: form,
  }));
}

export async function deleteDocument(documentId: string): Promise<void> {
  await parseResponse(await authFetch(`${API_BASE}/personal-agent/documents/${documentId}`, {
    method: "DELETE",
  }));
}

export async function getConversations(): Promise<ConversationsResponse> {
  return parseResponse(await authFetch(`${API_BASE}/personal-agent/conversations`));
}

export async function getConversation(conversationId: string): Promise<ConversationDetail> {
  return parseResponse(await authFetch(`${API_BASE}/personal-agent/conversations/${conversationId}`));
}

export async function deleteConversation(conversationId: string): Promise<void> {
  await parseResponse(await authFetch(`${API_BASE}/personal-agent/conversations/${conversationId}`, {
    method: "DELETE",
  }));
}

export async function sendAgentMessage(
  message: string,
  conversationId: string | null | undefined,
  options:{requestId:string;parentMessageId:string|null;retryMessageId?:string|null},
): Promise<{ conversation_id: string; title: string; message: AgentMessage }> {
  return parseResponse(await authFetch(`${API_BASE}/personal-agent/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message, conversation_id: conversationId ?? null,request_id:options.requestId,parent_message_id:options.parentMessageId,retry_message_id:options.retryMessageId }),
  }));
}
