import type { Role } from '../api/schemas.ts'

const LABELS: Record<Role, string> = {
  owner: 'Owner',
  editor: 'Can edit',
  commenter: 'Can comment',
  viewer: 'Can view',
}

export function roleLabel(role: Role): string {
  return LABELS[role]
}

export function RoleBadge({ role }: { role: Role }) {
  return <span className={`badge badge-${role}`}>{roleLabel(role)}</span>
}
