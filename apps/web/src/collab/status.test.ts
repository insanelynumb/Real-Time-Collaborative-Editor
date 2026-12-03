import { describe, expect, it } from 'vitest'

import { describeConnection } from './StatusBar.tsx'

describe('describeConnection', () => {
  it('says "Connecting…" before the first sync', () => {
    expect(describeConnection({ status: 'connecting', synced: false, hasUnsyncedChanges: false })).toEqual({
      tone: 'busy',
      text: 'Connecting…',
    })
  })

  it('says the server cannot be reached if the very first connection fails', () => {
    const result = describeConnection({ status: 'disconnected', synced: false, hasUnsyncedChanges: false })

    expect(result.tone).toBe('warn')
    expect(result.text).toMatch(/cannot reach the server/i)
  })

  it('reports all changes synced when connected with nothing pending', () => {
    expect(describeConnection({ status: 'connected', synced: true, hasUnsyncedChanges: false })).toEqual({
      tone: 'ok',
      text: 'All changes synced',
    })
  })

  it('reports syncing while changes are unacknowledged', () => {
    expect(describeConnection({ status: 'connected', synced: true, hasUnsyncedChanges: true })).toEqual({
      tone: 'busy',
      text: 'Syncing…',
    })
  })

  it('is honest that offline edits live only in this tab when nothing is being saved on this device', () => {
    const result = describeConnection({ status: 'disconnected', synced: true, hasUnsyncedChanges: true })

    expect(result.tone).toBe('warn')
    expect(result.text).toMatch(/held in this tab/i)
    expect(result.text).toMatch(/keep this tab open/i)
  })

  it('does not claim edits are safe on this device when saving there is unavailable or has stopped', () => {
    for (const localCopy of ['unavailable', 'erased', 'opening', 'off'] as const) {
      const { text } = describeConnection({ status: 'disconnected', synced: true, hasUnsyncedChanges: true, localCopy })
      expect(text, localCopy).toMatch(/held in this tab/i)
    }
  })

  it('says offline edits are saved on this device only when a copy really is being saved', () => {
    const result = describeConnection({ status: 'disconnected', synced: true, hasUnsyncedChanges: true, localCopy: 'active' })

    expect(result.tone).toBe('warn')
    expect(result.text).toMatch(/saved on this device/i)
    expect(result.text).not.toMatch(/keep this tab open/i)
  })

  it('shows the offline state for a document opened from the saved copy before any connection was made', () => {
    const result = describeConnection({ status: 'disconnected', synced: false, ready: true, hasUnsyncedChanges: false, localCopy: 'active' })

    expect(result.text).toMatch(/saved on this device/i)
  })

  it('says "Connecting…", not "Offline", while a document opened from the device makes its first connection', () => {
    expect(
      describeConnection({ status: 'connecting', synced: false, ready: true, hasUnsyncedChanges: false, localCopy: 'active' }),
    ).toEqual({ tone: 'busy', text: 'Connecting…' })
  })

  it('treats a reconnecting state after the first sync as offline, not as "connecting"', () => {
    expect(describeConnection({ status: 'connecting', synced: true, hasUnsyncedChanges: false }).tone).toBe('warn')
  })
})
