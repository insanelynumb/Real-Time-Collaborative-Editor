import type { HocuspocusProvider } from '@hocuspocus/provider'
import { useEffect, useState } from 'react'
import { z } from '../api/zod.ts'

/**
 * PRESENCE on the client: who else is in the document.
 *
 * The server rewrites every presence update (see apps/sync/src/presence.ts), so what arrives here is
 * already trustworthy. It is still validated before use, because it ends up in the DOM and in a
 * `style` value: a client that trusted its server blindly would turn one server bug into an XSS.
 */

const HEX_COLOR = /^#[0-9a-f]{6}$/i

const personSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(80),
  color: z.string().regex(HEX_COLOR),
})
export type Person = z.infer<typeof personSchema>

const remoteStateSchema = z.object({ user: personSchema })

/** The server's "this is how you appear to others" message, sent once per connection. */
const selfMessageSchema = personSchema.extend({ type: z.literal('presence.self') })

/** What the page shows next to the people list when the server has not said yet. */
export const NEUTRAL_COLOR = '#475569'

export function parseSelfMessage(payload: string): Person | null {
  try {
    const parsed = selfMessageSchema.safeParse(JSON.parse(payload))
    return parsed.success ? { id: parsed.data.id, name: parsed.data.name, color: parsed.data.color } : null
  } catch {
    return null
  }
}

/**
 * The distinct other people in the document. One person with two tabs open is one entry (they share
 * a presence id), and the viewer's own other tabs are left out because the viewer is shown as "You".
 */
export function otherPeople(
  states: ReadonlyMap<number, unknown>,
  ownClientId: number,
  ownPresenceId: string | undefined,
): Person[] {
  const people = new Map<string, Person>()
  for (const [clientId, state] of states) {
    if (clientId === ownClientId) continue
    const parsed = remoteStateSchema.safeParse(state)
    if (!parsed.success) continue // a state without a valid user is not a person we can show
    const { user } = parsed.data
    if (user.id === ownPresenceId) continue
    people.set(user.id, user)
  }
  return [...people.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
}

/** "Ada Lovelace" -> "AL", "ada" -> "A", "李 雷" -> "李雷". Counts whole characters, so emoji and CJK are not cut in half. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter((word) => word !== '')
  const letters = words.slice(0, 2).map((word) => Array.from(word)[0] ?? '')
  return letters.join('').toUpperCase() || '?'
}

export interface PresenceView {
  /** How this tab appears to others, once the server has said (null until then). */
  me: Person | null
  others: Person[]
}

/** Subscribe to presence on a provider. Empty (and harmless) while there is no provider. */
export function usePresence(provider: HocuspocusProvider | null): PresenceView {
  const [view, setView] = useState<PresenceView>({ me: null, others: [] })

  useEffect(() => {
    const awareness = provider?.awareness
    if (!provider || !awareness) return

    let me: Person | null = null
    const refresh = () => setView({ me, others: otherPeople(awareness.getStates(), awareness.clientID, me?.id) })
    const onStateless = ({ payload }: { payload: string }) => {
      const self = parseSelfMessage(payload)
      if (self === null) return
      me = self
      refresh()
    }

    awareness.on('change', refresh)
    provider.on('stateless', onStateless)
    refresh()
    return () => {
      awareness.off('change', refresh)
      provider.off('stateless', onStateless)
      setView({ me: null, others: [] })
    }
  }, [provider])

  return view
}
