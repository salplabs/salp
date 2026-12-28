import { createSelection, singleSelection, Text } from '@salpland/code-editor'
import { expect, it } from 'vite-plus/test'
import { cursorDetail } from './cursorDetail'

const text = Text.of('one\ntwo\nthree')

it('says where the cursor is, or how much Cut and Copy would take', () => {
  const detail = (selection = singleSelection(0)) => cursorDetail({ text, selection })
  expect(detail(singleSelection(6))).toBe('Ln 2, Col 3')
  expect(detail(createSelection([{ anchor: 7, head: 4 }], 0))).toBe('3 characters selected')
  expect(detail(createSelection([{ anchor: 0, head: 10 }], 0))).toBe('3 lines selected')
  const carets = [0, 5].map(at => ({ anchor: at, head: at }))
  expect(detail(createSelection(carets, 1))).toBe('2 selections')
})
