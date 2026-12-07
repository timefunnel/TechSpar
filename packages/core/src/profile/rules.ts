import type {DrillAttempt,DrillQuestion} from "../interview/drill-model.ts"
import {AppError} from '../kernel/errors.ts'
import {defaultProfile,type CandidateProfile,type WeakPoint} from "./model.ts"
import type {InterviewSession} from "../interview/model.ts"
export const BEHAVIOR_NAMESPACES=new Set(["reasoning","narrative","communication","metacognition"])
export const BEHAVIOR_ID=/^([a-z_]+)\.([a-z][a-z0-9_]*)$/

export function object(value: unknown): Record<string, unknown> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {} }

export function number(value: unknown): number | undefined { return typeof value === 'number' && Number.isFinite(value) ? value : undefined }

export function text(value: unknown): string { return typeof value === 'string' ? value.trim() : '' }

export function profileConceptKey(value: string): string { return value.toLowerCase().replace(/\s+/gu, '') }

export function profileCosine(left: Float32Array | undefined, right: Float32Array | undefined): number {
  if (!left || !right || left.length !== right.length || !left.length) return -1
  let dot = 0, leftNorm = 0, rightNorm = 0
  for (let index = 0; index < left.length; index++) { const a = left[index]!, b = right[index]!; dot += a * b; leftNorm += a * a; rightNorm += b * b }
  return leftNorm > 1e-12 && rightNorm > 1e-12 ? dot / Math.sqrt(leftNorm * rightNorm) : -1
}

export function profileTextMatch(query: string, candidates: readonly string[], vectors: ReadonlyMap<string, Float32Array>, threshold: number): number | undefined {
  const exact = candidates.findIndex(candidate => profileConceptKey(candidate) === profileConceptKey(query))
  if (exact >= 0) return exact
  let best: number | undefined, score = threshold
  for (let index = 0; index < candidates.length; index++) {
    const similarity = profileCosine(vectors.get(query.trim()), vectors.get(candidates[index]!.trim()))
    if (similarity >= score) { score = similarity; best = index }
  }
  return best
}

export function history(point: Record<string, unknown>): Array<Record<string, unknown>> {
  if (!Array.isArray(point.history)) point.history = []
  return point.history as Array<Record<string, unknown>>
}

export function markImproved(point: WeakPoint, now: string, evidence: string): void {
  if (point.improved) return
  point.improved = true; point.improved_at = now
  history(point).push({ date: now, event: 'improved', ...(evidence ? { evidence } : {}) })
}

export function markRegressed(point: WeakPoint, now: string, evidence: string): void {
  if (!point.improved) return
  point.improved = false
  history(point).push({ date: now, event: 'regressed', ...(evidence ? { evidence } : {}) })
}

export function reviewWeakPoint(point: WeakPoint, score: number, now: string, evidence: string): void {
  point.sr = sm2Update(object(point.sr), score, new Date(now))
  history(point).push({ date: now, event: 'reviewed', score, ...(evidence ? { evidence } : {}) })
}

export function observedWeakPoint(input: { point: string; topic: string; now: string; confidence?: number; score?: number; factId?: string }): WeakPoint {
  const { point, topic, now, score, confidence, factId } = input
  return {
    ...(factId ? { fact_id: factId } : {}), point, topic, source: 'observed', first_seen: now, last_seen: now,
    times_seen: 1, improved: false, archived: false, ...(confidence !== undefined ? { confidence } : {}),
    ...(score !== undefined ? { sr: sm2Update({}, score, new Date(now)) } : {}),
    history: [{ date: now, event: score !== undefined ? 'reviewed' : 'observed', ...(score !== undefined ? { score } : {}), evidence: point }],
  }
}

export function observedStrongPoint(input: { point: string; topic: string; now: string; confidence?: number; factId?: string }): WeakPoint {
  return { ...(input.factId ? { fact_id: input.factId } : {}), point: input.point, topic: input.topic, source: 'observed', first_seen: input.now, ...(input.confidence !== undefined ? { confidence: input.confidence } : {}) }
}

export function sm2Update(state: Record<string, unknown>, score: number, today = new Date()): Record<string, unknown> {
  const quality = score <= 2 ? 0 : score <= 4 ? 2 : score <= 5 ? 3 : score <= 7 ? 4 : 5
  let ease = Number(state.ease_factor || 2.5)
  let repetitions = Number(state.repetitions || 0)
  let interval: number
  if (quality >= 3) { interval = repetitions === 0 ? 1 : repetitions === 1 ? 3 : Math.trunc(Number(state.interval_days || 1) * ease); repetitions += 1 }
  else { interval = 1; repetitions = 0 }
  ease = Math.max(1.3, ease + (0.1 - (5 - quality) * (0.08 + (5 - quality) * 0.02)))
  const next = new Date(today.getTime()); next.setUTCDate(next.getUTCDate() + interval)
  return { interval_days: interval, ease_factor: Math.round(ease * 100) / 100, repetitions, next_review: next.toISOString().slice(0, 10), last_score: score }
}

export function applyBehaviorOps(profile: CandidateProfile, rawOps: unknown[], sessionId: string, now: string): void {
  for (const raw of rawOps) {
    const op = object(raw); const action = text(op.action).toUpperCase()
    if (!action || action === 'NOOP') continue
    const signalId = text(op.id); const match = signalId.match(BEHAVIOR_ID)
    if (!match || !BEHAVIOR_NAMESPACES.has(match[1]!)) continue
    const current = profile.behavior_signals[signalId]
    if (action === 'ADD' && !current) {
      const snippet = text(op.snippet)
      profile.behavior_signals[signalId] = {
        namespace: match[1], polarity: op.polarity === 'positive' ? 'positive' : 'negative', description: text(op.description),
        first_seen: now, last_seen: now, times_seen: 1, improved: false,
        examples: snippet ? [{ session_id: sessionId, date: now, snippet }] : [],
      }
      continue
    }
    if ((action === 'ADD' || action === 'UPDATE') && current) {
      const snippet = text(op.snippet)
      current.times_seen = Number(current.times_seen || 0) + 1; current.last_seen = now
      if (current.improved) { current.improved = false; history(current).push({ date: now, event: 'regressed', ...(snippet ? { evidence: snippet } : {}) }) }
      if (snippet) {
        const examples = Array.isArray(current.examples) ? current.examples as Array<Record<string, unknown>> : []
        examples.push({ session_id: sessionId, date: now, snippet }); current.examples = examples.slice(-5)
      }
      continue
    }
    if (action === 'IMPROVE' && current) {
      current.improved = true; current.improved_at = now
      history(current).push({ date: now, event: 'improved', evidence: text(op.evidence_snippet) })
    }
  }
}

export function sessionScore(session: Pick<InterviewSession, 'questions' | 'scores'>): { score?: number; coverage: number } {
  const values = session.scores.flatMap((raw) => {
    const score = number(raw.score); if (score === undefined) return []
    const difficulty = Math.max(1, number(raw.difficulty) || 1)
    return [{ score, difficulty }]
  })
  const coverage = session.questions.length ? Math.min(1, values.length / session.questions.length) : 1
  if (!values.length) return { coverage }
  const weight = values.reduce((sum, value) => sum + value.difficulty, 0)
  return { score: Math.round(values.reduce((sum, value) => sum + value.score * value.difficulty, 0) / weight * 100) / 10, coverage }
}

export function applyMastery(profile:CandidateProfile,topic:string|null|undefined,input:{score?:number|null;coverage:number;notes?:string},now:string):void {
  if(!topic)return
  if(['__proto__','prototype','constructor'].includes(topic))throw new AppError('画像领域身份无效，原材料保留',422,'invalid_profile_topic')
  const current=profile.topic_mastery[topic] ||= {}
  if(input.score!==undefined&&input.score!==null){
    const count=Math.max(0,Number(current.session_count||0)),previous=number(current.score)??Number(current.level||0)*20,coverage=Math.min(1,Math.max(0.1,input.coverage)),weight=Math.max(0.15,1/(count+1))*coverage
    current.score=Math.round((previous*(1-weight)+input.score*weight)*10)/10;current.session_count=count+1;delete current.level
  }
  if(input.notes?.trim())current.notes=input.notes
  current.last_assessed=now
}
export function masteryInput(session:Pick<InterviewSession,'topic'|'questions'|'scores'>,extraction:Record<string,unknown>):{score:number|null;coverage:number;notes:string}{
  const raw=object(extraction.topic_mastery),mastery=session.topic&&Object.keys(object(raw[session.topic])).length?object(raw[session.topic]):raw,actual=sessionScore(session)
  return{score:number(mastery.score)??actual.score??null,coverage:number(mastery.coverage)??actual.coverage,notes:text(mastery.notes)}
}
export function updateMastery(profile:CandidateProfile,session:Pick<InterviewSession,'topic'|'questions'|'scores'>,extraction:Record<string,unknown>,now:string):void {
  applyMastery(profile,session.topic,masteryInput(session,extraction),now)
}

export function roundedAverage(values: number[]): number | undefined {
  return values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length * 10) / 10 : undefined
}

export type ProfileStatsInput={session_id:string;mode:InterviewSession['mode'];topic:string|null;answer_count:number;average:number|null;dimensions:Record<string,number>}
export function statsInput(session:InterviewSession,extraction:Record<string,unknown>):ProfileStatsInput {
  const scores=session.scores.filter(raw=>number(raw.score)!==undefined),overall=object(session.overall),stored=object(overall.dimension_scores),dimensions=Object.fromEntries(Object.entries(Object.keys(stored).length?stored:object(extraction.dimension_scores)).filter(([,value])=>number(value)!==undefined)) as Record<string,number>
  return{session_id:session.session_id,mode:session.mode,topic:session.topic??null,answer_count:scores.length||session.transcript.filter(message=>message.role==='user'&&message.content.trim()).length,average:number(overall.avg_score)??number(extraction.avg_score)??roundedAverage(scores.map(raw=>number(raw.score)!))??null,dimensions}
}
export function updateStats(profile:CandidateProfile,session:InterviewSession,extraction:Record<string,unknown>,now:string):void {applyProfileStats(profile,statsInput(session,extraction),now)}
export function applyProfileStats(profile:CandidateProfile,input:ProfileStatsInput,now:string):void {
  const stats=profile.stats
  stats.total_sessions=Number(stats.total_sessions||0)+1
  const countKey=({resume:'resume_sessions',topic_drill:'drill_sessions',jd_prep:'job_prep_sessions',recording:'recording_sessions'} as const)[input.mode]
  stats[countKey]=Number(stats[countKey]||0)+1;stats.total_answers=Number(stats.total_answers||0)+input.answer_count
  if(input.average===null)return
  stats.score_history.push({date:now.slice(0,10),mode:input.mode,topic:input.topic,avg_score:input.average,session_id:input.session_id,...(Object.keys(input.dimensions).length?{dimension_scores:input.dimensions}:{})})

  const windows: Record<string, [string, number]> = { topic_drill: ['drill_avg_score', 20], resume: ['resume_avg_score', 10], jd_prep: ['job_prep_avg_score', 10], recording: ['recording_avg_score', 20] }
  for (const [mode, [key, window]] of Object.entries(windows)) {
    const value = roundedAverage(stats.score_history.filter((item) => item.mode === mode).map((item) => number(item.avg_score)).filter((item): item is number => item !== undefined).slice(-window))
    if (value !== undefined) stats[key] = value
  }
  stats.avg_score = roundedAverage(stats.score_history.map((item) => number(item.avg_score)).filter((item): item is number => item !== undefined).slice(-30)) || 0
  const recentDimensions = stats.score_history.filter((item) => Object.keys(object(item.dimension_scores)).length).slice(-5)
  if (recentDimensions.length) {
    const keys = new Set(recentDimensions.flatMap((item) => Object.keys(object(item.dimension_scores))))
    stats.dimension_scores = Object.fromEntries([...keys].flatMap((key) => {
      const value = roundedAverage(recentDimensions.map((item) => number(object(item.dimension_scores)[key])).filter((item): item is number => item !== undefined))
      return value === undefined ? [] : [[key, value]]
    }))
  }
}

export function prepare(profile: CandidateProfile): void {
  const base = defaultProfile()
  profile.weak_points ||= []; profile.strong_points ||= []; profile.behavior_signals ||= {}; profile.topic_mastery ||= {}
  profile.stats = { ...base.stats, ...(profile.stats || {}), score_history: profile.stats?.score_history || [] }
}

export type DrillProfileEvidence={session_id:string;topic:string;question:Pick<DrillQuestion,'id'|'kind'|'question'|'review_point'|'difficulty'>&{resume_context?:Pick<NonNullable<DrillQuestion['resume_context']>,'stage'>};attempt:Pick<DrillAttempt,'id'|'at'|'assistance'|'outcome'>&{feedback:Pick<DrillAttempt['feedback'],'score'>}}
export function applyDrillObservation(profile:CandidateProfile,observation:DrillProfileEvidence,factId?:string):WeakPoint|undefined {
  const {attempt,question,topic,session_id:sessionId}=observation

      prepare(profile)
      const applied = object(profile._drill_applied_attempts)
      if (Object.hasOwn(applied, attempt.id)) return
      const expression = question.resume_context?.stage === 'expression'
      let point = profile.weak_points.find(item => item.topic === topic && item.point === question.review_point && item.source !== 'consolidated' && (expression ? item.axis === 'performance' : item.axis !== 'performance'))
      if (!point) {
        point = { ...(factId ? { fact_id: factId } : {}), point: question.review_point, topic, source: 'observed', ...(expression ? { axis: 'performance' as const } : {}), first_seen: attempt.at, times_seen: 0, improved: false }
        profile.weak_points.push(point)
      }
      const productive = question.kind === 'code' || question.kind === 'scenario'
      const qualifies = attempt.outcome === 'independent_correct' && productive
      const entries = history(point)
      const previous = [...entries].filter(item => item.event === 'drill_reviewed').sort((a, b) => String(b.date).localeCompare(String(a.date)))[0]
      if (previous && String(previous.date) > attempt.at) {
        entries.push({ date: attempt.at, event: 'drill_reviewed', score: attempt.feedback.score, assistance: attempt.assistance, outcome: attempt.outcome, qualifies, affects_schedule: false, session_id: sessionId, question_id: question.id })
        applied[attempt.id] = true; profile._drill_applied_attempts = applied
        return point
      }
      // Assisted/recognition practice is useful, but does not lengthen the independent recall schedule.
      const sameDay = previous && String(previous.date).slice(0, 10) === attempt.at.slice(0, 10)
      const effectiveScore = qualifies && !sameDay ? attempt.feedback.score : Math.min(attempt.feedback.score, 4)
      point.sr = sm2Update(object(point.sr), effectiveScore, new Date(attempt.at))
      point.archived = false; delete point.archived_at; delete point.archived_reason
      point.last_seen = attempt.at; point.times_seen = Number(point.times_seen || 0) + 1
      point.drill_source = { session_id: sessionId, question_id: question.id }
      const previousDate = typeof previous?.date === 'string' ? previous.date.slice(0, 10) : ''
      const delayed = !!previousDate && previousDate < attempt.at.slice(0, 10)
      const previousQualified = previous?.qualifies === true
      point.improved = qualifies && delayed && previousQualified
      entries.push({ date: attempt.at, event: 'drill_reviewed', score: attempt.feedback.score, effective_score: effectiveScore, assistance: attempt.assistance, outcome: attempt.outcome, qualifies, affects_schedule: true, session_id: sessionId, question_id: question.id })
      if (point.improved) point.improved_at = attempt.at
      else delete point.improved_at
      if (!expression && attempt.assistance === 'independent' && productive) {
        updateMastery(profile, { topic, questions: [question], scores: [{ question_id: question.id, score: attempt.feedback.score, difficulty: question.difficulty }] }, {}, attempt.at)
      }
      applied[attempt.id] = true
      profile._drill_applied_attempts = applied
      profile.updated_at = attempt.at

  return point
}

export function applyProfileFeedback(target:WeakPoint,verdict:string,now:string):void {
  if(!['accurate','inaccurate','acknowledged'].includes(verdict))throw new AppError('画像反馈 verdict 无效',422,'invalid_profile_feedback')
  const confidence=target.confidence??0.7
  if(!Number.isFinite(confidence)||confidence<0||confidence>1)throw new AppError('原画像置信度无效，反馈未应用',422,'invalid_profile_confidence')
  target.user_acknowledged=true
  const entries=history(target)
  if(verdict==='accurate'){target.confidence=Math.round(Math.min(1,confidence+0.1)*100)/100;entries.push({date:now,event:'user_confirmed'})}
  if(verdict==='inaccurate'){target.confidence=Math.round(Math.max(0,confidence-0.3)*100)/100;entries.push({date:now,event:'user_refuted'});if(target.confidence<0.5)Object.assign(target,{archived:true,archived_at:now,archived_reason:'user_refuted'})}
}
