/**
 * A name for the downloaded file, made from the document's title.
 *
 * The title is typed by a person, so it can contain anything: path separators (which could place the
 * file somewhere else), characters Windows forbids, control characters, a leading dot (a hidden
 * file), or a name Windows reserves (`CON`, `NUL`...). All of that is removed or neutralised, and the
 * length is capped, so whatever the title says, the result is a plain, harmless file name.
 */

const RESERVED_WINDOWS_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
const MAX_NAME_CHARS = 80

export function safeFilenameBase(title: string): string {
  let name = title
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}\u202A-\u202E\u2066-\u2069]/gu, '')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+/, '') // however many dots and spaces: "..\\.. x" must not leave ".. x"

  name = [...name].slice(0, MAX_NAME_CHARS).join('').trim().replace(/[. ]+$/, '')

  if (name === '') name = 'document'
  // Windows reserves these names even when an extension follows them.
  if (RESERVED_WINDOWS_NAME.test(name.split('.')[0] ?? '')) name = `_${name}`
  return name
}

export function exportFilename(title: string, extension: string): string {
  return `${safeFilenameBase(title)}.${extension}`
}
