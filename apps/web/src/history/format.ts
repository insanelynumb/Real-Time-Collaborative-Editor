import type { Version } from './protocol.ts'

const whenFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

/** "3 Dec 2026, 10:20 AM" in the viewer's own language and time zone. */
export function formatWhen(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : whenFormat.format(date)
}

/** What to call a version in a list: a name someone chose, or a plain description of how it was made. */
export function versionTitle(version: Pick<Version, 'kind' | 'label'>): string {
  if (version.kind === 'named' && version.label) return version.label
  return version.kind === 'before-restore' ? 'Before a restore' : 'Automatic version'
}

/** "3 Dec 2026, 10:20 AM · Alice" (the author only when someone chose to save it). */
export function versionMeta(version: Pick<Version, 'capturedAt' | 'author'>): string {
  return version.author ? `${formatWhen(version.capturedAt)} · ${version.author}` : formatWhen(version.capturedAt)
}
