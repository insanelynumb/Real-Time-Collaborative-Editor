# 0013. Export: our own serializers in the browser, and PDF through the print dialog

- Status: Accepted
- Date: 2026-12-03

## Context

People need to take a document out of the app: to send it, archive it, or paste it somewhere else. Three things make this less simple than it looks:

- **The content is untrusted.** Every character was typed by someone with edit access. A live editor only produces schema-valid documents, but a past version, an import, or a bug can hold anything, and an **exported file leaves the app's protections behind**: opened from disk or an email, a link with a `javascript:` address, or a "colour" such as `red;background:url(//evil.example)`, runs or loads in the context of whatever opens it.
- **The editor schema is closed and known**: 11 node types and 7 mark types (`@collab/editor-schema`). That makes it practical to write exact serializers, and dangerous to do so by hand without a way to notice when the schema grows.
- Facts verified while building:
  - Tiptap's `generateHTML` needs a DOM and runs the editor's render rules, which copy attributes such as a link's `href` and `class` straight through. It gives no place for an allowlist.
  - Markdown has no underline, text colour, highlight or alignment. A Markdown serializer that ignores that either drops formatting or invents syntax.
  - The browser's print dialog can "Save as PDF", and CSS (`@media print`) controls what is printed.

## Decision

### Where it runs

**In the browser, on the document the person is looking at** (the live one, or a past version being previewed). Nothing is sent to a server: no new endpoint to secure, no CPU spent server-side, and no copy of the document anywhere but where the person put it. A past version can be exported **without restoring it**.

### Formats

| Format | How |
|---|---|
| **Web page** (`.html`) | A complete page with its own `Content-Security-Policy` meta tag, `default-src 'none'; style-src 'unsafe-inline'`: no scripts, no network, no frames, even if something unexpected got into the file. System fonts only. Every attribute value is checked first and every piece of text is escaped. Links get `rel="noopener noreferrer nofollow"`. |
| **Markdown** (`.md`) | CommonMark plus `~~strike~~`. What Markdown cannot say is written as the inline HTML Markdown allows (`<u>`, `<span style>`, `<div align>`), so a renderer that supports HTML keeps it and one that does not still shows the text. |
| **Plain text** (`.txt`) | The words, with structure kept (blank lines between blocks, `-` and `1.` markers, indentation, `>` for quotes). Nothing is escaped, since nothing will interpret it. |
| **PDF** | The browser's print dialog (**Save as PDF**). A print stylesheet in `index.css` hides everything except the document. No PDF library. |

### Safety, in one place (`safe.ts`)

Every value that can reach an output passes an allowlist there, and a value that fails is **left out while its text is kept**:

- **Link addresses:** only absolute `http`, `https`, `mailto`, `tel`; at most 2,048 characters; **no credentials** in the address (`https://paypal.com@evil.example` shows one host and goes to another). Everything else (`javascript:`, `data:`, `file:`, `vbscript:`, relative addresses, a `\t` hidden inside the scheme) is dropped.
- **Colours:** `#rgb`, `#rrggbb`, `#rrggbbaa`, or `rgb()/hsl()` containing only digits and separators. Nothing that can close a quote, start a second declaration, or call a function.
- **Everything else** is a closed set: heading levels 1 to 6 (a heading with an impossible level becomes a paragraph, never an arbitrary tag), the three non-default alignments, list start and numbering style, a code language that is a plain word.
- **A type name from the document is never used as a tag.** An unknown node keeps its text and nothing else.
- **Nesting is capped at 100**, with a readable `ExportError`. A document nested 100,000 deep is refused instead of overflowing the stack.

### Markdown: text stays text

Writing Markdown is mostly an escaping problem: a paragraph that *says* "1. not a list" or "# not a heading" must not become one. Text is escaped (`\ ` * _ [ ] < > ~`, entities such as `&copy;`), line starts are checked (`#`, `>`, `+`, `-`, `=`, `|`, `:`, `1.`, leading spaces or a tab), code fences are longer than any backtick run inside, two lists in a row are separated by `<!-- -->` (otherwise they read back as one), and list items use blank lines only when an item has more than one block. Link titles escape quotes and encode `<`, `>` and `&`. Bold, italic and similar markers move any edge spaces outside (`** x **` is not bold).

### File names

The title becomes the file name through a sanitiser: path separators and characters Windows forbids become spaces, control and bidirectional-override characters are removed, leading dots and spaces are stripped, the name is capped at 80 characters (counted as characters, never splitting an emoji), reserved Windows names (`CON`, `NUL`, `COM1` ...) get a prefix, and an empty result is `document`.

### Keeping the exporters in step with the editor

A **contract test** fails when the editor schema and the exporters disagree: a node or mark the exporters do not list, or an attribute that is neither read nor deliberately ignored. Whoever adds a feature to the editor (a table, an image, a new attribute) must then decide how each format shows it. A second test checks that the "everything" fixture really uses every node and mark, so the first test means something.

### Who may export

Anyone who can open the document, **viewers included**. A person who can read it already has the text in their browser; withholding export would be cosmetic, and a real restriction would need to withhold the text.

## Alternatives considered

- **Server-side export.** A new authenticated endpoint, CPU on the sync service, and a place for hostile content to meet a real parser. Rejected.
- **`generateHTML` from Tiptap, or `@tiptap/markdown`.** No place for an allowlist; Markdown cannot represent colours, alignment or underline. Rejected.
- **A PDF library** (jsPDF, pdfmake, or a headless browser on the server). Large, needs fonts, and lays text out worse than the browser's own print engine. Rejected; print-to-PDF has no dependency.
- **Word (`.docx`).** Frequently asked for, but a real implementation is large. Not done.
- **Dropping the unsafe parts of a Markdown document by sanitising its output.** Rejected: it is safer never to write them.

## Consequences

- **Markdown loses fidelity in renderers that sanitise HTML**: many do, and then underline, colour and alignment fall back to plain text. The words are always kept. Not verified against any specific renderer (the tests parse the output with `markdown-it` with HTML enabled, and also check it contains no unsafe markup).
- **PDF quality is the browser's**: page breaks, headers and footers are in its print dialog.
- Not exported: comments (they are discussion about the document, not part of it: [ADR 0014](0014-comments.md)), images and tables (the editor has neither yet), the document's history.
- Export is synchronous on the main thread. Ordinary documents are instant; very large documents were not measured.
- `markdown-it` and its types are **dev-only dependencies**, used by tests to read our Markdown back as a reader would. They do not ship.
- Exported HTML is only as safe as the allowlists. The tests apply 20 attack strings (script tags, attribute breakouts, `javascript:` and `data:` links, CSS injection, entity tricks, bidirectional overrides) to **every position a value can occupy**, in the HTML and Markdown exports (plain text is never interpreted by a reader, so it has no markup to attack). Mutation checks confirm the tests bite: removing the HTML text escaping fails 6 tests, widening the link protocol allowlist fails 17, and weakening the Markdown escaping fails 25.
