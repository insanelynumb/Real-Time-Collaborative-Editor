import type { Editor } from '@tiptap/core'
import { useEditorState } from '@tiptap/react'

type Align = 'left' | 'center' | 'right' | 'justify'
const ALIGNMENTS: { value: Align; label: string }[] = [
  { value: 'left', label: 'Align left' },
  { value: 'center', label: 'Align center' },
  { value: 'right', label: 'Align right' },
  { value: 'justify', label: 'Justify' },
]

export function Toolbar({ editor }: { editor: Editor }) {
  const state = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      bold: e.isActive('bold'),
      italic: e.isActive('italic'),
      underline: e.isActive('underline'),
      bulletList: e.isActive('bulletList'),
      orderedList: e.isActive('orderedList'),
      block: e.isActive('heading') ? `h${String(e.getAttributes('heading').level)}` : 'p',
      align: ALIGNMENTS.find((a) => e.isActive({ textAlign: a.value }))?.value ?? 'left',
      color: (e.getAttributes('textStyle').color as string | null | undefined) ?? '#000000',
      background: (e.getAttributes('textStyle').backgroundColor as string | null | undefined) ?? '#ffffff',
    }),
  })

  const run = () => editor.chain().focus()
  const toggle = (label: string, active: boolean, onClick: () => void, content: React.ReactNode) => (
    <button key={label} type="button" className="tool" aria-label={label} title={label} aria-pressed={active} onClick={onClick}>
      {content}
    </button>
  )

  return (
    <div className="toolbar" role="toolbar" aria-label="Formatting">
      <select
        aria-label="Text style"
        value={state.block}
        onChange={(event) => {
          const value = event.target.value
          if (value === 'p') run().setParagraph().run()
          else run().setHeading({ level: Number(value.slice(1)) as 1 | 2 | 3 | 4 | 5 | 6 }).run()
        }}
      >
        <option value="p">Paragraph</option>
        {[1, 2, 3, 4, 5, 6].map((level) => (
          <option key={level} value={`h${String(level)}`}>
            Heading {level}
          </option>
        ))}
      </select>

      {toggle('Bold', state.bold, () => run().toggleBold().run(), <b>B</b>)}
      {toggle('Italic', state.italic, () => run().toggleItalic().run(), <i>I</i>)}
      {toggle('Underline', state.underline, () => run().toggleUnderline().run(), <u>U</u>)}

      <span className="separator" aria-hidden="true" />

      {toggle('Bullet list', state.bulletList, () => run().toggleBulletList().run(), '• List')}
      {toggle('Numbered list', state.orderedList, () => run().toggleOrderedList().run(), '1. List')}

      <span className="separator" aria-hidden="true" />

      {ALIGNMENTS.map(({ value, label }) =>
        toggle(label, state.align === value, () => run().setTextAlign(value).run(), value[0]?.toUpperCase()),
      )}

      <span className="separator" aria-hidden="true" />

      <label className="colour">
        Text
        <input
          type="color"
          aria-label="Text colour"
          value={state.color}
          onChange={(event) => run().setColor(event.target.value).run()}
        />
      </label>
      <label className="colour">
        Highlight
        <input
          type="color"
          aria-label="Highlight colour"
          value={state.background}
          onChange={(event) => run().setBackgroundColor(event.target.value).run()}
        />
      </label>

      <button
        type="button"
        className="tool"
        aria-label="Clear formatting"
        title="Clear formatting"
        onClick={() => run().unsetAllMarks().clearNodes().unsetTextAlign().run()}
      >
        Clear
      </button>
    </div>
  )
}
