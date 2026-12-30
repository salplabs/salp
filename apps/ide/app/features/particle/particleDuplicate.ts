import { Jsonc, hasJsoncValue, replaceJsoncValue, uniqueKey } from '@salpland/json-source'

const IDENTIFIER = '/particle_effect/description/identifier'

/** A project copy of an effect: its file and text, only the identifier changed. */
export function particleDuplicate(input: {
  text: string
  path: string
  identifier: string | null
  namespace: string | null
  /** The project's resource pack folder. */
  pack: string
  files: readonly string[]
}): { path: string; text: string; identifier: string } | null {
  const source = new Jsonc(input.text)
  if (!input.identifier || !hasJsoncValue(source, IDENTIFIER)) return null
  const folder =
    input.path.startsWith('__vanilla__/') || !input.path.includes('/')
      ? `${input.pack}/particles`
      : input.path.slice(0, input.path.lastIndexOf('/'))
  const base = input.identifier.replace(/^[^:]*:/, '')
  // A vanilla name is free in the project's namespace; a project one is taken.
  const own = input.namespace ?? input.identifier.split(':')[0]
  const start = `${own}:${base}` === input.identifier ? `${base}_copy` : base
  const file = (name: string) => `${folder}/${name}.particle.json`
  const name = uniqueKey(
    start,
    candidate => input.files.some(path => path.toLowerCase() === file(candidate).toLowerCase()),
    attempt => `_${attempt + 1}`
  )
  const identifier = `${own}:${name}`
  const copy = replaceJsoncValue(source, IDENTIFIER, identifier)
  return copy && { path: file(name), text: copy.source, identifier }
}
