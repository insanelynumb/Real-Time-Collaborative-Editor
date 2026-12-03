import { describe, expect, it } from 'vitest'

import { loginUrl, safeNext } from './redirect.ts'

describe('safeNext (the post-login redirect must never leave this site)', () => {
  it.each([
    ['/', '/'],
    ['/d/92238aaf-14af-4afd-b598-b6fba615ae83', '/d/92238aaf-14af-4afd-b598-b6fba615ae83'],
    ['/d/abc?x=1#section', '/d/abc?x=1#section'],
  ])('keeps the in-site path %s', (input, expected) => {
    expect(safeNext(input)).toBe(expected)
  })

  it.each([
    ['another site', 'https://evil.example/phish'],
    ['a protocol-relative URL', '//evil.example'],
    ['a protocol-relative URL with a path', '//evil.example/d/1'],
    ['a backslash trick browsers read as //', '/\\evil.example'],
    ['a tab hidden inside // (browsers strip it)', '/\t/evil.example'],
    ['a newline hidden inside //', '/\n/evil.example'],
    ['a javascript: URL', 'javascript:alert(1)'],
    ['a data: URL', 'data:text/html,<script>alert(1)</script>'],
    ['a relative path with no leading slash', 'evil'],
    ['a scheme without slashes', 'https:evil.example'],
    ['userinfo that makes the host look like ours', 'https://localhost@evil.example'],
  ])('refuses %s', (_label, input) => {
    expect(safeNext(input)).toBe('/')
  })

  it.each(['', null, undefined])('falls back to / for %j', (input) => {
    expect(safeNext(input)).toBe('/')
  })

  it.each(['/login', '/login?next=/d/1', '/register'])('does not send a signed-in person back to %s (a loop)', (input) => {
    expect(safeNext(input)).toBe('/')
  })
})

describe('loginUrl', () => {
  it('encodes the place to come back to', () => {
    expect(loginUrl('/d/abc?x=1&y=2')).toBe('/login?next=%2Fd%2Fabc%3Fx%3D1%26y%3D2')
  })
})
