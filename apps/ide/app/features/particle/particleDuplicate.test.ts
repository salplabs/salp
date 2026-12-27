import { expect, it } from 'vite-plus/test'
import { particleDuplicate } from './particleDuplicate'

const text = `{
  // kept
  "particle_effect": { "description": { "identifier": "minecraft:smoke" }, "extra": 1.50 }
}`

it('copies a vanilla effect into the project under a free name, changing only its identifier', () => {
  const copy = particleDuplicate({
    text,
    path: '__vanilla__/v1.26.70.3/resource_pack/particles/smoke.json',
    identifier: 'minecraft:smoke',
    namespace: 'demo',
    pack: 'packs/RP',
    files: ['packs/RP/particles/smoke.particle.json']
  })
  expect(copy).toEqual({
    path: 'packs/RP/particles/smoke_2.particle.json',
    identifier: 'demo:smoke_2',
    text: text.replace('minecraft:smoke', 'demo:smoke_2')
  })
})

it('names a copy of a project effect beside the original', () => {
  const input = {
    text,
    path: 'RP/particles/fx/a.json',
    namespace: 'minecraft',
    pack: 'RP',
    files: []
  }
  expect(particleDuplicate({ ...input, identifier: 'minecraft:smoke' })?.path).toBe(
    'RP/particles/fx/smoke_copy.particle.json'
  )
  expect(particleDuplicate({ ...input, identifier: null })).toBeNull()
})
