import { Window, type Element, type HTMLElement } from 'happy-dom'

/**
 * Rewrite the HTML that Quill 2 produces into the HTML shape Tiptap's schema understands.
 * Verified against real Quill 2.0.2 output (the version the legacy page loaded).
 *
 *  - Quill puts ALL lists in an <ol> and marks each item with data-list="bullet|ordered",
 *    so bullet and numbered items can be mixed inside one <ol>. Tiptap needs real <ul>/<ol>.
 *  - Quill adds an empty <span class="ql-ui"> to each list item as a UI marker.
 *  - Alignment is a class (ql-align-center), Tiptap reads an inline text-align style.
 *  - An empty line is <p><br></p>. A <br> would import as a hard break inside the paragraph.
 *
 * Features Quill had but the legacy toolbar never offered (indent, fonts, sizes) are not handled.
 */
export function normalizeQuillHtml(html: string): string {
  const window = new Window()
  try {
    const { document } = window
    document.body.innerHTML = html

    for (const marker of document.querySelectorAll('span.ql-ui')) marker.remove()

    for (const list of document.querySelectorAll('ol')) {
      const items = [...list.children].filter((child) => child.tagName === 'LI')
      if (!items.some((item) => item.hasAttribute('data-list'))) continue // a normal list; leave it

      const replacement = document.createDocumentFragment()
      let current: Element | null = null
      let currentKind = ''
      for (const item of items) {
        const kind = item.getAttribute('data-list') === 'ordered' ? 'ol' : 'ul'
        item.removeAttribute('data-list')
        if (!current || kind !== currentKind) {
          current = document.createElement(kind)
          currentKind = kind
          replacement.appendChild(current)
        }
        current.appendChild(item)
      }
      list.replaceWith(replacement)
    }

    for (const element of document.querySelectorAll('[class*="ql-align-"]')) {
      const match = /\bql-align-(center|right|justify)\b/.exec(element.getAttribute('class') ?? '')
      if (match) (element as HTMLElement).style.textAlign = match[1] as string
      element.removeAttribute('class')
    }

    for (const block of document.querySelectorAll('p, h1, h2, h3, h4, h5, h6')) {
      if (block.children.length === 1 && block.firstElementChild?.tagName === 'BR' && !block.textContent) {
        block.innerHTML = ''
      }
    }

    return document.body.innerHTML
  } finally {
    void window.happyDOM.close()
  }
}
