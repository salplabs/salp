import { it, expect } from 'vite-plus/test'
import { editServerTimeline, readServerTimeline } from './timedEntries'

const source = `{"animations":{"animation.tick":{"loop":true,"animation_length":3,"timeline":{"0.0":"/say start","1.20":["@s ready",/* keep */"/say go"]}},"other":{}}}`
it('patches just the selected command, retains event order and preserves scalar stamps', () => {
  const edited = editServerTimeline(source, 'animation.tick', {
    kind: 'edit',
    from: '1.20',
    time: '2.5',
    value: ['@s ready', '/say done']
  })!
  expect(edited).toBe(source.replace('1.20', '2.5').replace('/say go', '/say done'))
  expect(readServerTimeline(edited, 'animation.tick')).toEqual({
    '0.0': '/say start',
    '2.5': ['@s ready', '/say done']
  })
  const added = editServerTimeline(edited, 'other', {
    kind: 'add',
    time: '1',
    value: '/say hello'
  })!
  expect(readServerTimeline(added, 'other')).toEqual({ '1': '/say hello' })
  expect(
    readServerTimeline(editServerTimeline(added, 'other', { kind: 'remove', from: '1' })!, 'other')
  ).toEqual({})
})
it('refuses invalid events, ambiguous timestamps and clobbering a destination', () => {
  for (const time of ['1.2', '-1', '1e2', 'NaN', '']) {
    expect(
      editServerTimeline(source, 'animation.tick', { kind: 'edit', from: '0.0', time })
    ).toBeNull()
  }
  expect(readServerTimeline(source.replace('1.20', '0.00'), 'animation.tick')).toBeNull()
  expect(readServerTimeline(source.replace('"/say start"', '{}'), 'animation.tick')).toBeNull()
})
