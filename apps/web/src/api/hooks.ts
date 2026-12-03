import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import {
  cacheDocument,
  cacheMe,
  clearCachedMe,
  listCachedDocuments,
  purgeOtherUsers,
  readCachedDocument,
  readCachedMe,
  wipeAllLocalData,
} from '../offline/localStore.ts'
import { isUnreachable } from './client.ts'
import * as endpoints from './endpoints.ts'
import type { DocumentSummary, LinkAccess, MemberRole, User } from './schemas.ts'

export const queryKeys = {
  me: ['me'] as const,
  documents: ['documents'] as const,
  document: (documentId: string) => ['document', documentId] as const,
  members: (documentId: string) => ['members', documentId] as const,
}

// --- Who am I ----------------------------------------------------------------------------------

/**
 * Who is signed in. While the server is unreachable, the person who was signed in last time (so the
 * app can still open their documents saved on this device). A definite "nobody" from the server
 * is never second-guessed.
 */
async function fetchMeOrRemembered(): Promise<User | null> {
  try {
    const user = await endpoints.fetchMe()
    if (user === null) clearCachedMe()
    else cacheMe(user)
    return user
  } catch (error) {
    if (isUnreachable(error)) {
      const remembered = readCachedMe()
      if (remembered !== null) return remembered
    }
    throw error
  }
}

/** `data` is the signed-in user, or `null` when nobody is signed in. */
export function useMe() {
  return useQuery({ queryKey: queryKeys.me, queryFn: fetchMeOrRemembered, staleTime: 5 * 60_000 })
}

/**
 * Signing in or out changes whose data the cache may hold. Throwing everything away (not just
 * the user) means one person's documents can never flash up for the next person on a shared
 * computer. The same goes for what is saved on this device: signing in as someone else erases the
 * previous person's copies (signing out erases all of them: see useLogout).
 */
function useSwitchUser() {
  const queryClient = useQueryClient()
  return (user: User | null) => {
    // Remove everything EXCEPT the identity query (its observers stay valid), then set it.
    queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== queryKeys.me[0] })
    queryClient.setQueryData(queryKeys.me, user)
    if (user !== null) {
      cacheMe(user)
      void purgeOtherUsers(user.id)
    }
  }
}

export function useLogin() {
  const switchUser = useSwitchUser()
  return useMutation({ mutationFn: endpoints.login, onSuccess: switchUser })
}

export function useRegister() {
  const switchUser = useSwitchUser()
  return useMutation({ mutationFn: endpoints.register, onSuccess: switchUser })
}

/** How long sign out will wait for the device's saved copies to be deleted before carrying on. */
const WIPE_PATIENCE_MS = 1_500

export function useLogout() {
  const switchUser = useSwitchUser()
  return useMutation({
    mutationFn: async () => {
      // The device is cleaned FIRST, whether or not the server can be reached: someone leaving a shared
      // computer must not be left with their documents on it because the network happened to be down.
      // The cleanup is bounded: if a stuck database delete outlasts the patience, the durable "wipe
      // pending" note makes the app finish it the next time it starts.
      await Promise.race([wipeAllLocalData(), new Promise((resolve) => setTimeout(resolve, WIPE_PATIENCE_MS))])
      await endpoints.logout()
    },
    onSuccess: () => switchUser(null),
  })
}

// --- Documents ----------------------------------------------------------------------------------

/** What the dashboard shows, and whether it came from this device because the server could not be reached. */
export interface DocumentList {
  documents: DocumentSummary[]
  fromCache: boolean
}

async function listOrRemembered(): Promise<DocumentList> {
  try {
    return { documents: await endpoints.listDocuments(), fromCache: false }
  } catch (error) {
    const person = readCachedMe()
    if (isUnreachable(error) && person !== null) {
      return { documents: listCachedDocuments(person.id), fromCache: true }
    }
    throw error
  }
}

export function useDocuments() {
  return useQuery({ queryKey: queryKeys.documents, queryFn: listOrRemembered })
}

/** A document, plus `fromCache` when the server could not be reached and this is the copy saved on this device. */
export type OpenedDocument = DocumentSummary & { fromCache?: true }

async function getOrRemembered(documentId: string): Promise<OpenedDocument> {
  try {
    return await endpoints.getDocument(documentId)
  } catch (error) {
    const person = readCachedMe()
    // Only "could not reach the server" falls back. A definite 401/403/404 is the server's answer, and is passed on.
    const remembered = isUnreachable(error) && person !== null ? readCachedDocument(person.id, documentId) : null
    if (remembered !== null) return { ...remembered, fromCache: true }
    throw error
  }
}

export function useDocument(documentId: string) {
  return useQuery({ queryKey: queryKeys.document(documentId), queryFn: () => getOrRemembered(documentId) })
}

/** Remember a document's title and role (only ever the server's own, fresh answer) so it can open without the API. */
export function rememberDocument(userId: string, document: OpenedDocument): void {
  if (document.fromCache !== true) cacheDocument(userId, document)
}

export function useCreateDocument() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (title?: string) => endpoints.createDocument(title),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.documents }),
  })
}

export function useUpdateDocument(documentId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (patch: { title?: string; link_access?: LinkAccess }) => endpoints.updateDocument(documentId, patch),
    onSuccess: (document) => {
      queryClient.setQueryData(queryKeys.document(documentId), document)
      return queryClient.invalidateQueries({ queryKey: queryKeys.documents })
    },
  })
}

export function useDeleteDocument() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: endpoints.deleteDocument,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.documents }),
  })
}

// --- Sharing ------------------------------------------------------------------------------------

export function useMembers(documentId: string) {
  return useQuery({ queryKey: queryKeys.members(documentId), queryFn: () => endpoints.listMembers(documentId) })
}

function useMembersChanged(documentId: string) {
  const queryClient = useQueryClient()
  return () => Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.members(documentId) }),
    queryClient.invalidateQueries({ queryKey: queryKeys.documents }),
  ])
}

export function useAddMember(documentId: string) {
  const changed = useMembersChanged(documentId)
  return useMutation({
    mutationFn: (body: { email: string; role: MemberRole }) => endpoints.addMember(documentId, body),
    onSuccess: changed,
  })
}

export function useChangeMember(documentId: string) {
  const changed = useMembersChanged(documentId)
  return useMutation({
    mutationFn: ({ userId, role }: { userId: string; role: MemberRole }) =>
      endpoints.changeMember(documentId, userId, role),
    onSuccess: changed,
  })
}

export function useRemoveMember(documentId: string) {
  const changed = useMembersChanged(documentId)
  return useMutation({
    mutationFn: (userId: string) => endpoints.removeMember(documentId, userId),
    onSuccess: changed,
  })
}
