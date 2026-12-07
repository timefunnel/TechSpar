import { ProfileFactIdSchema, ProfileBaselineIdSchema, SyncProfileBaselinePayloadSchema, SyncProfileArtifactBodySchema, SyncProfileArtifactPayloadSchema, SyncProfileEventBodySchema, SyncProfileEventPayloadSchema, SyncProfileHistoryCapsuleSchema, type SyncProfileArtifactBody, type SyncProfileArtifactPayload, type SyncProfileEventBody, type SyncProfileEventPayload, type SyncProfileHistoryCapsule } from '@techspar/contracts'
import { AppError } from '../kernel/errors.ts'
import { canonicalSyncJson } from '../sync/model.ts'
import { defaultProfile, type CandidateProfile, type WeakPoint } from './model.ts'
import { applyBehaviorOps, applyDrillObservation, applyMastery, applyProfileFeedback, applyProfileStats, history, markImproved, markRegressed, profileConceptKey, reviewWeakPoint } from './rules.ts'
import { orderProfileEvents } from './sync-codec.ts'
export type ProfileSourceEvent = { id:string;meta:SyncProfileEventPayload;body:SyncProfileEventBody }
export type ProfileSourceArtifact = { id:string;meta:SyncProfileArtifactPayload;body:SyncProfileArtifactBody }
export type ProfileProjectionConflict = { event_id:string;artifact_ids:string[];code:'profile_material_missing'|'profile_fact_missing'|'profile_support_changed'|'profile_concurrent_retrospective'|'profile_historical_boundary' }
export type ProfileProjection = { profile:CandidateProfile;aliases:Map<string,string>;conflicts:ProfileProjectionConflict[] }
const key=profileConceptKey
const canonical=(value:unknown)=>canonicalSyncJson(value as Parameters<typeof canonicalSyncJson>[0])
function fail(message:string):never {throw new AppError(message,422,'invalid_profile_source')}
/** Rebuilds facts from an explicit historical branch and accepted events. It never invokes AI or embeddings. */
export function projectProfileSources(input:{baseline_id:string;history:SyncProfileHistoryCapsule;identity:{name:string;target_role:string};events:readonly ProfileSourceEvent[];artifacts:readonly ProfileSourceArtifact[]}):ProfileProjection {
  ProfileBaselineIdSchema.parse(input.baseline_id)
  const baseline=SyncProfileHistoryCapsuleSchema.parse(input.history)
  const identity=SyncProfileBaselinePayloadSchema.parse({kind:'identity',...input.identity});if(identity.kind!=='identity')fail('不是画像身份字段')
  const profile:CandidateProfile={...defaultProfile(),...structuredClone(baseline.profile),name:identity.name,target_role:identity.target_role,session_extractions:structuredClone(baseline.accepted_extractions),_drill_applied_attempts:Object.fromEntries(baseline.covered_drill_attempts.map(id=>[id,true]))}
  const aliases=new Map<string,string>(),conflicts:ProfileProjectionConflict[]=[],materials=new Map<string,ProfileSourceArtifact>(),reviewedSessions=new Set(baseline.covered_sessions),unprovenSessions=new Set(baseline.unproven_sessions),createdWeak=new Set<string>(),createdStrong=new Set<string>()
  const factId=(point:Record<string,unknown>)=>ProfileFactIdSchema.parse(point.fact_id)
  for(const point of [...profile.weak_points,...profile.strong_points]){const id=factId(point);if(aliases.has(id))fail('历史基线含重复事实身份');aliases.set(id,id)}
  for(const artifact of input.artifacts){ProfileFactIdSchema.parse(artifact.id);SyncProfileArtifactPayloadSchema.parse(artifact.meta);SyncProfileArtifactBodySchema.parse(artifact.body);if(artifact.meta.baseline_id!==input.baseline_id||artifact.meta.artifact_type!==artifact.body.kind||materials.has(artifact.id))fail('画像成果不属于当前历史分支或身份重复');materials.set(artifact.id,artifact)}
  const events=orderProfileEvents(input.events),byId=new Map(events.map(event=>[event.id,event]))
  for(const event of events){SyncProfileEventBodySchema.parse(event.body);if(event.meta.baseline_id!==input.baseline_id||event.meta.event_type!==event.body.kind||('artifact_id'in event.body&&event.body.artifact_id!==event.meta.artifact_id))fail('画像事件不属于当前历史分支或成果引用不一致')}
  const root=(id:string):string=>{const visited=new Set<string>();while(aliases.has(id)&&aliases.get(id)!==id){if(visited.has(id))fail('画像事实别名存在循环');visited.add(id);id=aliases.get(id)!}return id}
  const weak=(id:string)=>profile.weak_points.find(point=>factId(point)===root(id))
  const strong=(id:string)=>profile.strong_points.find(point=>factId(point)===root(id))
  const alias=(id:string,target:string)=>{if(aliases.has(id)&&root(id)!==root(target))fail('同一事实身份对应不同内容');aliases.set(id,root(target))}
  const isAncestor=(ancestor:string,id:string):boolean=>{const pending=[...byId.get(id)!.meta.parents],seen=new Set<string>();while(pending.length){const current=pending.pop()!;if(current===ancestor)return true;if(!seen.has(current)){seen.add(current);pending.push(...byId.get(current)!.meta.parents)}}return false}
  const retrospect=new Map<string,string[]>()
  const material=(event:ProfileSourceEvent,id:string,kind:SyncProfileArtifactBody['kind']):ProfileSourceArtifact|undefined=>{
    const value=materials.get(id);if(!value||value.body.kind!==kind){conflicts.push({event_id:event.id,artifact_ids:[id],code:'profile_material_missing'});return}return value
  }
  const miss=(event:ProfileSourceEvent,artifact_ids:string[]=[])=>conflicts.push({event_id:event.id,artifact_ids,code:'profile_fact_missing'})
  for(const event of events){
    const now=event.meta.occurred_at,body=event.body
    if(body.kind==='feedback'){
      const target=weak(body.fact_id);if(!target||target.source!=='consolidated'){miss(event);continue}applyProfileFeedback(target,body.verdict,now)
    }else if(body.kind==='drill'){
      const known=new Set(profile.weak_points.map(factId))
      const point=applyDrillObservation(profile,{session_id:body.session_id,topic:body.topic,question:body.question,attempt:body.attempt},body.fact_id)
      if(point){alias(body.fact_id,factId(point));if(!known.has(factId(point)))createdWeak.add(factId(point))}
    }else if(body.kind==='review'){
      const artifact=material(event,body.artifact_id,'review');if(!artifact||artifact.body.kind!=='review')continue
      if(artifact.body.session.session_id!==body.session_id||artifact.body.session.source_hash!==body.source_hash)fail('画像复盘成果与会话身份不一致')
      if(reviewedSessions.has(body.session_id)||unprovenSessions.has(body.session_id)){conflicts.push({event_id:event.id,artifact_ids:[body.artifact_id],code:'profile_historical_boundary'});continue}
      const knownWeak=new Set(profile.weak_points.map(factId)),knownStrong=new Set(profile.strong_points.map(factId));let missing=false
      for(const action of body.weak_actions){if(action.target_id&&!knownWeak.has(root(action.target_id)))missing=true;if(action.create)knownWeak.add(action.create.fact_id)}
      for(const action of body.reviewed_actions)if(!knownWeak.has(root(action.fact_id)))missing=true
      for(const action of body.strong_actions){if(action.target_id&&!knownStrong.has(root(action.target_id))||action.improve_id&&!knownWeak.has(root(action.improve_id)))missing=true;if(action.create)knownStrong.add(action.create.fact_id)}
      if(missing){miss(event,[body.artifact_id]);continue}
      const reviewed=new Set<string>()
      for(const action of body.weak_actions){
        let point=action.target_id?weak(action.target_id):undefined
        if(!point&&action.create){
          point=profile.weak_points.find(point=>createdWeak.has(factId(point))&&point.source!=='consolidated'&&point.axis===action.create!.axis&&key(point.point)===key(action.create!.point))
          if(point)alias(action.create.fact_id,factId(point));else {if(aliases.has(action.create.fact_id))fail('新观察重复使用已有事实身份');point=structuredClone(action.create);profile.weak_points.push(point);alias(action.create.fact_id,action.create.fact_id);createdWeak.add(factId(point));reviewed.add(factId(point));continue}
        }
        if(!point)fail('复盘观察没有合法事实目标')
        // One session can review a fact once even if two accepted observations alias it.
        if(reviewed.has(factId(point)))continue
        if(point.archived){point.archived=false;delete point.archived_at;delete point.archived_reason;history(point).push({date:now,event:'unarchived'})}
        markRegressed(point,now,action.evidence);point.last_seen=now;point.times_seen=(point.times_seen??1)+1;if(action.score!==null)reviewWeakPoint(point,action.score,now,action.evidence);else history(point).push({date:now,event:'observed',evidence:action.evidence});reviewed.add(factId(point))
      }
      for(const action of body.reviewed_actions){
        const point=weak(action.fact_id)!;if(!reviewed.has(factId(point))){if(action.score<5){markRegressed(point,now,action.evidence);point.last_seen=now;point.times_seen=(point.times_seen??1)+1}reviewWeakPoint(point,action.score,now,action.evidence);reviewed.add(factId(point))}
        if(action.score>=8)markImproved(point,now,action.evidence);else if(action.score<5)markRegressed(point,now,action.evidence)
      }
      for(const action of body.strong_actions){
        if(action.improve_id)markImproved(weak(action.improve_id)!,now,action.evidence)
        if(action.create){const current=profile.strong_points.find(point=>createdStrong.has(factId(point))&&key(point.point)===key(action.create!.point));if(current)alias(action.create.fact_id,factId(current));else {if(aliases.has(action.create.fact_id))fail('新观察重复使用已有事实身份');profile.strong_points.push(structuredClone(action.create));alias(action.create.fact_id,action.create.fact_id);createdStrong.add(action.create.fact_id)}}
      }
      const evidence=artifact.body.session
      applyBehaviorOps(profile,artifact.body.extraction.behavior_signals,evidence.session_id,now)
      applyMastery(profile,evidence.topic,evidence.mastery,now);applyProfileStats(profile,evidence,now)
      ;(profile.session_extractions as Record<string,unknown>)[body.session_id]=structuredClone(artifact.body.extraction);reviewedSessions.add(body.session_id)
    }else if(body.kind==='consolidation'){
      const artifact=material(event,body.artifact_id,'consolidation');if(!artifact||artifact.body.kind!=='consolidation')continue
      const captured=artifact.body.supporting_facts
      const changed=body.patterns.some(pattern=>pattern.supporting_ids.some(id=>{const current=weak(id),prior=captured.find(point=>point.fact_id===id);return !current||!prior||current.improved||current.archived||canonical(current)!==canonical(prior)}))
      if(changed){conflicts.push({event_id:event.id,artifact_ids:[body.artifact_id],code:'profile_support_changed'});continue}
      for(const pattern of body.patterns){
        const supporting=pattern.supporting_ids.map(id=>weak(id)!)
        if(pattern.point.source!=='consolidated'||supporting.some(point=>(point.source??'observed')!=='observed'||point.axis==='performance')||new Set(supporting.map(point=>point.topic)).size<2)fail('归纳成果没有合法的跨领域支持事实')
        if(weak(pattern.point.fact_id))fail('归纳成果重复使用事实身份')
        if(aliases.has(pattern.point.fact_id))fail('归纳成果重复使用已有事实身份')
        profile.weak_points.push(structuredClone(pattern.point));alias(pattern.point.fact_id,pattern.point.fact_id);createdWeak.add(pattern.point.fact_id)
        for(const point of supporting){point.archived=true;point.archived_at=now;point.archived_reason='superseded_by_consolidation';history(point).push({date:now,event:'archived',reason:`superseded by consolidation: ${pattern.point.point}`})}
      }
      profile.last_consolidation_at=now
    }else if(body.kind==='retrospective'){
      const artifact=material(event,body.artifact_id,'retrospective');if(!artifact||artifact.body.kind!=='retrospective')continue
      if(['__proto__','prototype','constructor'].includes(body.topic))fail('回顾领域身份无效')
      if(artifact.body.topic!==body.topic)fail('回顾成果与领域身份不一致')
      const current=retrospect.get(body.topic)??[],parents=current.filter(id=>isAncestor(id,event.id)),remaining=current.filter(id=>!parents.includes(id));remaining.push(event.id);retrospect.set(body.topic,remaining);
      for(let i=conflicts.length-1;i>=0;i--)if(conflicts[i]!.code==='profile_concurrent_retrospective'&&(byId.get(conflicts[i]!.event_id)!.body as Extract<SyncProfileEventBody,{kind:'retrospective'}>).topic===body.topic)conflicts.splice(i,1)
      if(remaining.length>1){const ids=remaining.map(id=>(byId.get(id)!.body as Extract<SyncProfileEventBody,{kind:'retrospective'}>).artifact_id);conflicts.push({event_id:event.id,artifact_ids:ids,code:'profile_concurrent_retrospective'});const previous=baseline.profile.topic_mastery[body.topic];if(previous?.retrospective!==undefined){(profile.topic_mastery[body.topic] ||= {}).retrospective=previous.retrospective;(profile.topic_mastery[body.topic]!).retrospective_at=previous.retrospective_at}else{delete profile.topic_mastery[body.topic]?.retrospective;delete profile.topic_mastery[body.topic]?.retrospective_at}}
      else {(profile.topic_mastery[body.topic] ||= {}).retrospective=artifact.body.text;profile.topic_mastery[body.topic]!.retrospective_at=artifact.meta.accepted_at}
    }else if(body.kind==='predicted'){
      const artifact=material(event,body.artifact_id,'predicted');if(!artifact)continue
      if(body.points.some(point=>point.target_id&&!weak(point.target_id))){miss(event,[body.artifact_id]);continue}
      for(const action of body.points){
        let point=action.target_id?weak(action.target_id):undefined
        if(!point&&action.create){point=profile.weak_points.find(point=>createdWeak.has(factId(point))&&!point.archived&&point.topic===action.create!.topic&&key(point.point)===key(action.create!.point));if(point)alias(action.create.fact_id,factId(point));else{if(aliases.has(action.create.fact_id))fail('预测成果重复使用已有事实身份');profile.weak_points.push(structuredClone(action.create));alias(action.create.fact_id,action.create.fact_id);createdWeak.add(action.create.fact_id);continue}}
        if(!point)fail('预测观察没有合法目标');point.last_seen=now;point.times_seen=(point.times_seen??1)+1
      }
    }
    profile.updated_at=now
  }
  return {profile,aliases,conflicts}
}
