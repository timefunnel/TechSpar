import { ProfileFactIdSchema, SyncProfileHistoryCapsuleSchema, type SyncProfileHistoryCapsule } from '@techspar/contracts'
import { canonicalSyncJson } from '../sync/model.ts'
import type { CandidateProfile } from './model.ts'
import type { ProfileMemorySourceEntry } from './ports.ts'
import type { ProfileSourceArtifact, ProfileSourceEvent } from './source-projection.ts'
import { profileReviewMemory } from './review-evidence.ts'

/** Text inputs are derived from accepted material. This function never embeds, mutates facts or replays training. */
export function profileMemorySourceEntries(input: { baseline_id: string; history: SyncProfileHistoryCapsule; profile: CandidateProfile; events: readonly ProfileSourceEvent[]; artifacts: readonly ProfileSourceArtifact[] }): ProfileMemorySourceEntry[] {
  const history = SyncProfileHistoryCapsuleSchema.parse(input.history), entries: ProfileMemorySourceEntry[] = []
  const append = (prefix: string, sessionId: string | undefined, at: string, values: readonly Omit<ProfileMemorySourceEntry, 'source_id' | 'createdAt'>[]) => {
    values.forEach((entry, index) => entries.push({ ...structuredClone(entry), source_id: `${prefix}/${index}`, createdAt: at, ...(sessionId ? { sessionId } : {}) }))
  }
  for (const entry of history.legacy_memory_text ?? []) append(`history/${input.baseline_id}/sql/${entry.id}`, entry.session_id ?? undefined, entry.created_at ?? '', [{ chunkType: entry.chunk_type, content: entry.content, ...(entry.topic !== null ? { topic: entry.topic } : {}), ...(entry.metadata !== null ? { metadata: entry.metadata } : {}) }])
  for (const [sessionId, extraction] of Object.entries(history.accepted_extractions)) {
    const accepted = history.accepted_memory_text[sessionId]
    if (accepted) append(`history/${input.baseline_id}/session/${sessionId}`, sessionId, accepted.createdAt, accepted.entries)
    else {
      const recorded = history.profile.stats.score_history.find(entry => entry.session_id === sessionId)
      const material = profileReviewMemory(extraction, { session_id: sessionId, ...(typeof recorded?.topic === 'string' ? { topic: recorded.topic } : {}), ...(typeof recorded?.mode === 'string' ? { mode: recorded.mode } : {}) }, recorded?.date ?? '')
      append(`history/${input.baseline_id}/session/${sessionId}`, sessionId, material.createdAt, material.entries)
    }
  }
  const accepted = new Set(input.events.filter(event => event.meta.baseline_id === input.baseline_id).flatMap(event => event.meta.artifact_id ? [event.meta.artifact_id] : []))
  for (const artifact of input.artifacts) if (accepted.has(artifact.id) && artifact.meta.baseline_id === input.baseline_id && artifact.body.kind === 'review') append(`artifact/${artifact.id}`, artifact.body.session.session_id, artifact.meta.accepted_at, artifact.body.memory)
  for (const point of input.profile.weak_points) if (!point.improved && !point.archived) entries.push({ source_id: `fact/${input.baseline_id}/${ProfileFactIdSchema.parse(point.fact_id)}`, chunkType: 'weak_point', content: point.point, ...(point.topic ? { topic: point.topic } : {}), createdAt: point.last_seen ?? point.first_seen ?? '', metadata: { source: point.source ?? 'observed' } })
  const seen = new Set<string>()
  return entries.sort((a, b) => a.source_id < b.source_id ? -1 : a.source_id > b.source_id ? 1 : 0).filter(entry => {
    const { source_id: _, ...text } = entry
    const key = canonicalSyncJson(text as Parameters<typeof canonicalSyncJson>[0])
    if (seen.has(key)) return false
    seen.add(key); return true
  })
}
