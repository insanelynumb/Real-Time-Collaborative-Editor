import { initials, type Person, type PresenceView } from './presence.ts'

const MAX_SHOWN = 5

/**
 * Who else is in the document, as coloured initials in the colours their cursors use. Each chip's
 * visible text is only initials, so the full name is also present (visually hidden) for screen readers.
 */
export function PresenceBar({ me, others }: PresenceView) {
  const shown = others.slice(0, MAX_SHOWN)
  const hidden = others.slice(MAX_SHOWN)

  return (
    <ul className="presence" aria-label="People in this document">
      <li className="presence-chip presence-me" style={me ? { backgroundColor: me.color } : undefined} title="You">
        <span aria-hidden="true">You</span>
        <span className="visually-hidden">You{me ? ` (${me.name})` : ''}</span>
      </li>
      {shown.map((person) => (
        <Chip key={person.id} person={person} />
      ))}
      {hidden.length > 0 && (
        <li className="presence-chip presence-more" title={hidden.map((person) => person.name).join(', ')}>
          <span aria-hidden="true">+{hidden.length}</span>
          <span className="visually-hidden">and {hidden.length} more: {hidden.map((person) => person.name).join(', ')}</span>
        </li>
      )}
    </ul>
  )
}

function Chip({ person }: { person: Person }) {
  return (
    <li className="presence-chip" style={{ backgroundColor: person.color }} title={person.name}>
      <span aria-hidden="true">{initials(person.name)}</span>
      <span className="visually-hidden">{person.name}</span>
    </li>
  )
}
