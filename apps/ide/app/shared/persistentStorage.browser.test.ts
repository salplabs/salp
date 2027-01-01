// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'
import { browserStorage, readStored, writeStored } from './persistentStorage'

afterEach(() => {
  window.localStorage.clear()
  window.sessionStorage.clear()
})

it('persists preferences in the browser window storage', () => {
  expect(localStorage).toBeInstanceOf(Storage)
  expect(localStorage).toBe(window.localStorage)
  expect(browserStorage()).toBe(window.localStorage)
  writeStored(browserStorage(), 'preference', 'saved')
  expect(window.localStorage.getItem('preference')).toBe('saved')
  window.localStorage.setItem('preference', 'updated')
  expect(readStored(browserStorage(), 'preference')).toBe('updated')
})

it('keeps browser session storage separate from persistent preferences', () => {
  expect(sessionStorage).toBeInstanceOf(Storage)
  expect(sessionStorage).not.toBe(localStorage)
  expect(sessionStorage).toBe(window.sessionStorage)
  sessionStorage.setItem('preference', 'session')
  expect(window.sessionStorage.getItem('preference')).toBe('session')
  expect(readStored(browserStorage(), 'preference')).toBeNull()
})
