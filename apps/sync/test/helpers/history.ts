import { randomUUID } from 'node:crypto'

import { COLLAB_FIELD, createEditorExtensions } from '@collab/editor-schema'
import { TiptapTransformer } from '@hocuspocus/transformer'
import { getSchema, type JSONContent } from '@tiptap/core'
import { prosemirrorJSONToYXmlFragment } from 'y-prosemirror'
import * as Y from 'yjs'

import type { DocumentStore } from '../../src/db/document-store.js'
import { connectClient, waitFor, withTimeout, type ConnectOptions, type TestClient } from './client.js'
import type { TestApp } from './app.js'

export type Answer =
  | { type: 'versions.ok'; id: string; op: string; data: Record<string, unknown> }
  | { type: 'versions.error'; id: string | null; code: string; message: string }

export interface HistoryClient {
  client: TestClient
  /** Send a request and wait for the server's answer to it. */
  ask(type: string, params?: Record<string, unknown>): Promise<Answer>
  /** Send any text at all on the version channel, with no id and no waiting. */
  sendRaw(payload: string): void
  /** Everything the server sent this client as a stateless message, in order, parsed where it was JSON. */
  received: unknown[]
  /** The stateless messages of one `type` received so far. */
  notices(type: string): Array<Record<string, unknown>>
}

const schema = getSchema(createEditorExtensions())

/** The document as ProseMirror's canonical JSON (a live editor and the server write it slightly differently). */
export function contentOf(doc: Y.Doc): JSONContent {
  return schema.nodeFromJSON(TiptapTransformer.fromYdoc(doc, COLLAB_FIELD)).toJSON() as JSONContent
}

export function canonical(json: JSONContent): JSONContent {
  return schema.nodeFromJSON(json).toJSON() as JSONContent
}

export const paragraph = (text: string, marks?: JSONContent['marks']): JSONContent => ({
  type: 'paragraph',
  content: [{ type: 'text', text, ...(marks ? { marks } : {}) }],
})

export const docOf = (...content: JSONContent[]): JSONContent => ({ type: 'doc', content })

/** Put a document into the database before anyone connects. */
export async function seedDocument(store: DocumentStore, id: string, json: JSONContent): Promise<void> {
  await store.save(id, Y.encodeStateAsUpdate(TiptapTransformer.toYdoc(json, COLLAB_FIELD, createEditorExtensions())))
}

/** Replace what a connected client's document contains, as an ordinary update that goes to the server. */
export function setContent(client: TestClient, json: JSONContent): void {
  prosemirrorJSONToYXmlFragment(schema, json, client.ydoc.getXmlFragment(COLLAB_FIELD))
}

/** The server's in-memory copy of a document, as ProseMirror JSON. */
export function serverContent(app: TestApp, id: string): JSONContent | undefined {
  const doc = app.app.server.hocuspocus.documents.get(id)
  return doc ? contentOf(doc) : undefined
}

export async function waitForServerContent(app: TestApp, id: string, expected: JSONContent): Promise<void> {
  const want = JSON.stringify(canonical(expected))
  await waitFor(() => JSON.stringify(serverContent(app, id)) === want, { message: 'the server to hold the edit' })
}

export async function openHistory(
  port: number,
  documentId: string,
  options: ConnectOptions = {},
): Promise<HistoryClient> {
  const received: unknown[] = []
  const waiting = new Map<string, (answer: Answer) => void>()

  const client = connectClient(port, documentId, {
    ...options,
    onStateless: (payload) => {
      let message: unknown = payload
      try {
        message = JSON.parse(payload)
      } catch {
        // keep the raw text
      }
      received.push(message)
      const id = (message as { id?: unknown } | null)?.id
      if (typeof id === 'string') waiting.get(id)?.(message as Answer)
    },
  })
  await withTimeout(client.synced, 8_000, 'the client to sync')

  return {
    client,
    received,
    notices: (type) => received.filter((m): m is Record<string, unknown> => (m as { type?: unknown } | null)?.type === type),
    sendRaw: (payload) => client.provider.sendStateless(payload),
    ask(type, params = {}) {
      const id = randomUUID()
      const answer = new Promise<Answer>((resolve) => waiting.set(id, resolve))
      client.provider.sendStateless(JSON.stringify({ type, id, ...params }))
      return withTimeout(answer, 8_000, `an answer to ${type}`).finally(() => waiting.delete(id))
    },
  }
}

/** The answer's data, failing the test with the error if it was one. */
export function ok(answer: Answer): Record<string, unknown> {
  if (answer.type !== 'versions.ok') throw new Error(`expected success, got ${answer.code}: ${answer.message}`)
  return answer.data
}

export function errorCode(answer: Answer): string {
  if (answer.type !== 'versions.error') throw new Error(`expected an error, got success for ${answer.op}`)
  return answer.code
}
