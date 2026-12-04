import { randomUUID } from 'node:crypto'

import * as Y from 'yjs'
import { afterEach, describe, expect, inject, it } from 'vitest'

import { createPool, type Pool } from '../src/db/pool.js'
import { insertVersion, listVersions, type Queryable } from '../src/db/version-store.js'
import { createLogger } from '../src/logger.js'
import { startTestApp, type TestApp } from './helpers/app.js'
import { waitFor } from './helpers/client.js'
import {
  canonical,
  docOf,
  errorCode,
  ok,
  openHistory,
  paragraph,
  seedDocument,
  serverContent,
  setContent,
  waitForServerContent,
  type HistoryClient,
} from './helpers/history.js'

let app: TestApp | undefined
const opened: HistoryClient[] = []

async function start(overrides: Record<string, string> = {}, options: Parameters<typeof startTestApp>[1] = {}) {
  app = await startTestApp(overrides, options)
  return app
}
async function open(documentId: string, options: Parameters<typeof openHistory>[2] = {}) {
  if (!app) throw new Error('start the app first')
  const history = await openHistory(app.port, documentId, options)
  opened.push(history)
  return history
}

afterEach(async () => {
  opened.splice(0).forEach((h) => h.client.destroy())
  await app?.stop()
  app = undefined
})

const versionIn = (data: Record<string, unknown>): Record<string, unknown> => data.version as Record<string, unknown>
const versionsIn = (data: Record<string, unknown>): Array<Record<string, unknown>> =>
  data.versions as Array<Record<string, unknown>>

describe('version history: saving, listing and previewing', () => {
  it('lists nothing for a document with no history', async () => {
    await start()
    const alice = await open(randomUUID())

    expect(versionsIn(ok(await alice.ask('versions.list')))).toEqual([])
  })

  it('saves a named version of what is on screen NOW, and shows it in the list', async () => {
    await start()
    const id = randomUUID()
    const alice = await open(id, { name: 'Alice Example', userId: 'user-alice' })
    const draft = docOf(paragraph('the first draft'))
    setContent(alice.client, draft)
    await waitForServerContent(app!, id, draft)

    const created = versionIn(ok(await alice.ask('versions.create', { label: '  First   draft ' })))

    expect(created).toMatchObject({ kind: 'named', label: 'First draft', author: 'Alice Example' })
    expect(Date.now() - Date.parse(created.capturedAt as string)).toBeLessThan(10_000)
    const listed = versionsIn(ok(await alice.ask('versions.list')))
    expect(listed.map((v) => v.id)).toEqual([created.id])
  })

  it('does not put account ids in anything it sends', async () => {
    await start()
    const alice = await open(randomUUID(), { name: 'Alice Example', userId: 'user-secret-account-id' })
    await alice.ask('versions.create', { label: 'Mine' })
    await alice.ask('versions.list')

    expect(JSON.stringify(alice.received)).not.toContain('user-secret-account-id')
  })

  it('previews a version as a valid document, exactly as it was when it was saved', async () => {
    await start()
    const id = randomUUID()
    const alice = await open(id)
    const draft = docOf(
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Title' }] },
      paragraph('bold words', [{ type: 'bold' }]),
      paragraph('coloured', [{ type: 'textStyle', attrs: { color: '#ff0000' } }]),
    )
    setContent(alice.client, draft)
    await waitForServerContent(app!, id, draft)
    const created = versionIn(ok(await alice.ask('versions.create', { label: 'Snapshot' })))

    setContent(alice.client, docOf(paragraph('something else entirely')))
    await waitForServerContent(app!, id, docOf(paragraph('something else entirely')))
    const preview = ok(await alice.ask('versions.get', { versionId: created.id }))

    expect(preview.content).toEqual(canonical(draft))
    expect(versionIn(preview).id).toBe(created.id)
  })

  it('lists the newest first', async () => {
    await start()
    const alice = await open(randomUUID())
    for (const label of ['one', 'two', 'three']) {
      ok(await alice.ask('versions.create', { label }))
      await new Promise((resolve) => setTimeout(resolve, 5))
    }

    expect(versionsIn(ok(await alice.ask('versions.list'))).map((v) => v.label)).toEqual(['three', 'two', 'one'])
  })

  it('refuses a name that is empty, blank or too long, and cleans the rest', async () => {
    await start()
    const alice = await open(randomUUID())

    expect(errorCode(await alice.ask('versions.create', { label: '' }))).toBe('bad-request')
    expect(errorCode(await alice.ask('versions.create', { label: ' \n\t ' }))).toBe('bad-request')
    expect(errorCode(await alice.ask('versions.create', { label: 'x'.repeat(101) }))).toBe('bad-request')
    expect(errorCode(await alice.ask('versions.create', { label: 5 }))).toBe('bad-request')
    expect(versionIn(ok(await alice.ask('versions.create', { label: 'a\u202Eb\nc' }))).label).toBe('a b c')
  })

  it('stops at the configured number of named versions', async () => {
    await start({ SYNC_VERSION_NAMED_MAX: '2' })
    const alice = await open(randomUUID(), { role: 'owner' })
    const first = versionIn(ok(await alice.ask('versions.create', { label: 'one' })))
    ok(await alice.ask('versions.create', { label: 'two' }))

    expect(errorCode(await alice.ask('versions.create', { label: 'three' }))).toBe('limit-reached')

    ok(await alice.ask('versions.delete', { versionId: first.id }))
    ok(await alice.ask('versions.create', { label: 'three' })) // room again
  })

  it('refuses to preview a version too large to send, instead of trying', async () => {
    await start()
    const id = randomUUID()
    const alice = await open(id)
    const huge = new Y.Doc()
    const text = new Y.XmlText()
    huge.getXmlFragment('default').insert(0, [new Y.XmlElement('paragraph')])
    ;(huge.getXmlFragment('default').get(0) as Y.XmlElement).insert(0, [text])
    text.insert(0, 'x'.repeat(4_500_000))
    const stored = await insertVersion(app!.pool, {
      documentId: id,
      kind: 'named',
      label: 'Huge',
      state: Y.encodeStateAsUpdate(huge),
      capturedAt: new Date(),
      createdBy: { id: 'u', name: 'U' },
    })

    expect(errorCode(await alice.ask('versions.get', { versionId: stored.id }))).toBe('too-large')
    expect(versionsIn(ok(await alice.ask('versions.list'))).map((v) => v.id)).toContain(stored.id) // still listed
  })
})

describe('version history: who may do what', () => {
  it.each(['viewer', 'commenter'] as const)('refuses every operation for a %s, and changes nothing', async (role) => {
    await start()
    const id = randomUUID()
    const editor = await open(id, { role: 'editor' })
    const kept = versionIn(ok(await editor.ask('versions.create', { label: 'Kept' })))
    const outsider = await open(id, { role })

    expect(errorCode(await outsider.ask('versions.list'))).toBe('forbidden')
    expect(errorCode(await outsider.ask('versions.get', { versionId: kept.id }))).toBe('forbidden')
    expect(errorCode(await outsider.ask('versions.create', { label: 'Sneaky' }))).toBe('forbidden')
    expect(errorCode(await outsider.ask('versions.restore', { versionId: kept.id }))).toBe('forbidden')
    expect(errorCode(await outsider.ask('versions.delete', { versionId: kept.id }))).toBe('forbidden')

    expect((await listVersions(app!.pool, id, 10)).map((v) => v.label)).toEqual(['Kept'])
  })

  it('lets an editor use history but not delete, and an owner delete', async () => {
    await start()
    const id = randomUUID()
    const editor = await open(id, { role: 'editor' })
    const owner = await open(id, { role: 'owner' })
    const created = versionIn(ok(await editor.ask('versions.create', { label: 'Mine' })))

    expect(errorCode(await editor.ask('versions.delete', { versionId: created.id }))).toBe('forbidden')
    expect(versionsIn(ok(await owner.ask('versions.list')))).toHaveLength(1)

    expect(ok(await owner.ask('versions.delete', { versionId: created.id }))).toEqual({ id: created.id })
    expect(versionsIn(ok(await editor.ask('versions.list')))).toEqual([])
  })

  it('says "not found" for a version that does not exist, and for one already deleted', async () => {
    await start()
    const owner = await open(randomUUID(), { role: 'owner' })
    const missing = randomUUID()

    expect(errorCode(await owner.ask('versions.get', { versionId: missing }))).toBe('not-found')
    expect(errorCode(await owner.ask('versions.restore', { versionId: missing }))).toBe('not-found')
    expect(errorCode(await owner.ask('versions.delete', { versionId: missing }))).toBe('not-found')
  })

  it('keeps documents apart: another document’s version id opens, restores and deletes nothing', async () => {
    await start()
    const mine = randomUUID()
    const theirs = randomUUID()
    const them = await open(theirs, { role: 'owner' })
    const secret = versionIn(ok(await them.ask('versions.create', { label: 'Secret plans' })))
    const me = await open(mine, { role: 'owner' })

    expect(errorCode(await me.ask('versions.get', { versionId: secret.id }))).toBe('not-found')
    expect(errorCode(await me.ask('versions.restore', { versionId: secret.id }))).toBe('not-found')
    expect(errorCode(await me.ask('versions.delete', { versionId: secret.id }))).toBe('not-found')
    expect(versionsIn(ok(await me.ask('versions.list')))).toEqual([])
    expect(versionsIn(ok(await them.ask('versions.list'))).map((v) => v.label)).toEqual(['Secret plans']) // intact
  })

  it('takes the document from the connection, never from the message', async () => {
    await start()
    const mine = randomUUID()
    const theirs = randomUUID()
    const them = await open(theirs, { role: 'owner' })
    ok(await them.ask('versions.create', { label: 'Theirs' }))
    const me = await open(mine, { role: 'owner' })

    // A field the protocol does not have is refused outright, not quietly obeyed.
    expect(errorCode(await me.ask('versions.list', { documentId: theirs }))).toBe('bad-request')
    expect(errorCode(await me.ask('versions.create', { label: 'x', documentName: theirs }))).toBe('bad-request')
    expect((await listVersions(app!.pool, theirs, 10)).map((v) => v.label)).toEqual(['Theirs'])
  })

  it('tells editors and owners (only) when the history changes', async () => {
    await start()
    const id = randomUUID()
    const editor = await open(id, { role: 'editor' })
    const owner = await open(id, { role: 'owner' })
    const viewer = await open(id, { role: 'viewer' })

    ok(await editor.ask('versions.create', { label: 'New' }))

    await waitFor(() => owner.notices('versions.changed').length === 1 && editor.notices('versions.changed').length === 1)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(viewer.notices('versions.changed')).toEqual([])
  })
})

describe('version history: bad input never hurts the server', () => {
  // The server runs inside this test process, so an unhandled rejection in it would fail the run.
  const hostile = [
    'not json at all',
    '',
    '{',
    '[]',
    'null',
    '42',
    '"versions.list"',
    '{"type":"versions.list"}', // no id
    '{"type":"versions.list","id":""}',
    `{"type":"versions.list","id":"${'x'.repeat(65)}"}`,
    '{"type":"versions.explode","id":"1"}',
    '{"type":"versions.get","id":"1"}', // no version id
    '{"type":"versions.get","id":"1","versionId":"not-a-uuid"}',
    '{"type":"versions.get","id":"1","versionId":{"$ne":null}}',
    `{"type":"versions.get","id":"1","versionId":"${'0'.repeat(5000)}"}`,
    '{"type":"versions.create","id":"1","label":{"a":1}}',
    '{"type":"versions.create","id":"1","label":"x","extra":true}',
    '{"type":"versions.restore","id":"1","versionId":"\' OR 1=1 --"}',
    '{"__proto__":{"type":"versions.list"},"type":"versions.list","id":"1"}',
    '{"type":["versions.list"],"id":"1"}',
    '{"type":"versions.list","id":{"a":1}}',
  ]

  it('answers or ignores each hostile message, and keeps working', async () => {
    await start()
    const alice = await open(randomUUID(), { role: 'owner' })

    for (const payload of hostile) {
      alice.sendRaw(payload)
      await new Promise((resolve) => setTimeout(resolve, 5))
    }

    // After all of that: once the rate limit has refilled, a normal request is still answered, and
    // the history is untouched.
    await new Promise((resolve) => setTimeout(resolve, 1_200))
    expect(versionsIn(ok(await alice.ask('versions.list')))).toEqual([])
    const errors = alice.received.filter((m) => (m as { type?: string }).type === 'versions.error')
    expect(errors.length).toBeGreaterThan(0)
    for (const error of errors) expect(['bad-request', 'too-many-requests']).toContain((error as { code: string }).code)
  })

  it('ignores messages that are not about versions, without answering them', async () => {
    await start()
    const alice = await open(randomUUID())
    alice.sendRaw('{"type":"presence.self","id":"x"}')
    alice.sendRaw('hello')
    alice.sendRaw('{"type":"something.else","id":"abc"}')

    ok(await alice.ask('versions.list'))

    expect(alice.received.some((m) => (m as { id?: string }).id === 'abc')).toBe(false)
  })

  it('refuses an oversized request without parsing it, and says why with no echo of it', async () => {
    await start()
    const alice = await open(randomUUID())
    alice.sendRaw(JSON.stringify({ type: 'versions.create', id: '1', label: 'x'.repeat(5000) }))

    await waitFor(() => alice.received.some((m) => (m as { type?: string }).type === 'versions.error'))
    expect(JSON.stringify(alice.received)).not.toContain('xxxxxxxxxx')
    ok(await alice.ask('versions.list')) // and it carries on
  })

  it('slows a connection that asks too fast, then lets it carry on', async () => {
    await start()
    const alice = await open(randomUUID())

    const answers = await Promise.all(Array.from({ length: 40 }, () => alice.ask('versions.list')))

    const refused = answers.filter((a) => a.type === 'versions.error' && a.code === 'too-many-requests')
    expect(refused.length).toBeGreaterThan(20)
    expect(answers.length - refused.length).toBeLessThan(20)

    await new Promise((resolve) => setTimeout(resolve, 1200)) // the bucket refills
    ok(await alice.ask('versions.list'))
  })

  it('does not let one connection’s speed slow another’s', async () => {
    await start()
    const id = randomUUID()
    const noisy = await open(id)
    const calm = await open(id)

    await Promise.all(Array.from({ length: 30 }, () => noisy.ask('versions.list')))

    ok(await calm.ask('versions.list'))
  })
})

describe('version history: when the database fails', () => {
  let pool: Pool | undefined
  afterEach(async () => {
    await pool?.end()
    pool = undefined
  })

  /** A version database that talks to the real one, but fails whenever `failing()` says so. */
  function flaky(failing: () => boolean, only?: RegExp): Queryable {
    pool = createPool({ databaseUrl: inject('databaseUrl'), dbPoolMax: 4 }, createLogger('silent'))
    const real = pool
    return {
      query: ((text: string, values?: unknown[]) =>
        failing() && (only === undefined || only.test(text))
          ? Promise.reject(new Error('database unavailable (simulated)'))
          : real.query(text, values)),
    }
  }

  it('answers "unavailable", keeps the document and the server working, and recovers', async () => {
    let failing = false
    await start({}, { versionDb: flaky(() => failing) })
    const id = randomUUID()
    const alice = await open(id, { role: 'owner' })
    const draft = docOf(paragraph('typed during the outage'))

    failing = true
    expect(errorCode(await alice.ask('versions.list'))).toBe('unavailable')
    expect(errorCode(await alice.ask('versions.create', { label: 'x' }))).toBe('unavailable')
    setContent(alice.client, draft)
    await waitForServerContent(app!, id, draft) // editing is unaffected

    failing = false
    expect(versionsIn(ok(await alice.ask('versions.list')))).toEqual([])
  })

  it('never restores a version it could not keep a safety copy of the current text for', async () => {
    let failing = false
    await start({}, { versionDb: flaky(() => failing, /INSERT INTO document_versions/) })
    const id = randomUUID()
    await seedDocument(app!.store, id, docOf(paragraph('original')))
    const owner = await open(id, { role: 'owner' })
    const saved = versionIn(ok(await owner.ask('versions.create', { label: 'Original' })))
    const edited = docOf(paragraph('edited after saving'))
    setContent(owner.client, edited)
    await waitForServerContent(app!, id, edited)

    failing = true
    expect(errorCode(await owner.ask('versions.restore', { versionId: saved.id }))).toBe('unavailable')

    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(serverContent(app!, id)).toEqual(canonical(edited)) // the edit is still there: nothing was restored
  })
})
