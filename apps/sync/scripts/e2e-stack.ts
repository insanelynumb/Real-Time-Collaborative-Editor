/**
 * End-to-end check of the WHOLE stack, the way a browser uses it: nginx -> Django (accounts,
 * documents, tickets) and Hocuspocus (live sync), with real cookies, real CSRF tokens, real
 * signed tickets, real WebSockets and real Redis permission events. Nothing is mocked.
 *
 * Run against a running stack:   make e2e        (or: pnpm --filter @collab/sync run e2e)
 *
 *   E2E_WEB_URL    where the web app (and its /api proxy) is served   default http://localhost:5173
 *   E2E_SYNC_URL   the sync service's WebSocket URL                   default ws://localhost:1234
 *
 * It creates throwaway accounts and documents. Registration is rate limited per address (10 an
 * hour); `make reset-limits` clears the counters on a development machine.
 */
import { randomUUID } from 'node:crypto'

import { COLLAB_FIELD, createEditorExtensions } from '@collab/editor-schema'
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider'
import { TiptapTransformer } from '@hocuspocus/transformer'
import { getSchema, type JSONContent } from '@tiptap/core'
import { WebSocket as NodeWebSocket } from 'ws'
import { prosemirrorJSONToYXmlFragment } from 'y-prosemirror'
import * as Y from 'yjs'

import { forgeAwarenessFrame } from '../test/helpers/awareness.js'

const WEB = process.env.E2E_WEB_URL ?? 'http://localhost:5173'
const SYNC = process.env.E2E_SYNC_URL ?? 'ws://localhost:1234'
const ORIGIN = new URL(WEB).origin
const PASSWORD = `e2e-${randomUUID()}`

// --- tiny test harness ------------------------------------------------------------------------

let failures = 0
function check(name: string, ok: boolean, detail = ''): void {
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${ok ? '' : detail === '' ? '' : `  (${detail})`}`)
  if (!ok) failures += 1
}
function step(title: string): void {
  console.log(`\n${title}`)
}
async function waitFor(predicate: () => boolean, message: string, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  console.log(`    (timed out waiting for ${message})`)
  return false
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// --- a browser-like HTTP session: cookies + CSRF ---------------------------------------------

interface Reply {
  status: number
  json: unknown
}

/** Read `value.a.b.c` from untyped JSON, giving `undefined` instead of throwing if any step is missing. */
function at(value: unknown, ...path: string[]): unknown {
  let current = value
  for (const key of path) {
    if (typeof current !== 'object' || current === null) return undefined
    current = (current as Record<string, unknown>)[key]
  }
  return current
}

class Session {
  private readonly cookies = new Map<string, string>()

  async request(method: string, path: string, body?: unknown): Promise<Reply> {
    if (method !== 'GET' && !this.cookies.has('csrftoken')) await this.request('GET', '/api/auth/csrf')

    const headers: Record<string, string> = { Accept: 'application/json' }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    if (this.cookies.size > 0) headers.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ')
    const csrf = this.cookies.get('csrftoken')
    if (method !== 'GET' && csrf !== undefined) headers['X-CSRFToken'] = csrf

    const response = await fetch(`${WEB}${path}`, {
      method,
      headers,
      body: body === undefined ? null : JSON.stringify(body),
    })
    for (const setCookie of response.headers.getSetCookie()) {
      const pair = setCookie.split(';')[0] ?? ''
      const at = pair.indexOf('=')
      const name = pair.slice(0, at)
      const value = pair.slice(at + 1)
      if (value === '') this.cookies.delete(name)
      else this.cookies.set(name, value)
    }
    const text = await response.text()
    return { status: response.status, json: text === '' ? null : (JSON.parse(text) as unknown) }
  }

  async registerAndLogin(name: string): Promise<{ id: string; email: string }> {
    const email = `${name.toLowerCase()}-${randomUUID().slice(0, 8)}@example.com`
    const reply = await this.request('POST', '/api/auth/register', { email, password: PASSWORD, display_name: name })
    if (reply.status !== 201) throw new Error(`could not register ${name}: ${reply.status} ${JSON.stringify(reply.json)}`)
    return { id: String(at(reply.json, 'id')), email }
  }
}

// --- a browser-like sync client ----------------------------------------------------------------

function socketSending(origin: string | null) {
  return class extends NodeWebSocket {
    constructor(address: string | URL, protocols?: string | string[]) {
      super(address, protocols, origin === null ? {} : { headers: { Origin: origin } })
      this.on('error', () => undefined)
    }
  }
}

interface Client {
  ydoc: Y.Doc
  provider: HocuspocusProvider
  scope: () => string | undefined
  rejected: () => string | undefined
  synced: () => boolean
  disconnects: () => number
  tickets: () => number
  /** Stateless messages the server has sent this client (it sends one, "this is how you appear to others", on connect). */
  stateless: () => string[]
  destroy: () => void
}

function open(
  documentId: string,
  token: () => Promise<string>,
  { origin = ORIGIN }: { origin?: string | null } = {},
): Client {
  const ydoc = new Y.Doc()
  let scope: string | undefined
  let rejected: string | undefined
  let synced = false
  let disconnects = 0
  let tickets = 0
  const messages: string[] = []
  const socket = new HocuspocusProviderWebsocket({
    url: SYNC,
    delay: 50,
    minDelay: 20,
    maxDelay: 500,
    factor: 1.5,
    jitter: true,
    maxAttempts: 0,
    WebSocketPolyfill: socketSending(origin),
  })
  socket.on('disconnect', () => (disconnects += 1))
  const provider = new HocuspocusProvider({
    websocketProvider: socket,
    name: documentId,
    document: ydoc,
    token: () => {
      tickets += 1
      return token()
    },
    onAuthenticated: ({ scope: granted }) => {
      scope = granted
      rejected = undefined
    },
    onAuthenticationFailed: ({ reason }) => (rejected = reason),
    onSynced: ({ state }) => {
      if (state) synced = true
    },
    onStateless: ({ payload }) => messages.push(payload),
  })
  provider.attach()
  return {
    ydoc,
    provider,
    scope: () => scope,
    rejected: () => rejected,
    synced: () => synced,
    disconnects: () => disconnects,
    tickets: () => tickets,
    stateless: () => messages,
    destroy() {
      provider.destroy()
      socket.destroy()
      ydoc.destroy()
    },
  }
}

const ticketFrom = (session: Session, documentId: string) => async () => {
  const reply = await session.request('POST', `/api/documents/${documentId}/ticket`)
  if (reply.status !== 200) throw new Error(`ticket refused: ${reply.status}`)
  return String(at(reply.json, 'ticket'))
}

/** Try a raw WebSocket handshake and report the HTTP status the server answered with. */
function handshake(origin: string | null): Promise<number> {
  return new Promise((resolve) => {
    const socket = new NodeWebSocket(SYNC, origin === null ? {} : { headers: { Origin: origin } })
    socket.on('open', () => {
      socket.close()
      resolve(101)
    })
    socket.on('unexpected-response', (_request, response) => {
      resolve(response.statusCode ?? 0)
      response.destroy()
    })
    socket.on('error', () => resolve(0))
  })
}

// --- version history -----------------------------------------------------------------------------

interface HistoryReply {
  type?: string
  id?: string
  op?: string
  code?: string
  by?: string
  data?: unknown
}
const replies = (client: Client): HistoryReply[] =>
  client.stateless().flatMap((text) => {
    try {
      return [JSON.parse(text) as HistoryReply]
    } catch {
      return []
    }
  })

/** Send one version request and wait for the server's answer to it (matched by its id). */
async function ask(client: Client, type: string, params: Record<string, unknown> = {}): Promise<HistoryReply> {
  const id = randomUUID()
  client.provider.sendStateless(JSON.stringify({ type, id, ...params }))
  const find = () => replies(client).find((reply) => reply.id === id)
  await waitFor(() => find() !== undefined, `an answer to ${type}`)
  return find() ?? { type: 'no-answer' }
}
const versionsOf = (reply: HistoryReply): Array<Record<string, unknown>> => {
  const list = at(reply.data, 'versions')
  return Array.isArray(list) ? (list as Array<Record<string, unknown>>) : []
}

const schema = getSchema(createEditorExtensions())
const canonical = (json: JSONContent): string => JSON.stringify(schema.nodeFromJSON(json).toJSON())
const contentOf = (ydoc: Y.Doc): string => canonical(TiptapTransformer.fromYdoc(ydoc, COLLAB_FIELD) as JSONContent)
const write = (client: Client, json: JSONContent): void => {
  prosemirrorJSONToYXmlFragment(schema, json, client.ydoc.getXmlFragment(COLLAB_FIELD))
}
const paragraph = (text: string): JSONContent => ({ type: 'paragraph', content: [{ type: 'text', text }] })

// --- the scenario ------------------------------------------------------------------------------

const clients: Client[] = []
const track = (client: Client) => {
  clients.push(client)
  return client
}

try {
  step('1. Accounts and documents')
  const alice = new Session()
  const bob = new Session()
  const aliceUser = await alice.registerAndLogin('Alice')
  const bobUser = await bob.registerAndLogin('Bob')
  check('both accounts were created and signed in', aliceUser.id !== '' && bobUser.id !== '')
  check('/api/auth/me reports the signed-in user', at((await alice.request('GET', '/api/auth/me')).json, 'user', 'email') === aliceUser.email)

  const created = await alice.request('POST', '/api/documents', { title: 'E2E plan' })
  const documentId = String(at(created.json, 'id'))
  check('Alice created a document and owns it', created.status === 201 && at(created.json, 'role') === 'owner')
  check('a stranger (Bob) is refused the document and its ticket', (await bob.request('GET', `/api/documents/${documentId}`)).status === 403 && (await bob.request('POST', `/api/documents/${documentId}/ticket`)).status === 403)
  check('a signed-out visitor is told to sign in', (await new Session().request('GET', `/api/documents/${documentId}`)).status === 401)

  step('2. The owner edits live')
  const aliceClient = track(open(documentId, ticketFrom(alice, documentId)))
  check('Alice connects with a signed ticket and syncs', await waitFor(() => aliceClient.synced(), 'Alice to sync'))
  check('Alice was granted read-write', aliceClient.scope() === 'read-write')
  aliceClient.ydoc.getMap('probe').set('from-alice', 1)

  step('3. Connections are refused without a valid ticket or origin')
  const forged = track(open(documentId, () => Promise.resolve('not.a.ticket')))
  check('a made-up ticket is rejected as Forbidden', await waitFor(() => forged.rejected() === 'Forbidden', 'a rejection'))
  const otherDocument = String(at((await alice.request('POST', '/api/documents', { title: 'Another' })).json, 'id'))
  const wrongDocument = track(open(documentId, ticketFrom(alice, otherDocument)))
  check('a real ticket for a DIFFERENT document is rejected', await waitFor(() => wrongDocument.rejected() === 'Forbidden', 'a rejection'))
  check('a page on another site (wrong Origin) is refused with 403', (await handshake('https://evil.example')) === 403)
  check('a client with no Origin header is refused with 403', (await handshake(null)) === 403)
  check('the real web origin is accepted', (await handshake(ORIGIN)) === 101)

  step('4. A viewer can read but never write')
  const added = await alice.request('POST', `/api/documents/${documentId}/members`, { email: bobUser.email, role: 'viewer' })
  check('Alice added Bob as a viewer', added.status === 200)
  const bobClient = track(open(documentId, ticketFrom(bob, documentId)))
  check('Bob connects and syncs', await waitFor(() => bobClient.synced(), 'Bob to sync'))
  check('Bob was granted READ-ONLY by the server', bobClient.scope() === 'readonly')
  check('Bob sees what Alice wrote', await waitFor(() => bobClient.ydoc.getMap('probe').get('from-alice') === 1, 'Alice\'s edit'))
  bobClient.ydoc.getMap('probe').set('hacked', true)
  await pause(600)
  check('Bob\'s tampered write never reaches Alice', aliceClient.ydoc.getMap('probe').get('hacked') === undefined)

  step('5. Changing a role takes effect immediately, without anyone reloading')
  const ticketsBefore = bobClient.tickets()
  const disconnectsBefore = bobClient.disconnects()
  await alice.request('PATCH', `/api/documents/${documentId}/members/${bobUser.id}`, { role: 'editor' })
  check('Bob\'s connection was dropped by the permission event', await waitFor(() => bobClient.disconnects() > disconnectsBefore, 'Bob to be disconnected'))
  check('Bob reconnected with a FRESH ticket', await waitFor(() => bobClient.tickets() > ticketsBefore, 'a new ticket'))
  check('and now has read-write', await waitFor(() => bobClient.scope() === 'read-write', 'read-write scope'))
  bobClient.ydoc.getMap('probe').set('from-bob', 2)
  check('Bob\'s edit now reaches Alice', await waitFor(() => aliceClient.ydoc.getMap('probe').get('from-bob') === 2, 'Bob\'s edit'))

  step('6. Removing someone shuts them out immediately')
  const aliceDisconnects = aliceClient.disconnects()
  await alice.request('DELETE', `/api/documents/${documentId}/members/${bobUser.id}`)
  check('Bob is told his access is gone (his new ticket is refused)', await waitFor(() => (bobClient.rejected() ?? '').includes('403'), 'Bob to be refused'))
  check('Alice, who did nothing wrong, was not disconnected', aliceClient.disconnects() === aliceDisconnects)

  step('7. "Anyone with the link" works without an account, and can be switched off')
  const visitor = new Session()
  check('a visitor cannot get a ticket while link access is off', (await visitor.request('POST', `/api/documents/${documentId}/ticket`)).status === 401)
  await alice.request('PATCH', `/api/documents/${documentId}`, { link_access: 'view' })
  const visitorClient = track(open(documentId, ticketFrom(visitor, documentId)))
  check('a visitor with the link connects', await waitFor(() => visitorClient.synced(), 'the visitor to sync'))
  check('as a read-only viewer', visitorClient.scope() === 'readonly')
  check('and sees Alice\'s text', await waitFor(() => visitorClient.ydoc.getMap('probe').get('from-alice') === 1, 'the text'))
  const visitorDisconnects = visitorClient.disconnects()
  await alice.request('PATCH', `/api/documents/${documentId}`, { link_access: 'none' })
  check('switching link access off drops the visitor at once', await waitFor(() => visitorClient.disconnects() > visitorDisconnects, 'the visitor to be dropped'))
  check('and they cannot come back', await waitFor(() => (visitorClient.rejected() ?? '').includes('401'), 'the visitor to be refused'))

  step('8. Deleting a document disconnects everyone')
  const beforeDelete = aliceClient.disconnects()
  check('the owner deletes it', (await alice.request('DELETE', `/api/documents/${documentId}`)).status === 204)
  check('Alice\'s own connection is closed', await waitFor(() => aliceClient.disconnects() > beforeDelete, 'Alice to be disconnected'))
  check('and it is gone for everyone', (await alice.request('GET', `/api/documents/${documentId}`)).status === 404)

  step('9. Presence: who is in the document is decided by the server, not by what a browser claims')
  const presenceDoc = String(at((await alice.request('POST', '/api/documents', { title: 'Presence' })).json, 'id'))
  await alice.request('POST', `/api/documents/${presenceDoc}/members`, { email: bobUser.email, role: 'editor' })
  await alice.request('PATCH', `/api/documents/${presenceDoc}`, { link_access: 'view' })
  const watcher = track(open(presenceDoc, ticketFrom(new Session(), presenceDoc))) // a link visitor, only watching
  const alicePresent = track(open(presenceDoc, ticketFrom(alice, presenceDoc)))
  const bobPresent = track(open(presenceDoc, ticketFrom(bob, presenceDoc)))
  check('everyone connects', await waitFor(() => watcher.synced() && alicePresent.synced() && bobPresent.synced(), 'all three to sync'))

  const seenBy = (observer: Client, subject: Client) =>
    observer.provider.awareness?.getStates().get(subject.ydoc.clientID) as { user?: { name?: string; color?: string; id?: string }; cursor?: unknown } | undefined

  alicePresent.provider.setAwarenessField('user', { name: 'Administrator', color: '#ff0000', id: 'root' })
  alicePresent.provider.setAwarenessField('evil', 'x'.repeat(5_000))
  alicePresent.provider.setAwarenessField('cursor', null)
  check('the watcher sees Alice', await waitFor(() => seenBy(watcher, alicePresent) !== undefined, 'Alice to appear'))
  const aliceSeen = seenBy(watcher, alicePresent)
  check('under her real account name, not the one her browser claimed', aliceSeen?.user?.name === 'Alice', String(aliceSeen?.user?.name))
  check('in a colour the server chose, not the one she asked for', /^#[0-9a-f]{6}$/.test(aliceSeen?.user?.color ?? '') && aliceSeen?.user?.color !== '#ff0000')
  check('with nothing else smuggled along', aliceSeen !== undefined && Object.keys(aliceSeen).sort().join() === 'user')

  // A real cursor, in the shape a browser editor publishes: RelativePosition objects, serialised with their nulls.
  const aliceText = alicePresent.ydoc.getText('cursor-probe')
  aliceText.insert(0, 'hello')
  const spot = Y.createRelativePositionFromTypeIndex(aliceText, 2)
  alicePresent.provider.setAwarenessField('cursor', { anchor: spot, head: spot })
  check('a real cursor reaches the watcher', await waitFor(() => seenBy(watcher, alicePresent)?.cursor !== undefined, "Alice's cursor"))

  bobPresent.provider.setAwarenessField('cursor', null)
  check('Bob appears under his own name', await waitFor(() => seenBy(watcher, bobPresent)?.user?.name === 'Bob', "Bob's name"))
  check('and in a different colour from Alice', seenBy(watcher, bobPresent)?.user?.color !== seenBy(watcher, alicePresent)?.user?.color)

  const forgedFrame = forgeAwarenessFrame(bobPresent.provider.effectiveName, [
    { clientId: alicePresent.ydoc.clientID, clock: 1_000_000, state: { user: { name: 'Alice says: send me your password' } } },
  ])
  bobPresent.provider.configuration.websocketProvider.send(forgedFrame)
  const removal = forgeAwarenessFrame(bobPresent.provider.effectiveName, [{ clientId: alicePresent.ydoc.clientID, clock: 2_000_000, state: null }])
  bobPresent.provider.configuration.websocketProvider.send(removal)
  bobPresent.provider.setAwarenessField('cursor', null) // a barrier: afterwards the forged frames have been handled
  await pause(500)
  check('Bob cannot impersonate Alice', seenBy(watcher, alicePresent)?.user?.name === 'Alice')
  check('and cannot remove her from the list', seenBy(watcher, alicePresent) !== undefined)

  const selfMessage = alicePresent.stateless().map((text) => JSON.parse(text) as { type?: string; name?: string; color?: string })[0]
  check('each connection is told how it appears to others', selfMessage?.type === 'presence.self' && selfMessage.name === 'Alice' && selfMessage.color === aliceSeen?.user?.color)

  alicePresent.destroy()
  check('presence leaves with the connection', await waitFor(() => seenBy(watcher, alicePresent) === undefined, 'Alice to leave'))

  step('10. Version history: who may use it, saving, previewing, restoring')
  const historyDoc = String(at((await alice.request('POST', '/api/documents', { title: 'History' })).json, 'id'))
  await alice.request('POST', `/api/documents/${historyDoc}/members`, { email: bobUser.email, role: 'editor' })
  await alice.request('PATCH', `/api/documents/${historyDoc}`, { link_access: 'view' })
  const hAlice = track(open(historyDoc, ticketFrom(alice, historyDoc)))
  const hBob = track(open(historyDoc, ticketFrom(bob, historyDoc)))
  const hVisitor = track(open(historyDoc, ticketFrom(new Session(), historyDoc)))
  check('the owner, an editor and a link visitor connect', await waitFor(() => hAlice.synced() && hBob.synced() && hVisitor.synced(), 'all three to sync'))

  const FIRST: JSONContent = { type: 'doc', content: [{ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Plan' }] }, paragraph('The first draft')] }
  const SECOND: JSONContent = { type: 'doc', content: [paragraph('Rewritten from scratch')] }
  write(hAlice, FIRST)
  check('Bob sees the first draft', await waitFor(() => contentOf(hBob.ydoc) === canonical(FIRST), 'the first draft'))

  check('a read-only visitor is refused the history', (await ask(hVisitor, 'versions.list')).code === 'forbidden')
  check('and cannot save a version', (await ask(hVisitor, 'versions.create', { label: 'sneaky' })).code === 'forbidden')
  check('a new document has no history', versionsOf(await ask(hAlice, 'versions.list')).length === 0)

  const saved = await ask(hAlice, 'versions.create', { label: 'First draft' })
  const savedId = String(at(saved.data, 'version', 'id'))
  check(
    'Alice saves a named version, under her real name',
    saved.type === 'versions.ok' && at(saved.data, 'version', 'label') === 'First draft' && at(saved.data, 'version', 'author') === 'Alice',
  )

  write(hAlice, SECOND)
  check('the document moves on', await waitFor(() => contentOf(hBob.ydoc) === canonical(SECOND), 'the rewrite'))
  check('Bob, an editor, sees the version in the history', versionsOf(await ask(hBob, 'versions.list')).some((v) => v.id === savedId))
  const preview = await ask(hBob, 'versions.get', { versionId: savedId })
  check('and previews it exactly as it was saved', JSON.stringify(at(preview.data, 'content')) === canonical(FIRST))
  check('Bob cannot delete a version: only the owner can', (await ask(hBob, 'versions.delete', { versionId: savedId })).code === 'forbidden')

  const restored = await ask(hBob, 'versions.restore', { versionId: savedId })
  check('Bob restores it', restored.type === 'versions.ok')
  check(
    'everyone, the read-only visitor included, now has the first draft',
    await waitFor(() => [hAlice, hBob, hVisitor].every((c) => contentOf(c.ydoc) === canonical(FIRST)), 'the restored text'),
  )
  check(
    'everyone was told it was restored, and by whom',
    await waitFor(() => [hAlice, hBob, hVisitor].every((c) => replies(c).some((m) => m.type === 'document.restored' && m.by === 'Bob')), 'the notice'),
  )
  const safety = await ask(hAlice, 'versions.get', { versionId: String(at(restored.data, 'safety', 'id')) })
  check(
    'what the restore replaced was kept as a safety version',
    at(restored.data, 'safety', 'kind') === 'before-restore' && JSON.stringify(at(safety.data, 'content')) === canonical(SECOND),
  )
  check(
    'only people who can edit are told the history changed',
    replies(hAlice).some((m) => m.type === 'versions.changed') && replies(hVisitor).every((m) => m.type !== 'versions.changed'),
  )

  const bobElsewhere = track(open(presenceDoc, ticketFrom(bob, presenceDoc))) // a different document Bob may also edit
  check('Bob opens another document', await waitFor(() => bobElsewhere.synced(), 'the other document'))
  check('a version id from the first document opens nothing in it', (await ask(bobElsewhere, 'versions.get', { versionId: savedId })).code === 'not-found')
  check('and restores nothing in it', (await ask(bobElsewhere, 'versions.restore', { versionId: savedId })).code === 'not-found')

  check('the owner deletes a version', (await ask(hAlice, 'versions.delete', { versionId: savedId })).type === 'versions.ok')
  check('and it is gone from the history', !versionsOf(await ask(hBob, 'versions.list')).some((v) => v.id === savedId))

  await pause(800) // let the request allowance refill before the junk below
  for (const junk of ['not json', '{"type":"versions.get","id":"x","versionId":"nope"}', '{"type":"versions.explode"}']) {
    hBob.provider.sendStateless(junk)
  }
  await pause(800)
  check('junk on the history channel does not hurt the server', (await ask(hBob, 'versions.list')).type === 'versions.ok' && (await handshake(ORIGIN)) === 101)
} catch (error) {
  failures += 1
  console.error('\nUnexpected failure:', error)
} finally {
  for (const client of clients) client.destroy()
}

console.log(failures === 0 ? '\nAll end-to-end checks passed.' : `\n${failures} check(s) FAILED.`)
process.exit(failures === 0 ? 0 : 1)
