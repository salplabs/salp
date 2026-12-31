import { expect, it } from 'vite-plus/test'
import type { WorldEntry } from '@salplabs/protocol'
import { playableWorlds } from './playableWorlds'

const world = (name: string, displayName?: string, edition?: WorldEntry['edition']) => ({
  name,
  path: `/${edition}/${name}`,
  displayName,
  edition
})
const worlds = [
  world('b=', 'Test', 'stable'),
  world('a=', 'My World', 'stable'),
  world('c=', 'My World', 'stable'),
  world('d=', 'Test', 'preview'),
  world('e=', undefined, 'preview')
]
const titles = (editions: ('stable' | 'preview')[]) =>
  playableWorlds(worlds, editions).map(({ title }) => title)

it('names worlds as Minecraft does and tells equal names apart', () => {
  expect(titles(['stable'])).toEqual(['My World · a=', 'My World · c=', 'Test'])
})

it('lists the worlds of the editions the project is played in', () => {
  expect(titles(['preview'])).toEqual(['e=', 'Test'])
  expect(titles(['stable', 'preview'])).toContain('Test (Preview)')
})
