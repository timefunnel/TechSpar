import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import PersonalAgent from '../src/pages/PersonalAgent';
import { saveSession } from '../src/lib/authSession';
import { readPendingPersonalChat, savePendingPersonalChat } from '../src/lib/pendingPersonalChat';

const originalFetch=globalThis.fetch,originalConfirm=window.confirm;
const originalStorage=new Map(['localStorage','sessionStorage'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
Object.defineProperty(globalThis,'localStorage',{configurable:true,writable:true,value:window.localStorage});
Object.defineProperty(globalThis,'sessionStorage',{configurable:true,writable:true,value:window.sessionStorage});
const conversation='578ca86d-6e2e-43c9-a76a-958d99a3dace',initialId='4a0e33ed-aeaf-4c11-9111-f13180bc7b25';
let root:Root|undefined,posts:Array<Record<string,unknown>>,history:Array<Record<string,unknown>>,mode:'lost'|'failed',generations:number;
async function settle(){await act(async()=>{await new Promise(done=>setTimeout(done,0))})}
async function click(label:string){const button=[...document.querySelectorAll('button')].find(item=>item.textContent?.trim()===label)!;expect(button).toBeDefined();await act(async()=>button.click());await settle();await settle()}
async function type(value:string){const textarea=document.querySelector('textarea')!;await act(async()=>{Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(textarea,value);textarea.dispatchEvent(new window.Event('input',{bubbles:true}))})}
async function send(){await act(async()=>document.querySelector('textarea')!.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Enter',bubbles:true})));await settle();await settle()}
async function mount(){const host=document.createElement('div');document.body.append(host);root=createRoot(host);await act(async()=>root!.render(<PersonalAgent/>));await settle();await settle()}
beforeEach(()=>{
  localStorage.clear();sessionStorage.clear();saveSession('synthetic-agent-token',{id:'user-a'});window.confirm=()=>true;
  posts=[];generations=0;mode='lost';history=[{message_id:initialId,parent_message_id:null,role:'assistant',content:'合成已保存开场',created_at:''}];
  globalThis.fetch=async(input,init)=>{
    const path=String(input);
    if(path.endsWith('/documents'))return Response.json({items:[],supported_extensions:['.md'],max_upload_bytes:20*1024*1024});
    if(path.endsWith('/conversations'))return Response.json({items:[{conversation_id:conversation,title:'合成对话',message_count:history.length,created_at:'',updated_at:''}]});
    if(path.endsWith(`/conversations/${conversation}`))return Response.json({conversation_id:conversation,title:'合成对话',messages:history,...(history.at(-1)?.role==='user'?{pending_input:{message_id:history.at(-1)!.message_id,status:'failed'}}:{})});
    if(path.endsWith('/chat')){
      const body=JSON.parse(String(init?.body));posts.push(body);
      if(posts.length===1){
        const user={message_id:crypto.randomUUID(),parent_message_id:body.parent_message_id,role:'user',content:body.message,created_at:''};history.push(user);generations++;
        if(mode==='failed')return Response.json({detail:'合成模型失败',code:'personal_model_failed',conversation_id:conversation,user_message_id:user.message_id},{status:502});
        history.push({message_id:crypto.randomUUID(),parent_message_id:user.message_id,role:'assistant',content:'已经保存的回复',created_at:''});throw new TypeError('合成响应丢失');
      }
      if(mode==='failed'){generations++;history.push({message_id:crypto.randomUUID(),parent_message_id:body.retry_message_id,role:'assistant',content:'显式重试的回复',created_at:''})}
      return Response.json({conversation_id:conversation,title:'合成对话',message:history.at(-1),cached:mode==='lost'});
    }
    throw new Error(`Unexpected Agent request: ${path}`);
  };
});
afterEach(async()=>{if(root)await act(async()=>root!.unmount());root=undefined;document.body.replaceChildren();localStorage.clear();sessionStorage.clear();globalThis.fetch=originalFetch;window.confirm=originalConfirm});
afterAll(()=>{globalThis.fetch=originalFetch;window.confirm=originalConfirm;for(const [key,descriptor]of originalStorage){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key)}});

test('lost responses preserve the draft and repeat the exact request nonce to read the saved response',async()=>{
  await mount();await type('需要保留的输入');await send();
  expect(document.querySelector('textarea')!.value).toBe('需要保留的输入');expect(document.body.textContent).toContain('结果尚未确认');expect(generations).toBe(1);
  expect(posts[0]).toMatchObject({parent_message_id:initialId,request_id:expect.any(String)});
  await click('确认上次提交结果');expect(posts[1]).toEqual(posts[0]);expect(generations).toBe(1);expect(readPendingPersonalChat('user-a')).toBeNull();expect(document.querySelector('textarea')!.value).toBe('');
  expect(document.body.textContent).toContain('已经保存的回复');
});
test('explicit retry sends a new nonce and the exact saved user identity without a duplicate input',async()=>{
  mode='failed';await mount();await type('原始失败输入');await send();const userId=history.at(-1)!.message_id;
  expect(document.body.textContent).toContain('重新生成回复');await click('重新生成回复');
  expect(posts[1]!.request_id).not.toBe(posts[0]!.request_id);expect(posts[1]).toMatchObject({retry_message_id:userId,parent_message_id:userId,message:'原始失败输入'});
  expect(history.filter(message=>message.content==='原始失败输入')).toHaveLength(1);expect(document.body.textContent).toContain('显式重试的回复');
});
test('switching between a new conversation and a saved conversation keeps each draft',async()=>{
  await mount();await type('已有会话草稿');await click('新对话');expect(document.querySelector('textarea')!.value).toBe('');await type('新会话草稿');
  const saved=[...document.querySelectorAll('button')].find(button=>button.textContent?.includes('合成对话'))!;await act(async()=>saved.click());await settle();expect(document.querySelector('textarea')!.value).toBe('已有会话草稿');
  await click('新对话');expect(document.querySelector('textarea')!.value).toBe('新会话草稿');
});
test('pending request records are scoped to an account and survive a page remount',async()=>{
  const pending={message:'尚未确认的输入',conversationId:conversation,requestId:crypto.randomUUID(),parentMessageId:initialId};savePendingPersonalChat('user-a',pending);
  expect(readPendingPersonalChat('user-b')).toBeNull();await mount();expect(document.querySelector('textarea')!.value).toBe(pending.message);expect(document.body.textContent).toContain('确认上次提交结果');
  expect(posts).toHaveLength(0);
});
