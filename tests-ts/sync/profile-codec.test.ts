import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { AppError, canonicalSyncJson, decodeProfileArtifact, decodeProfileEvent, decodeProfileHistory, decodeSessionSource, encodeProfileArtifact, encodeProfileEvent, encodeProfileHistory, encodeSessionSource, orderProfileEvents } from '@techspar/core'
import { BunSyncBlobRepository } from '@techspar/db'
import type { SyncProfileHistoryCapsule, SyncProfileEventPayload } from '@techspar/contracts'
const databases:Database[]=[]
afterEach(()=>{for(const database of databases.splice(0))database.close()})
function storage(){const db=new Database(':memory:');databases.push(db);const blobs=new BunSyncBlobRepository(db,{accountByteLimit:100*1024*1024,serverEpoch:()=>crypto.randomUUID(),authorizeSource:()=>true,authorizeDevice:()=>true});return{blobs,put:(bytes:Uint8Array,media:string)=>blobs.put('owner',bytes,media),read:(reference:Parameters<BunSyncBlobRepository['read']>[1])=>blobs.read('owner',reference)}}
const actor='310eb95c-73b9-4f07-8317-bd6f7c8eb93b',fact='8d481807-cab1-49db-a6b4-d345732be99f',baseline='a'.repeat(64)
const capsule=():SyncProfileHistoryCapsule=>({profile:{updated_at:'',last_consolidation_at:'',topic_mastery:{python:{score:50,session_count:2}},weak_points:[{fact_id:fact,point:'合成知识缺口',topic:'python',times_seen:2,sr:{interval_days:3,repetitions:2,next_review:'2026-12-09'},history:[{event:'user_confirmed',date:'2026-12-07'}]}],strong_points:[],behavior_signals:{},communication:{style:'',habits:[],suggestions:[]},thinking_patterns:{strengths:[],gaps:[]},stats:{total_sessions:2,resume_sessions:0,drill_sessions:2,job_prep_sessions:0,avg_score:5,score_history:[{session_id:'history',date:'',avg_score:5}]}},covered_sessions:['history'],unproven_sessions:['unknown-history'],covered_drill_attempts:['session:question:answer'],accepted_extractions:{history:{session_summary:'原来的已接受成果',weak_points:[],strong_points:[],behavior_signals:[]}},accepted_memory_text:{history:{createdAt:'',entries:[{chunkType:'session_summary',content:'原来尚未完成向量投影的文本'}]}}})
const meta=(counter='1',parents:string[]=[]):Omit<SyncProfileEventPayload,'kind'|'body'>=>({baseline_id:baseline,actor,counter,parents,occurred_at:'2026-12-07T00:00:00.000Z',event_type:'feedback'})

test('historical baseline preserves accepted text, feedback state and unproven boundaries without source vectors or replay',()=>{
  const f=storage(),original=capsule(),source=encodeProfileHistory(original,f.put)
  expect(decodeProfileHistory(source,f.read)).toEqual(original)
  expect(source.blobs[0]!.media_type).toBe('application/json')
  expect(JSON.stringify(source)).not.toContain('embedding')
  expect(decodeProfileHistory(source,f.read).profile.stats.total_sessions).toBe(2)
})
test('independent feedback and accepted AI artifacts keep stable material types and references',()=>{
  const f=storage(),event=encodeProfileEvent(meta(),{kind:'feedback',fact_id:fact,verdict:'inaccurate'},f.put)
  expect(decodeProfileEvent(event,f.read).body).toEqual({kind:'feedback',fact_id:fact,verdict:'inaccurate'})
  const artifact=encodeProfileArtifact({baseline_id:baseline,artifact_type:'retrospective',input_manifest_hash:'b'.repeat(64),profile_basis:{baseline_id:baseline,heads:[],profile_digest:'c'.repeat(64),identity:{name:'',target_role:''}},accepted_at:'2026-12-07T00:00:00.000Z'},{kind:'retrospective',topic:'python',topic_name:'合成领域',text:'已经接受的 Markdown 回顾',session_ids:['history'],session_count:1},f.put)
  expect(decodeProfileArtifact(artifact,f.read).body).toMatchObject({text:'已经接受的 Markdown 回顾'})
  expect(()=>encodeProfileEvent({...meta(),event_type:'drill'},{kind:'feedback',fact_id:fact,verdict:'accurate'},f.put)).toThrow('类型与材料不一致')
})
test('all delivery permutations keep causal order and a binary actor/identity order, while missing ancestors and cycles fail',()=>{
  const parent='ee5ec22b-5a13-43ef-a946-075b844c17fc',first='a883b7c8-4a49-4b22-947d-0ac2dff0e5bc',second='4a6f10be-7f35-4dd6-b4d6-d5c82e6b61e7'
  const header=(id:string,counter:string,parents:string[],who=actor)=>({id,meta:{...meta(counter,parents),kind:'event' as const,actor:who,body:{$blob:crypto.randomUUID()}}})
  const a=header(parent,'1',[]),b=header(first,'2',[parent],'11111111-1111-4111-8111-111111111111'),c=header(second,'2',[parent],'22222222-2222-4222-8222-222222222222')
  for(const values of [[a,b,c],[c,b,a],[b,a,c],[b,c,a],[a,c,b],[c,a,b]])expect(orderProfileEvents(values).map(value=>value.id)).toEqual([parent,first,second])
  expect(()=>orderProfileEvents([b,c])).toThrow('合法祖先')
  expect(()=>orderProfileEvents([header(parent,'1',[first]),b])).toThrow('合法祖先')
  expect(()=>orderProfileEvents([a,a])).toThrow('身份重复')
})
test('unknown credential fields, unsafe keys and contradictory baseline boundaries fail before any blob is published',()=>{
  let writes=0;const f=storage(),put:typeof f.put=(...args)=>{writes++;return f.put(...args)}
  const invalid={...capsule(),profile:{...capsule().profile,api_key:'synthetic-must-not-sync'}}
  expect(()=>encodeProfileHistory(invalid as SyncProfileHistoryCapsule,put)).toThrow();expect(writes).toBe(0)
  const unsafe=JSON.parse(JSON.stringify(capsule()));unsafe.profile.topic_mastery=JSON.parse('{"__proto__":{"score":5}}')
  expect(()=>encodeProfileHistory(unsafe,put)).toThrow();expect(writes).toBe(0)
  expect(()=>encodeProfileHistory({...capsule(),unproven_sessions:['history']},put)).toThrow();expect(writes).toBe(0)
})
test('missing blobs keep their storage error and noncanonical transport JSON is explicitly rejected',()=>{
  const f=storage(),event=encodeProfileEvent(meta(),{kind:'feedback',fact_id:fact,verdict:'accurate'},f.put)
  expect(()=>decodeProfileEvent(event,()=>{throw new AppError('原附件损坏',409,'blob_hash_mismatch')})).toThrow('原附件损坏')
  const raw=f.put(new TextEncoder().encode(JSON.stringify({kind:'feedback',fact_id:fact,verdict:'accurate'},null,2)),'application/json')
  const changed={...event,payload:{...meta(),kind:'event',body:{$blob:raw.handle}},blobs:[raw]}
  expect(()=>decodeProfileEvent(changed,f.read)).toThrow('规范 JSON 编码')
})

test('accepted review retains the original verified checkpoint as an owned attachment rather than an unrecoverable hash',()=>{
  const f=storage(),at='2026-12-07T00:00:00.000Z'
  const checkpoint={meta:{},questions:[{id:1,question:'原来的输入问题'}],transcript:[],scores:[{question_id:1,score:7}],weak_points:[],overall:{},reference_answers:{},review:'原来的复盘正文',resume_state:null}
  const source=encodeSessionSource({mode:'topic_drill',topic:'python',status:'reviewed',created_at:'',updated_at:'',writer:{instance_id:actor,generation:'1'}},checkpoint,f.put)
  const artifact=encodeProfileArtifact({baseline_id:baseline,artifact_type:'review',input_manifest_hash:'b'.repeat(64),profile_basis:{baseline_id:baseline,heads:[],profile_digest:'c'.repeat(64),identity:{name:'',target_role:''}},accepted_at:at,review_input:{session_id:'review-session',revision:'2',source}},
    {kind:'review',session:{session_id:'review-session',source_hash:source.blobs[0]!.hash,mode:'topic_drill',topic:'python',answer_count:1,average:7,dimensions:{},mastery:{score:70,coverage:1,notes:''}},extraction:{session_summary:'已接受原成果',weak_points:[],strong_points:[],behavior_signals:[]},memory:[]},f.put,f.read)
  expect(artifact.blobs).toHaveLength(2)
  const restored=decodeProfileArtifact(artifact,f.read)
  expect(restored.meta.review_input).toEqual({session_id:'review-session',revision:'2',source})
  expect(decodeSessionSource(restored.meta.review_input!.source,f.read).checkpoint).toEqual(checkpoint)
  expect(()=>decodeProfileArtifact({...artifact,blobs:[artifact.blobs[0]!] },f.read)).toThrow('原输入的附件引用无效')
  expect(()=>decodeProfileArtifact(artifact,ref=>{if(ref.handle===source.blobs[0]!.handle)throw new AppError('原输入 checkpoint 损坏',409,'input_blob_missing');return f.read(ref)})).toThrow('原输入 checkpoint 损坏')
})

test('an input checkpoint containing private fields is rejected before publishing the artifact body',()=>{
  const f=storage(),at='2026-12-07T00:00:00.000Z',checkpoint={meta:{},questions:[{id:1,question:'输入问题',api_key:'synthetic-must-not-copy'}],transcript:[],scores:[],weak_points:[],overall:{},reference_answers:{},review:'原复盘',resume_state:null}
  const ref=f.put(new TextEncoder().encode(canonicalSyncJson(checkpoint)),'application/json'),source={schema_version:1 as const,deleted:false,payload:{mode:'topic_drill',topic:'python',status:'reviewed',created_at:'',updated_at:'',writer:{instance_id:actor,generation:'1'},checkpoint:{$blob:ref.handle}},blobs:[ref]}
  let writes=0
  expect(()=>encodeProfileArtifact({baseline_id:baseline,artifact_type:'review',input_manifest_hash:'b'.repeat(64),profile_basis:{baseline_id:baseline,heads:[],profile_digest:'c'.repeat(64),identity:{name:'',target_role:''}},accepted_at:at,review_input:{session_id:'review-session',revision:'2',source}},
    {kind:'review',session:{session_id:'review-session',source_hash:ref.hash,mode:'topic_drill',topic:'python',answer_count:0,average:null,dimensions:{},mastery:{score:null,coverage:0,notes:''}},extraction:{session_summary:'已接受原成果',weak_points:[],strong_points:[],behavior_signals:[]},memory:[]},(...args)=>{writes++;return f.put(...args)},f.read)).toThrow('禁止同步的凭据')
  expect(writes).toBe(0)
})
