import { afterEach, describe, expect, test } from 'bun:test'
import {
  defaultProfile,
  SettingsOperationsService,
  type KnowledgeStore,
  type KnowledgeVectorRepository,
  type PersonalAgentUseCases,
  type ProviderSettingsRepository,
} from '@techspar/core'
import { loadResponseFixture, loadTextFixture } from './fixture.ts'
import { responseInventory } from './response-inventory.ts'
import { boundaryApp, jsonHeaders, unavailable } from './test-app.ts'
import { profileSourceFixture } from '../helpers/profile-source-fixture.ts'

const normalizedTime = '2026-01-01T00:00:00.000Z'

const cleanups: Array<() => void> = []
afterEach(() => { for (const close of cleanups.splice(0).reverse()) close() })
async function profileFixture() { const f = await profileSourceFixture(); cleanups.push(f.close); return f }

function dependencyStub<T extends object>(methods: Partial<T>): T {
  return new Proxy(methods, {
    get(target, property, receiver) {
      return Reflect.has(target, property)
        ? Reflect.get(target, property, receiver)
        : Reflect.get(unavailable, property)
    },
  }) as T
}

function fixtureFor(operation: string): string {
  const entry = responseInventory.find((entry) => entry.operation === operation)
  expect(entry?.fixture, `${operation} fixture`).toBeDefined()
  return entry!.fixture!
}

function parseSseEvents(body: string): Array<Record<string, unknown>> {
  return body.trim().split(/\r?\n\r?\n/).map((frame) => {
    expect(frame).toStartWith('data: ')
    return JSON.parse(frame.slice('data: '.length)) as Record<string, unknown>
  })
}

describe('HTTP response fixtures from real services', () => {
  test('matches the profile viewed marker and persists it for the authenticated user', async () => {
    const f = await profileFixture(), repository = f.repository
    const stored = defaultProfile()
    stored.stats.total_sessions = 3
    stored.topic_mastery = { typescript: { score: 72 }, python: { level: 3 }, javascript: { score: 0, level: 4 } }
    f.seedProfile(stored)

    const response = await f.run(() => boundaryApp({ profile: f.service }).request('/api/profile/viewed', {
      method: 'POST', headers: jsonHeaders,
    }))
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('application/json')
    const marker = await response.json() as Record<string, unknown>
    expect(marker.at).toBeString()
    expect(marker.at).toBe(new Date(marker.at as string).toISOString())
    expect((await repository.load('user-a')).view_marker).toEqual(marker)
    expect({ ...marker, at: normalizedTime }).toEqual(
      await loadResponseFixture(fixtureFor('POST /api/profile/viewed')),
    )
  })

  test('matches index rebuild SSE progress and completion events from the real service', async () => {
    const f = await profileFixture(), repository = f.repository
    const stored = defaultProfile()
    stored.weak_points = [{ point: '事件循环', topic: 'typescript' }]
    f.seedProfile(stored)
    const lastRebuilds = new Map<string, string>()
    const chunks = new Map<string, Parameters<KnowledgeVectorRepository['replaceChunks']>[0]['chunks']>()
    const settingsOperations = new SettingsOperationsService({
      chats: unavailable as never,
      embeddingDrivers: unavailable as never,
      embeddings: { async embed(_context, texts) { return texts.map(() => Float32Array.from([1, 0])) } },
      index: { async invalidateUser() {}, resetEmbeddingClient() {}, async rebuildTopic() {} },
      vectors: dependencyStub<KnowledgeVectorRepository>({
        async replaceChunks(input) { chunks.set(`${input.userId}:${input.chunkType}`, input.chunks) },
      }),
      knowledge: dependencyStub<KnowledgeStore>({
        async loadTopics() { return { typescript: { name: 'TypeScript', icon: '', dir: 'typescript' } } },
      }),
      personal: dependencyStub<PersonalAgentUseCases>({ async hasDocuments() { return true }, async reindexAll() { return 1 } }),
      profile: f.service, profileIndex: f.index,
      settings: dependencyStub<ProviderSettingsRepository>({
        async saveLastReindexAt(userId, value) { lastRebuilds.set(userId, value) },
      }),
    })

    const response = await f.run(() => boundaryApp({ settingsOperations }).request('/api/settings/rebuild-index', {
      method: 'POST', headers: jsonHeaders,
    }))
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    const body = await response.text()
    expect(body).toEndWith('\n\n')
    const events = parseSseEvents(body)
    const completion = events.at(-1)!
    expect(completion.last_rebuild_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/)
    expect(completion.last_rebuild_at).toBe(new Date(`${completion.last_rebuild_at}Z`).toISOString().slice(0, 19))
    expect(completion.last_rebuild_at).toBe(lastRebuilds.get('user-a'))
    expect(chunks.get('user-a:weak_point')).toBeUndefined()
    expect(await f.run(() => f.index.status(f.context))).toMatchObject({ status: 'ready', entry_count: 1 })
    events[events.length - 1] = { ...completion, last_rebuild_at: normalizedTime.slice(0, 19) }
    expect(events).toEqual(parseSseEvents(await loadTextFixture(fixtureFor('POST /api/settings/rebuild-index'))))
  })
})
