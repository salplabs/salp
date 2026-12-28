import { expect, it } from 'vite-plus/test'
import { classes } from './classes'

it('joins every form that a class value can have', () => {
  expect(
    classes('a b', undefined, false, null, true, '', { c: true, d: false }, ['e', ['f']])
  ).toBe('a b c e f')
  expect(classes()).toBe('')
  expect(classes(undefined)).toBe('')
})
