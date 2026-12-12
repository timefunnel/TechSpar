import type { DrillState } from '../interview/drill-model.ts'
import type { InterviewSession } from '../interview/model.ts'
import type { CandidateProfile, WeakPoint } from './model.ts'

type Fact = Record<string, unknown>
type Schedule = (state: Fact, score: number, date: Date) => Fact
function events(value: unknown): Fact[] { return Array.isArray(value) ? value : [] }
const fields = ['last_seen', 'times_seen', 'improved', 'improved_at', 'sr', 'archived', 'archived_at', 'archived_reason', 'drill_source'] as const

// Record where new evidence came from, including semantic matches to pre-existing observations.
// Only the original scheduling/counter fields are needed to replay an older observation.
export function trackObservations(profile: CandidateProfile, sessionId: string) {
  const facts = () => [...profile.weak_points, ...Object.values(profile.behavior_signals)]
  const before = new Map(facts().map(fact => [fact, { length: events(fact.history).length, original: { ...fact } }]))
  return () => {
    for (const fact of facts()) {
      const previous = before.get(fact)
      const added = events(fact.history).slice(previous?.length ?? 0)
      const example = events(fact.examples).at(-1)
      if (!added.length && example?.session_id !== sessionId) continue
      if (!previous || !Object.hasOwn(fact, 'observation_base')) {
        const original = previous?.original
        fact.observation_base = original ? Object.fromEntries(fields.filter(key => key in original).map(key => [key, original[key]])) : null
      }
      for (const event of added) {
        event.session_id = sessionId
        if (event.event === 'drill_reviewed') event.seen = 0
      }
      const seen = Number(fact.times_seen || 0) - Number(previous?.original.times_seen ?? (previous ? 1 : 0))
      if (added.length && seen > 0) added[0]!.seen = seen
    }
  }
}

export function sourceSessions(point: WeakPoint): string[] {
  return events(point.history).flatMap(event => typeof event.session_id === 'string' ? [event.session_id] : [])
}

function removeEvidence(fact: Fact, id: string, schedule: Schedule, signal = false): boolean {
  const all = events(fact.history)
  const older = events(fact.older_examples)
  const examples = [...older, ...events(fact.examples)]
  const kept = all.filter(item => item.session_id !== id)
  const remaining = examples.filter(item => item.session_id !== id)
  if (kept.length === all.length && remaining.length === examples.length) return true
  if (all.length) fact.history = kept
  if (older.length) fact.older_examples = older.filter(item => item.session_id !== id)
  if (examples.length) fact.examples = events(fact.examples).filter(item => item.session_id !== id)
  const tracked = Object.hasOwn(fact, 'observation_base')
  const base = fact.observation_base as Fact | null
  const evidence = kept.filter(item => item.session_id)
  const seen = signal ? remaining : evidence.filter(item => item.seen || item.event === 'drill_reviewed' && item.affects_schedule)
  const removed = signal ? examples.length - remaining.length : all.filter(item => item.session_id === id).reduce((sum, item) => sum + Number(item.seen ?? (item.affects_schedule ? 1 : 0)), 0)
  const count = Math.max(0, Number(fact.times_seen ?? removed) - removed)
  const changedManually = fact.user_acknowledged || kept.some(item => String(item.event).startsWith('user_'))
  if (!count && !changedManually && (base === null || !tracked && signal && removed && !remaining.length) && !evidence.length) return false
  if (removed) {
    fact.times_seen = count
    if (seen.length) {
      fact.last_seen = seen.at(-1)!.date
      if (base === null && count === seen.length) fact.first_seen = seen[0]!.date
    }
  }
  if (!tracked) {
    if ((fact.drill_source as Fact | undefined)?.session_id === id) delete fact.drill_source
    return true
  }
  const restore = (key: string) => {
    if (base && key in base) fact[key] = base[key]
    else delete fact[key]
  }
  if (!seen.length && (!count || count === Number(base?.times_seen ?? 1))) {
    restore('last_seen')
    restore('times_seen')
  }
  if (!changedManually) {
    restore('improved')
    restore('improved_at')
    if (!base) fact.improved = false
    if (!signal) {
      restore('sr')
      restore('drill_source')
      if (fact.archived_reason !== 'superseded_by_consolidation') {
        for (const key of ['archived', 'archived_at', 'archived_reason']) restore(key)
      }
    }
    let previousDrill: Fact | undefined
    for (const event of kept) {
      if (event.event === 'drill_reviewed' && event.seen === undefined) {
        previousDrill = event
        continue // already included in the original schedule
      }
      if (!event.session_id) continue
      if (event.event === 'unarchived' || event.event === 'drill_reviewed' && event.affects_schedule) {
        fact.archived = false
        delete fact.archived_at
        delete fact.archived_reason
      }
      if (event.event === 'improved') { fact.improved = true; fact.improved_at = event.date }
      if (event.event === 'regressed') fact.improved = false
      if (event.event === 'drill_reviewed' && event.affects_schedule) {
        fact.drill_source = { session_id: event.session_id, question_id: event.question_id }
        fact.improved = Boolean(event.qualifies && previousDrill?.qualifies && String(previousDrill.date).slice(0, 10) < String(event.date).slice(0, 10))
        if (fact.improved) fact.improved_at = event.date
        else delete fact.improved_at
        previousDrill = event
      }
      const score = event.event === 'reviewed' ? event.score : event.affects_schedule ? event.effective_score : undefined
      if (typeof score === 'number') fact.sr = schedule((fact.sr as Fact) || {}, score, new Date(String(event.date)))
    }
  }
  if (!evidence.length && !remaining.length) delete fact.observation_base
  return true
}

function removePatterns(profile: CandidateProfile, id: string): void {
  const removed = new Map<string, Set<string>>()
  profile.weak_points = profile.weak_points.filter(point => {
    if (point.source !== 'consolidated' || !Array.isArray(point.source_sessions) || !point.source_sessions.includes(id)) return true
    point.source_sessions = point.source_sessions.filter(source => source !== id)
    if (point.user_acknowledged) {
      if (Array.isArray(point.consolidates)) point.consolidates = point.consolidates.filter(name => profile.weak_points.some(item => item.point === name))
      return true
    }
    const reasons = removed.get(point.first_seen!) ?? new Set<string>()
    reasons.add(`superseded by consolidation: ${point.point}`)
    removed.set(point.first_seen!, reasons)
    return false
  })
  if (!removed.size) return
  for (const point of profile.weak_points) {
    const all = events(point.history)
    const kept = all.filter(entry => !(entry.event === 'archived' && removed.get(String(entry.date))?.has(String(entry.reason))))
    if (kept.length === all.length) continue
    point.history = kept
    if (point.archived_reason !== 'superseded_by_consolidation' || !removed.has(String(point.archived_at))) continue
    if (kept.some(entry => entry.event === 'archived' && entry.date === point.archived_at)) continue
    point.archived = false
    delete point.archived_at
    delete point.archived_reason
  }
  if (removed.has(profile.last_consolidation_at) && !profile.weak_points.some(point => point.source === 'consolidated' && point.first_seen === profile.last_consolidation_at)) {
    profile.last_consolidation_at = profile.weak_points.filter(point => point.source === 'consolidated').map(point => point.first_seen || '').sort().at(-1) || ''
  }
}

export function removeObservations(profile: CandidateProfile, session: InterviewSession, schedule: Schedule): void {
  const id = session.session_id
  profile.weak_points = profile.weak_points.filter(point => removeEvidence(point, id, schedule))
  removePatterns(profile, id)
  profile.strong_points = profile.strong_points.filter(point => {
    if (!Array.isArray(point.source_sessions) || !point.source_sessions.includes(id)) return true
    const other = point.source_sessions.filter(source => source !== id)
    point.source_sessions = other
    return other.length > 0 || !!point.user_acknowledged
  })
  for (const [key, signal] of Object.entries(profile.behavior_signals)) {
    if (!removeEvidence(signal, id, schedule, true)) delete profile.behavior_signals[key]
  }
  const drill = session.meta.drill_learning as DrillState | undefined
  const applied = profile._drill_applied_attempts as Fact | undefined
  if (applied && drill?.progress) {
    for (const { attempt } of Object.values(drill.progress)) if (attempt) delete applied[attempt.id]
  }
}
