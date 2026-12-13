import * as Y from 'yjs'

/**
 * THE TWO WAYS A YJS STATE IS WRITTEN DOWN (ADR 0016).
 *
 * Yjs can encode the same document as an "update" in two formats. Format 1 is the original, and the
 * one the browser and the WebSocket speak. Format 2 stores the same facts in columns (all the client
 * ids together, all the clocks together, ...) and run-length encodes them, which suits text that was
 * typed one character at a time. Measured on simulated editing sessions it was 23% to 59% smaller
 * before any compression, at the same CPU cost.
 *
 * Nothing outside the database layer ever sees format 2: `DocumentStore.load` hands Hocuspocus a
 * format 1 update, and the version store hands the preview a format 1 update. The format is a storage
 * detail, recorded per row so that old and new rows can live side by side.
 */

export type StateFormat = 1 | 2

export const isStateFormat = (value: number): value is StateFormat => value === 1 || value === 2

/** Bytes, and which format they are in. The two always travel together. */
export interface EncodedState {
  bytes: Uint8Array
  format: StateFormat
}

/** A state as a format 1 update, whatever it is stored as. */
export function asV1(state: EncodedState): Uint8Array {
  return state.format === 1 ? state.bytes : Y.convertUpdateFormatV2ToV1(state.bytes)
}

/** A state as a format 2 update, whatever it is stored as. */
export function asV2(state: EncodedState): Uint8Array {
  return state.format === 2 ? state.bytes : Y.convertUpdateFormatV1ToV2(state.bytes)
}

export function convertState(state: EncodedState, to: StateFormat): EncodedState {
  if (state.format === to) return state
  return { bytes: to === 1 ? asV1(state) : asV2(state), format: to }
}

/** A live document, encoded in the given format. */
export function encodeDocument(document: Y.Doc, format: StateFormat): EncodedState {
  return { bytes: format === 2 ? Y.encodeStateAsUpdateV2(document) : Y.encodeStateAsUpdate(document), format }
}

/**
 * Merge two states into one, in `into` format. Where they overlap the FIRST argument wins, which is
 * how a stored copy's dead content is kept from being brought back to life (see document-store.ts).
 */
export function mergeStates(first: EncodedState, second: EncodedState, into: StateFormat): EncodedState {
  if (into === 2) return { bytes: Y.mergeUpdatesV2([asV2(first), asV2(second)]), format: 2 }
  return { bytes: Y.mergeUpdates([asV1(first), asV1(second)]), format: 1 }
}

function load(state: EncodedState): Y.Doc {
  const document = new Y.Doc()
  if (state.format === 1) Y.applyUpdate(document, state.bytes)
  else Y.applyUpdateV2(document, state.bytes)
  return document
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.byteLength === b.byteLength && Buffer.compare(a, b) === 0

/**
 * Do these two encodings describe EXACTLY the same document?
 *
 * Each is loaded into an empty document and the two are compared two ways: the state vector (how much
 * each client has written) and a canonical re-encoding of everything (every item, every deletion).
 * Converting between formats only re-writes the same facts, so a correct conversion always passes. This
 * exists so that compaction never has to be trusted: it proves the result before it replaces anything,
 * and anything that does not load or does not match is simply not touched.
 */
export function describeSameDocument(a: EncodedState, b: EncodedState): boolean {
  let first: Y.Doc | undefined
  let second: Y.Doc | undefined
  try {
    first = load(a)
    second = load(b)
    return (
      sameBytes(Y.encodeStateVector(first), Y.encodeStateVector(second)) &&
      sameBytes(Y.encodeStateAsUpdate(first), Y.encodeStateAsUpdate(second))
    )
  } catch {
    return false
  } finally {
    first?.destroy()
    second?.destroy()
  }
}
