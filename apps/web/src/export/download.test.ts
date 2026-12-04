import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { downloadFile } from './index.ts'

describe('downloadFile', () => {
  const created: Blob[] = []
  const revoked: string[] = []
  let clicked: Array<{ download: string; href: string; hidden: boolean; inDocument: boolean }> = []

  beforeEach(() => {
    vi.useFakeTimers()
    created.length = 0
    revoked.length = 0
    clicked = []
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: (blob: Blob) => {
        created.push(blob)
        return `blob:test/${created.length}`
      },
      revokeObjectURL: (url: string) => {
        revoked.push(url)
      },
    })
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click(this: HTMLAnchorElement) {
      clicked.push({ download: this.download, href: this.href, hidden: this.hidden === true, inDocument: document.body.contains(this) })
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('offers the file to the browser as a download with its name, then cleans up', async () => {
    downloadFile({ filename: 'Plan.md', mime: 'text/markdown', content: '# Plan\n' })

    expect(clicked).toEqual([{ download: 'Plan.md', href: 'blob:test/1', hidden: true, inDocument: true }])
    expect(created[0]?.type).toBe('text/markdown;charset=utf-8')
    expect(await created[0]?.text()).toBe('# Plan\n')
    expect(document.querySelector('a[download]')).toBeNull() // the temporary link is gone

    expect(revoked).toEqual([]) // not yet: some browsers start the download after the click returns
    vi.advanceTimersByTime(10_000)
    expect(revoked).toEqual(['blob:test/1'])
  })

  it('keeps non-ASCII text intact', async () => {
    downloadFile({ filename: 'x.txt', mime: 'text/plain', content: 'é 😀 日本語' })
    expect(await created[0]?.text()).toBe('é 😀 日本語')
  })
})
