import '@testing-library/jest-dom/vitest'
import 'fake-indexeddb/auto'
import { cleanup } from '@testing-library/react'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach } from 'vitest'

// Vitest runs without globals, so Testing Library cannot register its own cleanup.
afterEach(() => {
  cleanup()
})

// What the browser keeps on the device (localStorage, IndexedDB) must not leak from one test into the next.
beforeEach(() => {
  window.localStorage.clear()
  Object.defineProperty(globalThis, 'indexedDB', { value: new IDBFactory(), configurable: true, writable: true })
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
