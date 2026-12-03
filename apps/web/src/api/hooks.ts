import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import * as endpoints from './endpoints.ts'
import type { LinkAccess, MemberRole, User } from './schemas.ts'

export const queryKeys = {
  me: ['me'] as const,
  documents: ['documents'] as const,
  document: (documentId: string) => ['document', documentId] as const,
  members: (documentId: string) => ['members', documentId] as const,
}

// --- Who am I ----------------------------------------------------------------------------------

/** `data` is the signed-in user, or `null` when nobody is signed in. */
export function useMe() {
  return useQuery({ queryKey: queryKeys.me, queryFn: endpoints.fetchMe, staleTime: 5 * 60_000 })
}

/**
 * Signing in or out changes whose data the cache may hold. Throwing everything away (not just
 * the user) means one person's documents can never flash up for the next person on a shared
 * computer.
 */
function useSwitchUser() {
  const queryClient = useQueryClient()
  return (user: User | null) => {
    // Remove everything EXCEPT the identity query (its observers stay valid), then set it.
    queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== queryKeys.me[0] })
    queryClient.setQueryData(queryKeys.me, user)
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

export function useLogout() {
  const switchUser = useSwitchUser()
  return useMutation({ mutationFn: endpoints.logout, onSuccess: () => switchUser(null) })
}

// --- Documents ----------------------------------------------------------------------------------

export function useDocuments() {
  return useQuery({ queryKey: queryKeys.documents, queryFn: endpoints.listDocuments })
}

export function useDocument(documentId: string) {
  return useQuery({ queryKey: queryKeys.document(documentId), queryFn: () => endpoints.getDocument(documentId) })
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
