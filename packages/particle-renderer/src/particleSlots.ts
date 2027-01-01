type Lifetime = 'step' | 'spawn' | 'loop'

const paths: Record<string, number> = Object.create(null)
const spawnNames = new Set<string>()
let count = 0

function slot(name: string, lifetime: Lifetime) {
  const index = count++
  const alias = name.replaceAll('_', '')
  paths[`variable.${name}`] = paths[`variable.${alias}`] = index
  if (lifetime === 'spawn') {
    spawnNames.add(name)
    spawnNames.add(alias)
  }
  return { name, alias, index, lifetime }
}

function randomSlots(owner: 'particle' | 'emitter', lifetime: Lifetime) {
  return ([1, 2, 3, 4] as const).map(n => ({
    ...slot(`${owner}_random_${n}`, lifetime),
    ordinal: n
  }))
}

export const particleAge = slot('particle_age', 'step')
export const particleLifetime = slot('particle_lifetime', 'spawn')
export const particleRandom = randomSlots('particle', 'spawn')
export const emitterAge = slot('emitter_age', 'step')
export const emitterLifetime = slot('emitter_lifetime', 'loop')
export const emitterRandom = randomSlots('emitter', 'loop')

export const particleBuiltins = [
  emitterAge,
  emitterLifetime,
  ...emitterRandom,
  particleAge,
  particleLifetime,
  ...particleRandom
] as const

export const PARTICLE_MOLANG_SLOTS: Readonly<Record<string, number>> = paths
export const PARTICLE_SLOT_COUNT = count
export const SPAWN_CONSTANT_VARIABLES: ReadonlySet<string> = spawnNames

export function mentions(source: string, variable: ReturnType<typeof slot>) {
  return source.includes(variable.name) || source.includes(variable.alias)
}
