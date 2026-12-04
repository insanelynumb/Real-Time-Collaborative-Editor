/**
 * Put `first` at the start of the first line and `rest` at the start of every later line. Blank lines
 * get the prefix with its trailing spaces removed, so output never carries invisible trailing
 * whitespace (which Markdown would read as a hard line break).
 */
export function prefixLines(text: string, first: string, rest: string): string {
  return text
    .split('\n')
    .map((line, index) => {
      const prefix = index === 0 ? first : rest
      return line === '' ? prefix.trimEnd() : `${prefix}${line}`
    })
    .join('\n')
}
