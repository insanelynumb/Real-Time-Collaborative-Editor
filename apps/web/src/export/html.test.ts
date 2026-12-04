import { describe, expect, it } from 'vitest'

import { bold, colour, doc, everything, expectInert, h, hostileDocument, italic, link, NASTY, p, text, viaEditor } from './fixtures.ts'
import { escapeHtml, toHtmlDocument, toHtmlFragment } from './html.ts'
import { ExportError, MAX_DEPTH } from './safe.ts'

describe('toHtmlFragment: a real document, as the real editor produces it', () => {
  it('renders every kind of content', () => {
    expect(toHtmlFragment(viaEditor(everything()))).toBe(
      [
        '<h1 style="text-align:center">Quarterly plan</h1>',
        '<p>Plain, <strong>bold</strong>, <em>italic</em>, <u>underlined</u>, <s>struck</s>, <code>code</code>, a <a href="https://example.com/plan?a=1&amp;b=2" title="The plan" rel="noopener noreferrer nofollow">link</a>, <span style="color:#ff0000;background-color:#ffff00">red on yellow</span> and <a href="https://example.com/" rel="noopener noreferrer nofollow"><s><u><em><strong>all at once</strong></em></u></s></a>.</p>',
        '<p style="text-align:right">Right aligned</p>',
        '<p style="text-align:justify">Justified</p>',
        '<blockquote>',
        '<p>A quote.</p>',
        '<p>Its second paragraph.</p>',
        '</blockquote>',
        '<ul>',
        '<li><p>first</p>',
        '<ul>',
        '<li><p>nested one</p></li>',
        '<li><p>nested two</p></li>',
        '</ul></li>',
        '<li><p>second</p></li>',
        '</ul>',
        '<ol start="3">',
        '<li><p>third</p></li>',
        '<li><p>fourth</p></li>',
        '</ol>',
        '<pre><code class="language-ts">const a = `tick`',
        'console.log(a)</code></pre>',
        '<hr>',
        '<p>line one<br>line two</p>',
      ].join('\n'),
    )
  })

  it('shows an empty paragraph as a blank line, as the editor does', () => {
    expect(toHtmlFragment(viaEditor(doc(p(text('a')), { type: 'paragraph' }, p(text('b')))))).toBe('<p>a</p>\n<p><br></p>\n<p>b</p>')
  })

  it('leaves out the default list start and left alignment, which say nothing', () => {
    const html = toHtmlFragment(
      viaEditor(doc({ type: 'orderedList', attrs: { start: 1 }, content: [{ type: 'listItem', content: [p(text('x'))] }] }, p(text('y')))),
    )
    expect(html).not.toContain('start=')
    expect(html).not.toContain('style=')
  })

  it('writes an ordered list’s numbering style when it is not the default', () => {
    const html = toHtmlFragment({
      type: 'doc',
      content: [{ type: 'orderedList', attrs: { start: 4, type: 'a' }, content: [{ type: 'listItem', content: [p(text('x'))] }] }],
    })
    expect(html).toContain('<ol start="4" type="a">')
  })

  it('is empty for an empty document', () => {
    expect(toHtmlFragment({ type: 'doc', content: [] })).toBe('')
    expect(toHtmlFragment({ type: 'doc' })).toBe('')
  })
})

describe('toHtmlFragment: text is text', () => {
  it('escapes markup, quotes and ampersands in the text', () => {
    const html = toHtmlFragment(doc(p(text('<script>alert("x") & \'y\'</script>'))))
    expect(html).toBe('<p>&lt;script&gt;alert(&quot;x&quot;) &amp; &#39;y&#39;&lt;/script&gt;</p>')
  })

  it('escapes a link’s address and title inside their attributes', () => {
    const html = toHtmlFragment(doc(p(text('x', link('https://example.com/?a="b"&c=<d>', 'say "hi" & <bye>')))))
    expect(html).toContain('href="https://example.com/?a=%22b%22&amp;c=%3Cd%3E"')
    expect(html).toContain('title="say &quot;hi&quot; &amp; &lt;bye&gt;"')
  })

  it('escapeHtml covers exactly the five characters that matter', () => {
    expect(escapeHtml(`&<>"'`)).toBe('&amp;&lt;&gt;&quot;&#39;')
    expect(escapeHtml('plain text 😀 é')).toBe('plain text 😀 é')
  })
})

describe('toHtmlFragment: nothing unsafe gets through', () => {
  it('keeps the words of a link whose address is not allowed, and drops the link', () => {
    for (const href of ['javascript:alert(1)', 'data:text/html,x', '/relative', 'https://user:pw@example.com/']) {
      const html = toHtmlFragment(doc(p(text('click me', link(href, 'a title')))))
      expect(html).toBe('<p>click me</p>')
    }
  })

  it('drops a colour that is not a plain colour, and keeps the words', () => {
    const html = toHtmlFragment(doc(p(text('x', colour('red;background:url(//evil.example)', '#00ff00')))))
    expect(html).toBe('<p><span style="background-color:#00ff00">x</span></p>')
  })

  it('treats a heading with an impossible level as a paragraph, never as an arbitrary tag', () => {
    const html = toHtmlFragment({
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: '1><script>' }, content: [{ type: 'text', text: 'x' }] },
        { type: 'heading', attrs: { level: 9 }, content: [{ type: 'text', text: 'y' }] },
      ],
    })
    expect(html).toBe('<p>x</p>\n<p>y</p>')
  })

  it('never uses a type name from the document as a tag: an unknown node keeps its text and nothing else', () => {
    const html = toHtmlFragment({
      type: 'doc',
      content: [{ type: 'script src=x onerror=alert(1)', attrs: { onclick: 'x' }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'kept' }] }] }],
    })
    expect(html).toBe('<p>kept</p>')
  })

  it.each(NASTY)('is inert for hostile content %j in every position', (nasty) => {
    expectInert(toHtmlDocument(hostileDocument(nasty), nasty))
  })

  it('survives structurally broken input without throwing', () => {
    const broken: unknown[] = [
      { type: 'doc', content: [null, 5, 'x', [], { type: 'paragraph', content: 'not an array' }] },
      { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text' }, { type: 'text', text: 5 }, { type: 'text', text: 'ok', marks: [null, 7] }] }] },
      { type: 'doc', content: [{ type: 'paragraph', attrs: 'nope' }, { type: 'paragraph', attrs: null }, { type: 'bulletList', content: [{ type: 'listItem' }] }] },
    ]
    for (const input of broken) expect(() => toHtmlFragment(input)).not.toThrow()
  })

  it('refuses something that is not a document', () => {
    for (const input of [null, undefined, 'text', 5, [], {}, { type: 'paragraph' }]) {
      expect(() => toHtmlFragment(input)).toThrow(ExportError)
    }
  })

  it('refuses a document nested deeper than anyone writes, instead of overflowing the stack', () => {
    let nested: unknown = { type: 'paragraph', content: [{ type: 'text', text: 'deep' }] }
    for (let level = 0; level < MAX_DEPTH + 50; level += 1) nested = { type: 'blockquote', content: [nested] }
    expect(() => toHtmlFragment({ type: 'doc', content: [nested] })).toThrow(/nested too deeply/)

    let acceptable: unknown = { type: 'paragraph', content: [{ type: 'text', text: 'ok' }] }
    for (let level = 0; level < 30; level += 1) acceptable = { type: 'blockquote', content: [acceptable] }
    expect(toHtmlFragment({ type: 'doc', content: [acceptable] })).toContain('ok')
  })

  it('refuses 100,000 levels without a stack overflow', () => {
    let nested: unknown = { type: 'paragraph' }
    for (let level = 0; level < 100_000; level += 1) nested = { type: 'blockquote', content: [nested] }
    expect(() => toHtmlFragment({ type: 'doc', content: [nested] })).toThrow(ExportError)
  })
})

describe('toHtmlDocument: the standalone file', () => {
  const page = toHtmlDocument(doc(h(1, 'Hello'), p(text('World', bold, italic))), 'My <plan> & "notes"')

  it('is a complete page with the title escaped', () => {
    expect(page.startsWith('<!doctype html>\n<html lang="en">')).toBe(true)
    expect(page).toContain('<meta charset="utf-8">')
    expect(page).toContain('<title>My &lt;plan&gt; &amp; &quot;notes&quot;</title>')
    expect(page.endsWith('</html>\n')).toBe(true)
  })

  it('forbids scripts, network access and frames with its own Content-Security-Policy', () => {
    expect(page).toContain(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`)
  })

  it('contains no script and loads nothing', () => {
    expect(page).not.toMatch(/<script/i)
    expect(page).not.toMatch(/(?:src|srcset)=/i)
    expect(page).not.toMatch(/@import|url\(/i)
    expectInert(page)
  })

  it('cannot be broken out of through the title', () => {
    const attack = toHtmlDocument(doc(p(text('x'))), '</title><script>alert(1)</script>')
    expect(attack).not.toContain('<script')
    expect(new DOMParser().parseFromString(attack, 'text/html').querySelectorAll('script')).toHaveLength(0)
  })

  it('gives an untitled document a title', () => {
    expect(toHtmlDocument(doc(p(text('x'))), '   ')).toContain('<title>Document</title>')
  })

  it('parses back to exactly the structure that was written', () => {
    const parsed = new DOMParser().parseFromString(page, 'text/html')
    expect(parsed.body.querySelector('main > h1')?.textContent).toBe('Hello')
    expect(parsed.body.querySelector('main > p > em > strong')?.textContent).toBe('World')
  })
})
