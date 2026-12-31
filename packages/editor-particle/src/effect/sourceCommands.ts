import { normalizeMolangExpressions } from '@salpland/molang/json'
import { Jsonc, jsoncNodeValue, parentPointerOf } from '@salpland/json-source'
import { applyParticleEffectEdit, type ParticleEffectEdit } from './effectEdits'
import { isParticleAxis, particleField, particleKindRefusal } from './fields'
import {
  PARTICLE_CHOICES,
  PARTICLE_SECTIONS,
  particleSetting,
  type ParticleChoiceId
} from './recipe'
import { particleRandomSlot } from './valueEdits'
import type { ParticleValue } from './values'

/** Recipe edits as an agent writes them: by meaning, without studio state such as random slots. */
type ParticleSourceCommand =
  | { op: 'set'; pointer: string; value: unknown }
  | { op: 'unset'; pointer: string }
  | { op: 'random'; pointer: string; min: number; max: number }
  | { op: 'over_life'; pointer: string; from: number; to: number }
  | { op: 'choose'; choice: ParticleChoiceId; option: string }
  | { op: 'add_setting' | 'remove_setting'; setting: string }
  | { op: 'rename_event'; from: string; to: string }

/** Apply commands in order through the studio's own edits. Throws with a reason when one cannot. */
export function editParticleSource(
  source: string,
  commands: readonly ParticleSourceCommand[]
): string {
  let result = new Jsonc(source)
  for (const [index, command] of commands.entries()) {
    try {
      const next = applyParticleEffectEdit(result, plan(result, command))
      if (next === null) throw new Error('the file has no place for this edit')
      if (command.op === 'rename_event' && next === result && command.from !== command.to.trim())
        throw new Error(`there is no event named ${command.from}`)
      result = next
    } catch (error) {
      throw new Error(
        `commands[${index}] (${command.op}): ${error instanceof Error ? error.message : String(error)}`
      )
    }
  }
  return result.source
}

function plan(source: Jsonc, command: ParticleSourceCommand): ParticleEffectEdit {
  switch (command.op) {
    case 'set':
      if (isParticleAxis(command.pointer)) requireList(source, command.pointer)
      return { kind: 'set', pointer: command.pointer, value: command.value }
    case 'unset':
      return { kind: 'unset', pointer: command.pointer }
    case 'random':
      return value(source, command.pointer, slot => ({
        kind: 'random',
        min: command.min,
        max: command.max,
        slot
      }))
    case 'over_life':
      return value(source, command.pointer, () => ({
        kind: 'life',
        from: command.from,
        to: command.to,
        curve: null,
        vary: null
      }))
    case 'choose': {
      const options = PARTICLE_CHOICES[command.choice].map(option => option.id)
      if (!options.includes(command.option))
        throw new Error(`${command.choice} is one of ${options.join(', ')}`)
      return { kind: 'choice', choice: command.choice, option: command.option }
    }
    case 'add_setting':
    case 'remove_setting':
      if (!particleSetting(command.setting))
        throw new Error(
          `unknown setting. Known settings: ${PARTICLE_SECTIONS.flatMap(section =>
            section.settings.map(setting => setting.id)
          ).join(', ')}`
        )
      return {
        kind: command.op === 'add_setting' ? 'addSetting' : 'removeSetting',
        setting: command.setting
      }
    case 'rename_event': {
      // The edit trims the name, so it is compared the same way.
      const to = command.to.trim()
      if (!to) throw new Error('the new name is empty')
      const events = jsoncNodeValue(source, '/particle_effect/events')
      if (to !== command.from && events && typeof events === 'object' && Object.hasOwn(events, to))
        throw new Error(`an event named ${to} already exists`)
      return { kind: 'renameEvent', from: command.from, to }
    }
  }
}

/** Writing one axis without a list would add the key `0` to an object, such as a gradient. */
function requireList(source: Jsonc, pointer: string) {
  const vector = parentPointerOf(pointer)
  const list = jsoncNodeValue(source, vector)
  if (list === undefined || (isParticleAxis(pointer) && !Array.isArray(list)))
    throw new Error(`${vector} is not a list in the file; set the whole list first`)
}

function value(
  source: Jsonc,
  pointer: string,
  build: (slot: ReturnType<typeof particleRandomSlot>['slot']) => ParticleValue
): ParticleEffectEdit {
  if (/\/\d+$/.test(pointer)) requireList(source, pointer)
  const field = particleField(pointer)
  const parsed = normalizeMolangExpressions(jsoncNodeValue(source, '')) as Record<string, unknown>
  const next = build(particleRandomSlot(parsed, field).slot)
  const refusal = particleKindRefusal(field, next.kind)
  if (refusal) throw new Error(refusal)
  return { kind: 'value', pointer, value: next }
}
