import { PersonalAgentChatSchema } from '@techspar/contracts'
export type PendingPersonalChat={message:string;conversationId:string|null;requestId:string;parentMessageId:string|null;retryMessageId?:string|null;knownConversationId?:string}
const key=(account:string)=>`techspar-personal-pending:${account}`
export function readPendingPersonalChat(account:string):PendingPersonalChat|null{
  const raw=sessionStorage.getItem(key(account));if(raw===null)return null
  const value=JSON.parse(raw),body=PersonalAgentChatSchema.strict().parse(value.body)
  if(!body.request_id||body.parent_message_id===undefined||value.knownConversationId!==undefined&&typeof value.knownConversationId!=='string')throw new Error('待确认的个人对话记录无效，原记录保留')
  return {message:body.message,conversationId:body.conversation_id??null,requestId:body.request_id,parentMessageId:body.parent_message_id,retryMessageId:body.retry_message_id,knownConversationId:value.knownConversationId}
}
export function savePendingPersonalChat(account:string,value:PendingPersonalChat):void{
  if(sessionStorage.getItem(key(account))!==null)readPendingPersonalChat(account)
  const body=PersonalAgentChatSchema.strict().parse({message:value.message,conversation_id:value.conversationId,request_id:value.requestId,parent_message_id:value.parentMessageId,...(value.retryMessageId?{retry_message_id:value.retryMessageId}:{})})
  sessionStorage.setItem(key(account),JSON.stringify({body,knownConversationId:value.knownConversationId}))
}
export function clearPendingPersonalChat(account:string):void {sessionStorage.removeItem(key(account))}
