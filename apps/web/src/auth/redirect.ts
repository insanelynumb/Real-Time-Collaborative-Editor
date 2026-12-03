/**
 * Where to send someone after they sign in ("take me back to what I was opening").
 *
 * The destination comes from the URL (`/login?next=...`), which anyone can craft, so it is an
 * open-redirect vector: `?next=https://evil.example` must never send a freshly signed-in person
 * to another site. Only a path inside THIS site is accepted; everything else becomes `/`.
 */
export function safeNext(value: string | null | undefined): string {
  if (value === null || value === undefined || value === '') return '/'

  // "//evil.example" is a protocol-relative URL; browsers also read "/\evil.example" as one.
  // Control characters (tabs, newlines) are stripped by browsers when parsing, which can
  // turn "/\t/evil.example" into "//evil.example".
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return '/'
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return '/'

  try {
    const url = new URL(value, window.location.origin)
    if (url.origin !== window.location.origin) return '/'
    // Sending someone back to the sign-in page after they signed in would be a loop.
    if (url.pathname === '/login' || url.pathname === '/register') return '/'
    return `${url.pathname}${url.search}${url.hash}`
  } catch {
    return '/'
  }
}

/** The `/login` URL that returns here afterwards. */
export function loginUrl(returnTo: string): string {
  return `/login?next=${encodeURIComponent(returnTo)}`
}
