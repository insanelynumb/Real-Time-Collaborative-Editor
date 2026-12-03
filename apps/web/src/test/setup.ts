import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/react'
import { afterEach, beforeEach } from 'vitest'

// Vitest runs without globals, so Testing Library cannot register its own cleanup.
afterEach(() => {
  cleanup()
})

// jsdom does not implement the modal <dialog> API. A minimal stand-in is enough to test the
// sharing dialog's behaviour (the browser's own focus handling is not what is under test).
if (typeof HTMLDialogElement !== 'undefined' && typeof HTMLDialogElement.prototype.showModal !== 'function') {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute('open', '')
  }
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    if (!this.hasAttribute('open')) return
    this.removeAttribute('open')
    this.dispatchEvent(new Event('close'))
  }
}

// The browser would already hold the CSRF cookie after its first API call; tests start with it
// so ordinary tests do not each have to fetch one. The client's fetch-the-cookie path has its own tests.
beforeEach(() => {
  document.cookie = 'csrftoken=test-csrf-token; path=/'
})
