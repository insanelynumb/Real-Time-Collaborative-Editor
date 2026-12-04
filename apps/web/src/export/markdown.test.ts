import type { JSONContent } from '@tiptap/core'
import MarkdownIt from 'markdown-it'
import { describe, expect, it } from 'vitest'

import {
  bold,
  code,
  colour,
  doc,
  everything,
  expectInert,
  h,
  hostileDocument,
  italic,
  link,
  NASTY,
  ol,
  p,
  strike,
  text,
  ul,
  underline,
  viaEditor,
} from './fixtures.ts'
import { toHtmlFragment } from './html.ts'
import { toMarkdown } from './markdown.ts'

// CommonMark with the extras GitHub has (tables, strikethrough) and inline HTML allowed: the reader we
// must be safe against. Not linkified, so a bare address stays text.
const reader = new MarkdownIt({ html: true })

const render = (json: JSONContent): string => reader.render(toMarkdown(json))
const flat = (value: string): string => value.replace(/[\s\u00a0]+/g, ' ').trim()

describe('toMarkdown: a real document, as the real editor produces it', () => {
  it('writes every kind of content', () => {
    expect(toMarkdown(viaEditor(everything()))).toBe(
      [
        '<div align="center">',
        '',
        '# Quarterly plan',
        '',
        '</div>',
        '',
        'Plain, **bold**, *italic*, <u>underlined</u>, ~~struck~~, `code`, a [link](https://example.com/plan?a=1&b=2 "The plan"), <span style="color:#ff0000;background-color:#ffff00">red on yellow</span> and [~~<u>***all at once***</u>~~](https://example.com/).',
        '',
        '<div align="right">',
        '',
        'Right aligned',
        '',
        '</div>',
        '',
        '<div align="justify">',
        '',
        'Justified',
        '',
        '</div>',
        '',
        '> A quote.',
        '>',
        '> Its second paragraph.',
        '',
        '- first',
        '  - nested one',
        '  - nested two',
        '- second',
        '',
        '3. third',
        '4. fourth',
        '',
        '```ts',
        'const a = `tick`',
        'console.log(a)',
        '```',
        '',
        '---',
        '',
        'line one\\',
        'line two',
        '',
      ].join('\n'),
    )
  })

  it('is empty for an empty document', () => {
    expect(toMarkdown({ type: 'doc', content: [] })).toBe('')
    expect(toMarkdown(viaEditor(doc(p())))).toBe('')
  })
})

describe('toMarkdown: formatting details', () => {
  it('moves spaces outside the markers, because "** bold **" is not bold', () => {
    expect(toMarkdown(doc(p(text('a'), text(' bold ', bold), text('b'))))).toBe('a **bold** b\n')
    expect(toMarkdown(doc(p(text('  ', bold))))).toBe('')
  })

  it('uses a longer fence when the code contains backticks', () => {
    const block = (value: string) => ({ type: 'codeBlock', content: [text(value)] })
    expect(toMarkdown(doc(block('a ``` b')))).toBe('````\na ``` b\n````\n')
    expect(toMarkdown(doc(block('plain')))).toBe('```\nplain\n```\n')
    expect(toMarkdown(doc(p(text('a`b``c', code))))).toBe('```a`b``c```\n')
  })

  it('keeps two lists in a row as two lists', () => {
    const md = toMarkdown(doc(ul([p(text('a'))]), ul([p(text('b'))])))
    expect(md).toBe('- a\n\n<!-- -->\n\n- b\n')
    expect((reader.render(md).match(/<ul>/g) ?? []).length).toBe(2)
  })

  it('writes a loose list (an item with two paragraphs) with blank lines, and still as one list', () => {
    const md = toMarkdown(doc(ul([p(text('one')), p(text('still one'))], [p(text('two'))])))
    expect(md).toBe('- one\n\n  still one\n\n- two\n')
    expect((reader.render(md).match(/<li>/g) ?? []).length).toBe(2)
  })

  it('numbers from the list’s start, and nests an ordered list in a bullet', () => {
    expect(toMarkdown(doc(ol(7, [p(text('a')), ul([p(text('b'))])], [p(text('c'))])))).toBe('7. a\n   - b\n8. c\n')
  })

  it('writes a link whose address has parentheses in the form that survives them', () => {
    const md = toMarkdown(doc(p(text('wiki', link('https://en.wikipedia.org/wiki/Function_(mathematics)')))))
    expect(md).toBe('[wiki](<https://en.wikipedia.org/wiki/Function_(mathematics)>)\n')
    expect(reader.render(md)).toContain('href="https://en.wikipedia.org/wiki/Function_(mathematics)"')
  })

  it('escapes quotes and backslashes in a link title', () => {
    expect(toMarkdown(doc(p(text('x', link('https://example.com/', 'say "hi" \\ bye')))))).toBe(
      '[x](https://example.com/ "say \\"hi\\" \\\\ bye")\n',
    )
  })

  it('does not end a paragraph, or a heading, with a hard break or a stray marker', () => {
    expect(toMarkdown(doc(p(text('a'), { type: 'hardBreak' })))).toBe('a\n')
    expect(toMarkdown(doc({ type: 'heading', attrs: { level: 2 }, content: [text('Learn C #')] }))).toBe('## Learn C \\#\n')
    expect(
      toMarkdown(doc({ type: 'heading', attrs: { level: 2 }, content: [text('one'), { type: 'hardBreak' }, text('two')] })),
    ).toBe('## one two\n')
  })

  it('shows a heading’s alignment, and a paragraph’s', () => {
    expect(toMarkdown(doc(h(2, 'Centred', 'center')))).toBe('<div align="center">\n\n## Centred\n\n</div>\n')
  })
})

describe('toMarkdown: text stays text', () => {
  // Each of these, typed as ordinary words, must come back as exactly those words in ONE paragraph, not
  // become a heading, list, quote, rule, table, code, emphasis, link, HTML or an entity.
  const awkward = [
    '# not a heading',
    '## nor this',
    '#hashtag',
    '1. not a list',
    '12) nor this',
    '- not a bullet',
    '* nor this',
    '+ nor this',
    '> not a quote',
    '```not a fence',
    '~~~ nor this',
    '---',
    '***',
    '___',
    '===',
    '    four spaces, not code',
    '\ttab first',
    '<div>not html</div>',
    '<!-- not a comment -->',
    '<http://not.an.autolink>',
    '&amp; &copy; &#169; stay as typed',
    '\\*not italic\\*',
    '*not italic*',
    '_not italic_',
    '**not bold**',
    '~~not struck~~',
    '`not code`',
    '[not](a link)',
    '[ref]: http://not.a.definition',
    '![not an image](x.png)',
    '| a | b |',
    ':--- | ---:',
    'C#',
    'a_b_c and a*b*c',
    'trailing spaces   ',
    'a backslash \\',
    '- [ ] not a task',
    '1.',
    '+',
    '#',
  ]

  it.each(awkward)('%j comes back as the same words, in one paragraph', (words) => {
    const html = render(doc(p(text(words))))
    const parsed = new DOMParser().parseFromString(html, 'text/html')
    const elements = Array.from(parsed.body.children)

    expect(elements.map((el) => el.tagName)).toEqual(['P'])
    expect(flat(elements[0]?.textContent ?? '')).toBe(flat(words))
    expect(elements[0]?.children.length).toBe(0) // no emphasis, link, code or HTML inside either
  })

  it('does the same for such words after a line break inside the paragraph', () => {
    for (const words of awkward) {
      const html = render(doc(p(text('first line'), { type: 'hardBreak' }, text(words))))
      const parsed = new DOMParser().parseFromString(html, 'text/html')
      expect(Array.from(parsed.body.children).map((el) => el.tagName), words).toEqual(['P'])
      expect(parsed.body.querySelectorAll('table,h1,h2,ul,ol,blockquote,pre,hr')).toHaveLength(0)
    }
  })

  it('does the same inside a list item and a quote', () => {
    for (const words of ['# not a heading', '1. not a list', '> not a quote']) {
      const html = render(doc(ul([p(text(words))]), { type: 'blockquote', content: [p(text(words))] }))
      const parsed = new DOMParser().parseFromString(html, 'text/html')
      expect(parsed.body.querySelectorAll('h1,ol,blockquote blockquote,ul ul,ul h1')).toHaveLength(0)
      expect(flat(parsed.body.querySelector('li')?.textContent ?? '')).toBe(flat(words))
    }
  })
})

describe('toMarkdown agrees with toHtmlFragment about structure', () => {
  /** Reduce HTML to the structure that matters, so two correct renderings of one document are equal. */
  function outline(html: string): string {
    const body = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html').body
    const BLOCKS = new Set(['P', 'UL', 'OL', 'BLOCKQUOTE', 'PRE', 'DIV', 'HR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6'])
    const parts: string[] = []

    const children = (node: Element): ChildNode[] => {
      const all = Array.from(node.childNodes)
      const next = (index: number, step: number): ChildNode | undefined => all[index + step]
      return all.filter((child, index) => {
        if (child.nodeType !== Node.TEXT_NODE || (child.textContent ?? '').trim() !== '') return true
        if (['BODY', 'UL', 'OL', 'BLOCKQUOTE', 'DIV'].includes(node.tagName)) return false
        const isBlock = (n: ChildNode | undefined) => n instanceof Element && BLOCKS.has(n.tagName)
        return !(isBlock(next(index, -1)) || isBlock(next(index, 1)))
      })
    }

    const walk = (node: ChildNode, inItemWithOneParagraph = false): void => {
      if (node.nodeType === Node.TEXT_NODE) {
        // Whitespace at the edge of a block, or next to a line break, is not content.
        const isEdge = (other: Node | null): boolean =>
          other === null || (other instanceof Element && (BLOCKS.has(other.tagName) || other.tagName === 'BR' || other.tagName === 'LI'))
        let value = (node.textContent ?? '').replace(/[\s\u00a0]+/g, ' ')
        if (isEdge(node.previousSibling)) value = value.trimStart()
        if (isEdge(node.nextSibling)) value = value.trimEnd()
        if (value !== '') parts.push(JSON.stringify(value))
        return
      }
      if (!(node instanceof Element)) return
      const tag = node.tagName.toLowerCase()
      if (tag === 'p' && inItemWithOneParagraph) {
        children(node).forEach((child) => walk(child))
        return
      }
      const attributes = ['href', 'start', 'class', 'style']
        .filter((name) => node.hasAttribute(name))
        .map((name) => `${name}=${node.getAttribute(name)}`)
      parts.push(`<${[tag, ...attributes].join(' ')}>`)
      if (tag === 'code' && node.parentElement?.tagName === 'PRE') {
        // Code is exact. A reader adds one final newline that the HTML export does not, and that is all.
        parts.push(JSON.stringify((node.textContent ?? '').replace(/\n$/, '')))
      } else {
        const paragraphs = tag === 'li' ? node.querySelectorAll(':scope > p').length : 0
        children(node).forEach((child) => walk(child, tag === 'li' && paragraphs <= 1))
      }
      parts.push(`</${tag}>`)
    }

    children(body).forEach((child) => walk(child))
    return parts.join('')
  }

  // Alignment is expressed differently in the two formats on purpose, and an empty paragraph has no Markdown.
  const documents: Record<string, JSONContent> = {
    headings: doc(h(1, 'One'), h(2, 'Two'), h(6, 'Six')),
    'formatting in a sentence': doc(
      p(text('Some '), text('bold', bold), text(' and '), text('italic', italic), text(' and '), text('both', bold, italic), text('.')),
    ),
    'strike, underline, code': doc(p(text('s', strike), text(' '), text('u', underline), text(' '), text('c', code))),
    'every mark at once': doc(p(text('x', bold, italic, underline, strike, link('https://example.com/')))),
    colour: doc(p(text('red', colour('#ff0000')), text(' on '), text('yellow', colour(undefined, '#ffff00')))),
    links: doc(p(text('a '), text('link', link('https://example.com/a?b=1&c=2', 'Title')), text(' here'))),
    'a quote': doc({ type: 'blockquote', content: [p(text('one')), p(text('two'))] }),
    'bullets and numbers': doc(ul([p(text('a'))], [p(text('b'))]), ol(5, [p(text('c'))], [p(text('d'))])),
    'nested lists': doc(ul([p(text('a')), ul([p(text('b')), ol(1, [p(text('c'))])])], [p(text('d'))])),
    'a loose list': doc(ul([p(text('a')), p(text('more of a'))], [p(text('b'))])),
    code: doc({ type: 'codeBlock', attrs: { language: 'ts' }, content: [text('let a = 1\n\nlet b = `x`')] }),
    'a rule between paragraphs': doc(p(text('before')), { type: 'horizontalRule' }, p(text('after'))),
    'a line break': doc(p(text('one'), { type: 'hardBreak' }, text('two'))),
    'two lists in a row': doc(ul([p(text('a'))]), ul([p(text('b'))])),
    'special characters in text': doc(p(text('1 < 2 & 3 > 2, "quoted", it’s *starred* and _under_ [brackets](x)'))),
    'a quote containing a list': doc({ type: 'blockquote', content: [p(text('intro')), ul([p(text('a'))])] }),
  }

  it.each(Object.entries(documents))('%s', (_name, json) => {
    const json2 = viaEditor(json)
    expect(outline(render(json2))).toBe(outline(toHtmlFragment(json2)))
  })

  it('the "everything" document, apart from alignment', () => {
    const withoutAlignment = JSON.parse(JSON.stringify(viaEditor(everything()), (key, value: unknown) => (key === 'textAlign' ? null : value))) as JSONContent
    expect(outline(render(withoutAlignment))).toBe(outline(toHtmlFragment(withoutAlignment)))
  })
})

describe('toMarkdown: nothing unsafe gets through', () => {
  it.each(NASTY)('is inert, once rendered, for hostile content %j in every position', (nasty) => {
    expectInert(render(hostileDocument(nasty)))
  })

  it('drops an unsafe link and colour, keeping the words', () => {
    expect(toMarkdown(doc(p(text('click', link('javascript:alert(1)')), text(' me', colour('red;x')))))).toBe('click me\n')
  })

  it('never writes raw HTML other than the tags it means to (code is literal, so it is left out of this check)', () => {
    const md = toMarkdown(hostileDocument('<script>alert(1)</script>'))
      .replace(/^(`{3,})[^\n]*\n[\s\S]*?\n\1$/gm, '') // fenced code
      .replace(/(`+)[^`]+\1/g, '') // inline code
    const raw = md.match(/(?<!\\)<[^>]*>/g) ?? [] // an escaped \< is text, not a tag
    const allowed = /^<\/?(?:u|span style="[^"]*"|div align="(?:center|right|justify)"|!-- --)>$|^<https?:[^>]*>$/
    for (const tag of raw) expect(allowed.test(tag), tag).toBe(true)
  })
})
