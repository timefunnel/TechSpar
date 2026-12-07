import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AppError, DataMigrationService, PersonalAgentService, defaultProfile, type ProfileUseCases, decodePersonalConversation, deletedSyncContent, encodePersonalConversation, encodePersonalDocument, SyncWorkspaceService, type SyncPrincipal } from '@techspar/core'
import { BunDataMigrationRepository, BunPersonalAgentRepository, BunPersonalSourceRepository, BunSyncBlobRepository, BunSyncRepository, BunUserRepository, legacyPersonalId } from '@techspar/db'
import { FileCandidateProfileRepository, FileMigrationStore, TarGzipArchiveCodec, FilePersonalDocumentStore, PortablePersonalDocumentExtractor } from '@techspar/platform'
import { activatePersonalSource } from '../../apps/api/src/boot/personal-source.ts'
import { dependencyStub } from '../contracts/real-service-harness.ts'
import { blobTransport } from './helpers/blob-transport.ts'

const cleanup:Array<()=>Promise<void>>=[]
afterEach(async()=>{for(const action of cleanup.splice(0).reverse())await action()})
async function fixture(mode:'server'|'replica'='replica',accountId='local-user'){
  const directory=await mkdtemp(join(tmpdir(),'techspar-personal-source-')),path=join(directory,'source.sqlite'),database=new Database(path,{create:true})
  cleanup.push(async()=>{database.close();await rm(directory,{recursive:true})})
  const users=new BunUserRepository(database,'synthetic@example.test');users.initialize();await users.create({id:accountId,email:'synthetic@example.test',name:'合成资料账户',password:'unused'})
  let permitted=true
  const blobs:BunSyncBlobRepository=new BunSyncBlobRepository(database,{accountByteLimit:100*1024*1024,serverEpoch:()=>sync.info().epoch,authorizeSource:()=>permitted,authorizeDevice:()=>permitted})
  const source=new BunPersonalSourceRepository(database,blobs,{run:(user,keys,action)=>sync.sourceTransaction(user,keys,action)},()=>permitted,user=>sync.workspaceStatus(user).phase==='aligning')
  const sync:BunSyncRepository=new BunSyncRepository(database,source.sources,{mode,authorize:()=>permitted,authorizeSource:()=>permitted,validateAttachment:(user,ref)=>blobs.requireReference(user,ref)})
  const repository=new BunPersonalAgentRepository(database,source),legacy=new BunPersonalAgentRepository(database);repository.initialize()
  return {directory,path,database,accountId,source,repository,legacy,sync,blobs,revoke:()=>{permitted=false},activate:(allowLegacyMigration=true)=>activatePersonalSource({dataDir:directory,repository:source,sync,allowLegacyMigration}),content:(type:'personal_document'|'personal_conversation',id:string)=>source.sources.find(adapter=>adapter.type===type)!.read(database,accountId,id)!}
}
async function upload(f:Awaited<ReturnType<typeof fixture>>,id=crypto.randomUUID(),text='合成原文'){
  const stored=`${id}.md`,bytes=new TextEncoder().encode(text);await f.source.save(f.accountId,stored,bytes);await f.repository.createDocument({documentId:id,userId:f.accountId,filename:'notes.md',storedName:stored,extension:'.md',sizeBytes:bytes.byteLength});return{id,bytes}
}
const message=(content:string,parent:string|null=null)=>({message_id:crypto.randomUUID(),parent_message_id:parent,role:'user' as const,content,created_at:''})

test('stopped migration preserves original files and identities, resumes staging and rolls back activation as one transaction',async()=>{
  const f=await fixture(),files=new FilePersonalDocumentStore(f.directory),oldDoc='0123456789abcdef0123456789abcdef',oldConversation='old-conversation',bytes=new TextEncoder().encode('真实原件字节测试')
  f.database.exec(`DROP TABLE personal_documents;DROP TABLE personal_conversations;
    CREATE TABLE personal_documents(document_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,filename TEXT NOT NULL,stored_name TEXT NOT NULL,extension TEXT NOT NULL,size_bytes INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'indexing',chunk_count INTEGER NOT NULL DEFAULT 0,error TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP,updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE personal_conversations(conversation_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,title TEXT NOT NULL DEFAULT '新对话',messages TEXT NOT NULL DEFAULT '[]',created_at TEXT DEFAULT CURRENT_TIMESTAMP,updated_at TEXT DEFAULT CURRENT_TIMESTAMP);`)
  f.source.installGate()
  await files.save(f.accountId,`${oldDoc}.md`,bytes);await files.save(f.accountId,'.unfinished.tmp',new Uint8Array([1,2]))
  await f.legacy.createDocument({documentId:oldDoc,userId:f.accountId,filename:'notes.md',storedName:`${oldDoc}.md`,extension:'.md',sizeBytes:bytes.byteLength})
  await f.legacy.createConversation({conversationId:oldConversation,userId:f.accountId,title:'旧对话'})
  await f.legacy.saveConversation(oldConversation,f.accountId,[{role:'user',content:'旧输入',created_at:'',sources:[{document_id:oldDoc,filename:'notes.md'}]}])
  const oldRows=f.database.query('SELECT * FROM personal_conversations').all()
  await expect(f.activate(false)).rejects.toThrow('显式允许')
  const stage=f.source.stageLegacyConversation.bind(f.source);f.source.stageLegacyConversation=(...args)=>{stage(...args);throw new Error('synthetic stage interruption')}
  await expect(f.activate()).rejects.toThrow('stage interruption');expect(f.database.query('SELECT * FROM personal_conversations').all()).toEqual(oldRows)
  expect(f.sync.pending(f.accountId).edits).toBe(0);f.source.stageLegacyConversation=stage
  const seed=f.sync.seed.bind(f.sync);f.sync.seed=()=>{throw new Error('synthetic activation failure')}
  await expect(f.activate()).rejects.toThrow('activation failure');expect(f.database.query('SELECT * FROM personal_conversations').all()).toEqual(oldRows)
  expect(f.database.query("SELECT 1 FROM source_migrations WHERE module='personal_agent'").get()).toBeNull();f.sync.seed=seed
  await f.activate()
  const document=(await f.repository.getDocument(legacyPersonalId('document',oldDoc),f.accountId))!,conversation=(await f.repository.getConversation(legacyPersonalId('conversation',oldConversation),f.accountId))!
  expect(await f.source.read(f.accountId,document.stored_name!)).toEqual(bytes);expect(new Uint8Array(await readFile(join(f.directory,'users',f.accountId,'library',`${oldDoc}.md`)))).toEqual(bytes)
  expect(document.status).toBe('needs_reindex');expect(conversation.messages[0]!.message_id).toBeString();expect(conversation.messages[0]!.sources![0]!.document_id).toBe(document.document_id)
  expect(f.database.query('SELECT 1 FROM source_recovery_material WHERE module=?').all('personal_agent')).toHaveLength(1)
  expect(()=>f.database.query('UPDATE personal_conversations SET title=?').run('旧 writer')).toThrow('personal_source_write_required')
  await f.source.save('another-account','same-id.md',bytes)
  await f.repository.createDocument({documentId:document.document_id,userId:'another-account',filename:'same.md',storedName:'same-id.md',extension:'.md',sizeBytes:bytes.length})
  expect((await f.repository.getDocument(document.document_id,f.accountId))!.filename).toBe('notes.md')
  expect((await f.repository.getDocument(document.document_id,'another-account'))!.filename).toBe('same.md')
  const sequence=f.sync.workspaceStatus(f.accountId).localSequence;await f.activate();expect(f.sync.workspaceStatus(f.accountId).localSequence).toBe(sequence)
})

test('missing original, malformed messages and changed backup explicitly block migration without publishing old SQL',async()=>{
  const f=await fixture(),files=new FilePersonalDocumentStore(f.directory),id='legacy'
  await f.legacy.createDocument({documentId:id,userId:f.accountId,filename:'notes.md',storedName:'legacy.md',extension:'.md',sizeBytes:2})
  await expect(f.activate()).rejects.toThrow('缺少原件');await files.save(f.accountId,'legacy.md',new Uint8Array([1,2]))
  await f.legacy.createConversation({conversationId:'bad',userId:f.accountId,title:'损坏测试'});f.database.query('UPDATE personal_conversations SET messages=?').run('{')
  await expect(f.activate()).rejects.toThrow('JSON 损坏');f.database.query('UPDATE personal_conversations SET messages=?').run('[]')
  const seed=f.sync.seed.bind(f.sync);f.sync.seed=()=>{throw new Error('interrupt')};await expect(f.activate()).rejects.toThrow('interrupt')
  const backup=f.database.query<{backup_path:string},[string]>('SELECT backup_path FROM source_migration_runs WHERE module=?').get('personal_agent')!.backup_path,snapshot=new Database(join(backup,'database.sqlite'))
  snapshot.query('UPDATE personal_documents SET filename=?').run('altered.md');snapshot.close();f.sync.seed=seed
  await expect(f.activate()).rejects.toThrow('备份与清单不一致');expect(f.sync.pending(f.accountId).edits).toBe(0)
})

test('source publication and indexing use the same original with private, generation-fenced projections',async()=>{
  const f=await fixture();await f.activate(false);const {id,bytes}=await upload(f),document=(await f.repository.getDocument(id,f.accountId))!,sequence=f.sync.workspaceStatus(f.accountId).localSequence
  expect(document.source_hash).toBe(f.content('personal_document',id).blobs[0]!.hash)
  await f.repository.replaceDocumentChunks({documentId:id,userId:f.accountId,filename:'notes.md',chunks:[{content:'合成原文',embedding:Float32Array.from([1,0])}],expectedSourceHash:document.source_hash,indexGeneration:document.index_generation,signature:'model-a'})
  expect((await f.repository.searchDocuments(f.accountId,Float32Array.from([1,0]),10,'model-a'))[0]!.document_hash).toBe(document.source_hash)
  expect(await f.repository.searchDocuments(f.accountId,Float32Array.from([1,0]),10,'model-b')).toEqual([])
  expect(f.sync.workspaceStatus(f.accountId).localSequence).toBe(sequence);expect(JSON.stringify(f.content('personal_document',id))).not.toContain('signature')
  const source=f.source.sources.find(source=>source.type==='personal_document')!,updated=encodePersonalDocument({filename:'changed.md',extension:'.md',size_bytes:bytes.length,created_at:'',updated_at:''},bytes,(data,media)=>f.blobs.put(f.accountId,data,media))
  f.database.transaction(()=>source.write(f.database,f.accountId,id,updated)).immediate()
  await expect(f.repository.replaceDocumentChunks({documentId:id,userId:f.accountId,filename:'notes.md',chunks:[{content:'迟到内容',embedding:Float32Array.from([1,0])}],expectedSourceHash:document.source_hash,indexGeneration:document.index_generation,signature:'model-a'})).rejects.toThrow('代际已变化')
  expect(await f.repository.searchDocuments(f.accountId,Float32Array.from([1,0]),10,'model-a')).toEqual([])
})

test('request ledger and user input roll back together, and expired or modified executions cannot overwrite messages',async()=>{
  const f=await fixture();await f.activate(false)
  f.database.exec("CREATE TRIGGER synthetic_chat_failure BEFORE INSERT ON personal_chat_executions BEGIN SELECT RAISE(ABORT,'ledger failure');END")
  const request={userId:f.accountId,message:'已保存输入',requestId:crypto.randomUUID(),parentMessageId:null}
  await expect(f.repository.beginChat(request)).rejects.toThrow('ledger failure');expect(await f.repository.listConversations(f.accountId)).toEqual([]);expect(f.sync.pending(f.accountId).edits).toBe(0)
  f.database.exec('DROP TRIGGER synthetic_chat_failure');const start=await f.repository.beginChat(request);if(start.kind!=='started')throw new Error('unexpected cache')
  const answer={...message('迟到回复',start.userMessage.message_id!),role:'assistant' as const}
  f.database.query('UPDATE personal_chat_executions SET lease_until=0').run();await expect(f.repository.finishChat(f.accountId,start,answer)).rejects.toThrow('租约已变化')
  expect((await f.repository.getConversation(start.conversation.conversation_id,f.accountId))!.messages).toHaveLength(1)
  await f.repository.preserveChatResult(f.accountId,start,answer,'expired');await f.repository.preserveChatResult(f.accountId,start,answer,'expired')
  expect(f.database.query('SELECT 1 FROM personal_chat_candidates').all()).toHaveLength(1)
  f.revoke();await expect(f.repository.renewChat(f.accountId,start)).rejects.toMatchObject({status:401})
})

test('three replicas transfer raw originals and complete message checkpoints without copying private execution or vectors',async()=>{
  const s=await fixture('server','cloud-user'),d=await fixture(),other=await fixture('replica','second-user');for(const f of [s,d,other])await f.activate(false)
  const info=s.sync.info(),device='1509325e-b438-4f0f-8ab5-7b67dc7166f4',identity=(f:typeof d)=>({localAccountId:f.accountId,cloudAccountId:s.accountId,origin:'https://sync.example.test',serverInstanceId:info.instanceId,epoch:info.epoch,generation:'1',deviceId:device})
  const service=(f:typeof d)=>new SyncWorkspaceService(f.sync,(_id,guard)=>blobTransport(s,f,guard),async()=>{})
  for(const f of [d,other])await service(f).synchronize(identity(f))
  const {id,bytes}=await upload(d),chat=await d.repository.beginChat({userId:d.accountId,message:'离线消息',requestId:crypto.randomUUID(),parentMessageId:null})
  if(chat.kind!=='started')throw new Error('unexpected cache')
  const reply={...message('离线回复',chat.userMessage.message_id!),role:'assistant' as const};await d.repository.finishChat(d.accountId,chat,reply)
  await service(d).synchronize(identity(d));await service(other).synchronize(identity(other))
  expect(await other.source.read(other.accountId,(await other.repository.getDocument(id,other.accountId))!.stored_name!)).toEqual(bytes)
  expect((await other.repository.getDocument(id,other.accountId))!.status).toBe('needs_reindex')
  expect((await other.repository.getConversation(chat.conversation.conversation_id,other.accountId))!.messages).toEqual((await d.repository.getConversation(chat.conversation.conversation_id,d.accountId))!.messages)
  expect(other.database.query('SELECT 1 FROM personal_chat_executions').all()).toEqual([])
  expect(other.database.query('SELECT 1 FROM memory_vectors').all()).toEqual([])
  const principal:SyncPrincipal={accountId:s.accountId,deviceId:device,generation:'1',authVersion:0},base=s.content('personal_document',id)
  s.sync.push(principal,{protocol_version:1,epoch:info.epoch,replica_generation:'1',group_id:crypto.randomUUID(),operations:[{op_id:crypto.randomUUID(),key:{type:'personal_document',id},base_revision:'1',base_content:base,content:deletedSyncContent(),resolves:[]}]})
  await service(other).synchronize(identity(other));expect(await other.repository.getDocument(id,other.accountId)).toBeUndefined()
})

test('a noncanonical remote conversation rolls back SQL, replication changes and receipt',async()=>{
  const f=await fixture('server');await f.activate(false);const id=crypto.randomUUID(),checkpoint={messages:[message('checkpoint')]},ref=f.blobs.put(f.accountId,new TextEncoder().encode(JSON.stringify(checkpoint,null,2)),'application/json'),principal:SyncPrincipal={accountId:f.accountId,deviceId:crypto.randomUUID(),generation:'1',authVersion:0}
  expect(()=>f.sync.push(principal,{protocol_version:1,epoch:f.sync.info().epoch,group_id:crypto.randomUUID(),replica_generation:'1',operations:[{op_id:crypto.randomUUID(),key:{type:'personal_conversation',id},base_revision:'0',base_content:null,resolves:[],content:{schema_version:1,deleted:false,payload:{title:'bad',created_at:'',updated_at:'',checkpoint:{$blob:ref.handle}},blobs:[ref]}}]})).toThrow('checkpoint 不一致')
  expect(await f.repository.getConversation(id,f.accountId)).toBeUndefined();expect(f.sync.highWater(f.accountId)).toBe('0');expect(f.database.query('SELECT 1 FROM sync_receipts').all()).toEqual([])
})

test('extractor rejects invalid text encoding while preserving BOM-defined text and missing blob errors',async()=>{
  const extractor=new PortablePersonalDocumentExtractor();await expect(extractor.extract('bad.txt',new Uint8Array([0xc3,0x28]))).rejects.toMatchObject({code:'personal_document_encoding_invalid'})
  expect(await extractor.extract('bom.txt',new Uint8Array([0xff,0xfe,0x2d,0x4e]))).toBe('中')
  const f=await fixture();await f.activate(false);const source=encodePersonalConversation({title:'test',created_at:'',updated_at:''},{messages:[]},(data,media)=>f.blobs.put(f.accountId,data,media))
  expect(()=>decodePersonalConversation(source,()=>{throw new AppError('原件损坏',409,'blob_hash_mismatch')})).toThrow('原件损坏')
})

function migration(f:Awaited<ReturnType<typeof fixture>>){
  return new DataMigrationService({database:new BunDataMigrationRepository(f.path),files:new FileMigrationStore(f.directory,undefined,false,false,false,true),codec:new TarGzipArchiveCodec(),profiles:new FileCandidateProfileRepository(f.directory),users:new BunUserRepository(f.database,'synthetic@example.test'),personal:{import:(user,snapshot,overwrite)=>f.source.importArchive(user,snapshot,overwrite),invalidate:user=>f.source.invalidateIndexes(user)}})
}
const archiveContext=(userId:string)=>({userId,requestId:'personal-archive',signal:new AbortController().signal})
test('modern personal archives preserve originals, stable citations and messages while excluding execution and indexes',async()=>{
  const s=await fixture(),d=await fixture('replica','destination-user');await s.activate(false);await d.activate(false)
  const {id,bytes}=await upload(s),chat=await s.repository.beginChat({userId:s.accountId,message:'原问题',requestId:crypto.randomUUID(),parentMessageId:null});if(chat.kind!=='started')throw new Error('unexpected cache')
  const hash=s.content('personal_document',id).blobs[0]!.hash
  await s.repository.finishChat(s.accountId,chat,{...message('引用回答',chat.userMessage.message_id!),role:'assistant',sources:[{document_id:id,filename:'notes.md',document_hash:hash,excerpt:'历史证据片段'}]})
  const exported=await migration(s).exportPersonal(archiveContext(s.accountId),false),archive=await new TarGzipArchiveCodec().unpack(exported.bytes)
  expect(archive.manifest!.source_modules).toEqual(['personal_agent']);expect([...archive.files.keys()].some(path=>path.includes('/library/'))).toBeFalse()
  const snapshotPath=join(s.directory,'portable.sqlite');await Bun.write(snapshotPath,archive.database!);const portable=new Database(snapshotPath,{readonly:true})
  try{for(const table of ['personal_chat_executions','personal_chat_candidates','personal_source_state','personal_index_state','memory_vectors'])expect(portable.query("SELECT 1 FROM sqlite_master WHERE name=?").get(table)).toBeNull()}finally{portable.close()}
  expect(await migration(d).importPersonal(archiveContext(d.accountId),exported.filename,exported.bytes,{dbStrategy:'skip',overwriteFiles:false})).toMatchObject({db_inserted:0,source_imported:2})
  expect(await d.source.read(d.accountId,(await d.repository.getDocument(id,d.accountId))!.stored_name!)).toEqual(bytes)
  expect((await d.repository.getConversation(chat.conversation.conversation_id,d.accountId))!.messages).toEqual((await s.repository.getConversation(chat.conversation.conversation_id,s.accountId))!.messages)
  const sequence=d.sync.workspaceStatus(d.accountId).localSequence
  expect(await migration(d).importPersonal(archiveContext(d.accountId),exported.filename,exported.bytes,{dbStrategy:'overwrite',overwriteFiles:false})).toMatchObject({source_imported:0,source_skipped:2})
  expect(d.sync.workspaceStatus(d.accountId).localSequence).toBe(sequence)
})

test('legacy archive SQL and original files are preflighted together before importing any source',async()=>{
  const s=await fixture(),d=await fixture('replica','destination-user'),files=new FilePersonalDocumentStore(s.directory),doc='old-doc',conversation='old-chat',bytes=new TextEncoder().encode('旧原件')
  await files.save(s.accountId,'old.md',bytes);await s.legacy.createDocument({documentId:doc,userId:s.accountId,filename:'old.md',storedName:'old.md',extension:'.md',sizeBytes:bytes.length})
  await s.legacy.createConversation({conversationId:conversation,userId:s.accountId,title:'旧会话'});await s.legacy.saveConversation(conversation,s.accountId,[{role:'user',content:'旧消息',created_at:''}])
  await d.activate(false)
  const oldPath=join(s.directory,'legacy.sqlite'),old=new BunPersonalAgentRepository(oldPath);old.initialize()
  await old.createDocument({documentId:doc,userId:s.accountId,filename:'old.md',storedName:'old.md',extension:'.md',sizeBytes:bytes.length});await old.createConversation({conversationId:conversation,userId:s.accountId,title:'旧会话'});await old.saveConversation(conversation,s.accountId,(await s.legacy.getConversation(conversation,s.accountId))!.messages);old.close()
  const codec=new TarGzipArchiveCodec(),database=(await new BunDataMigrationRepository(oldPath).exportPersonal(s.accountId))!,manifest={schema_version:1,exported_at:'',user_id:s.accountId,backup_kind:'personal' as const,includes_sensitive_credentials:false}
  const broken=await codec.pack({database,manifest,files:new Map()});await expect(migration(d).importPersonal(archiveContext(d.accountId),'legacy.tgz',broken,{dbStrategy:'overwrite',overwriteFiles:true})).rejects.toThrow('缺少原件')
  expect(d.sync.pending(d.accountId).edits).toBe(0)
  const good=await codec.pack({database,manifest,files:new Map([[`data/users/${s.accountId}/library/old.md`,bytes]])})
  expect(await migration(d).importPersonal(archiveContext(d.accountId),'legacy.tgz',good,{dbStrategy:'overwrite',overwriteFiles:true})).toMatchObject({source_imported:2})
  await s.activate();expect((await s.repository.getConversation(legacyPersonalId('conversation',conversation),s.accountId))!.messages.map(message=>message.message_id)).toEqual((await d.repository.getConversation(legacyPersonalId('conversation',conversation),d.accountId))!.messages.map(message=>message.message_id))
})

test('personal archive groups roll back together, tombstones cannot revive, and explicit index invalidation fences pending work',async()=>{
  const f=await fixture();await f.activate(false);const {id}=await upload(f),doc=(await f.repository.getDocument(id,f.accountId))!
  await f.source.invalidateIndexes(f.accountId)
  await expect(f.repository.replaceDocumentChunks({documentId:id,userId:f.accountId,filename:doc.filename,expectedSourceHash:doc.source_hash,indexGeneration:doc.index_generation,signature:'model',chunks:[{content:'旧索引',embedding:Float32Array.from([1,0])}]})).rejects.toThrow('代际已变化')
  const entry=(index:number)=>({id:crypto.randomUUID(),header:{title:`archive ${index}`,created_at:'',updated_at:''},messages:[message(`record ${index}`)]}),conversations=Array.from({length:125},(_,index)=>entry(index)),bad={...entry(126),header:{title:'',created_at:'',updated_at:''}},before=f.sync.workspaceStatus(f.accountId).localSequence
  await expect(f.source.importArchive(f.accountId,{documents:[],conversations:[...conversations,bad]},true)).rejects.toThrow()
  expect(await f.repository.listConversations(f.accountId)).toEqual([]);expect(f.sync.workspaceStatus(f.accountId).localSequence).toBe(before)
  const archived=entry(0);await f.source.importArchive(f.accountId,{documents:[],conversations:[archived]},true);await f.repository.deleteConversation(archived.id,f.accountId)
  await expect(f.source.importArchive(f.accountId,{documents:[],conversations:[archived]},true)).rejects.toThrow('new identity')
})

for(const change of ['revoked','ledger failure'] as const)test(`a pending Agent call after ${change} propagates cancellation and preserves a late response`,async()=>{
  const f=await fixture();await f.activate(false);let started!:()=>void,release!:(answer:string)=>void,signal!:AbortSignal
  const entered=new Promise<void>(done=>{started=done}),gate=new Promise<string>(done=>{release=done})
  const service=new PersonalAgentService({repository:f.repository,files:f.source,extractor:new PortablePersonalDocumentExtractor(),embeddings:{async embed(_context,texts){return texts.map(()=>Float32Array.from([1,0]))},async signature(){return 'synthetic'},reset(){}},ai:{async complete(context){signal=context.signal;started();return gate},async *stream(){throw new Error('unexpected stream')}},profile:dependencyStub<ProfileUseCases>({async get(){return defaultProfile()},async dueReviews(){return []}}),ids:{next:()=>crypto.randomUUID()},chatHeartbeatMs:5})
  const pending=service.chat(archiveContext(f.accountId),'待保留输入',undefined,{requestId:crypto.randomUUID(),parentMessageId:null}).catch(error=>error)
  await entered
  if(change==='revoked'){f.revoke();await new Promise(done=>setTimeout(done,15));expect(signal.aborted).toBeTrue()}
  else f.database.exec("CREATE TRIGGER synthetic_ledger_update_failure BEFORE UPDATE ON personal_chat_executions BEGIN SELECT RAISE(ABORT,'ledger update failure');END")
  release('迟到模型回复');const error=await pending;expect(error.code).toBe('personal_result_preserved')
  if(change==='ledger failure')expect(error.message).toContain('失败登记未完成')
  expect(f.database.query('SELECT 1 FROM personal_chat_candidates').all()).toHaveLength(1)
  const stored=f.database.query<{messages:string},[]>('SELECT messages FROM personal_conversations').get()!;expect(JSON.parse(stored.messages).map((message:{content:string})=>message.content)).toEqual(['待保留输入'])
})

 test('tampered staging is checked against original SQL and file hashes again before activation',async()=>{
  const f=await fixture(),files=new FilePersonalDocumentStore(f.directory),bytes=new TextEncoder().encode('原件证据')
  await files.save(f.accountId,'old.md',bytes);await f.legacy.createDocument({documentId:'old',userId:f.accountId,filename:'old.md',storedName:'old.md',extension:'.md',sizeBytes:bytes.length})
  const seed=f.sync.seed.bind(f.sync);f.sync.seed=()=>{throw new Error('interrupt')};await expect(f.activate()).rejects.toThrow('interrupt')
  const stage=f.database.query<{content:string},[]>('SELECT content FROM personal_source_staging').get()!,content=JSON.parse(stage.content);content.payload.filename='tampered.md'
  f.database.query('UPDATE personal_source_staging SET content=?').run(JSON.stringify(content));f.sync.seed=seed
  await expect(f.activate()).rejects.toThrow('staging 与旧 SQL 内容不一致');expect(f.sync.pending(f.accountId).edits).toBe(0);expect((await f.legacy.getDocument('old',f.accountId))!.filename).toBe('old.md')
  f.database.query('UPDATE personal_source_staging SET content=?').run(stage.content);await f.activate()
})
