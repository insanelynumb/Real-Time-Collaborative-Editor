import { api } from './client.ts'
import {
  documentListSchema,
  documentSchema,
  memberListSchema,
  memberSchema,
  meSchema,
  ticketSchema,
  userSchema,
  type LinkAccess,
  type MemberRole,
  type User,
} from './schemas.ts'

/** One function per API call. No React in here: hooks.ts wraps these for components. */

const id = encodeURIComponent

export const fetchMe = async (): Promise<User | null> => (await api.get('/auth/me', meSchema)).user

export const login = (body: { email: string; password: string }) => api.post('/auth/login', body, userSchema)

export const register = (body: { email: string; password: string; display_name: string }) =>
  api.post('/auth/register', body, userSchema)

export const logout = () => api.post('/auth/logout')

export const listDocuments = () => api.get('/documents', documentListSchema)

export const createDocument = (title?: string) =>
  api.post('/documents', title === undefined ? {} : { title }, documentSchema)

export const getDocument = (documentId: string) => api.get(`/documents/${id(documentId)}`, documentSchema)

export const updateDocument = (documentId: string, patch: { title?: string; link_access?: LinkAccess }) =>
  api.patch(`/documents/${id(documentId)}`, patch, documentSchema)

export const deleteDocument = (documentId: string) => api.delete(`/documents/${id(documentId)}`)

export const listMembers = (documentId: string) => api.get(`/documents/${id(documentId)}/members`, memberListSchema)

export const addMember = (documentId: string, body: { email: string; role: MemberRole }) =>
  api.post(`/documents/${id(documentId)}/members`, body, memberSchema)

export const changeMember = (documentId: string, userId: string, role: MemberRole) =>
  api.patch(`/documents/${id(documentId)}/members/${id(userId)}`, { role }, memberSchema)

export const removeMember = (documentId: string, userId: string) =>
  api.delete(`/documents/${id(documentId)}/members/${id(userId)}`)

/**
 * Exchange "who I am" (the session, or just the link) for a 60-second ticket to ONE document.
 * The sync service trusts the ticket's signature and nothing the browser says, so this call is
 * where the role is decided. It is made again on every (re)connect.
 */
export const requestTicket = (documentId: string) =>
  api.post(`/documents/${id(documentId)}/ticket`, {}, ticketSchema)
