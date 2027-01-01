import type { ParticleRuntimeOptions } from '../types'
import type { ParticleState } from '../arena'
import type { ParticleEffectInstance } from '../emitter'

export type QueuedParticleEffect = {
  name: string
  effect: string
  type?: string
  preEffectExpression?: string
}

const maxEventVisits = 1024
export const emptyQueuedEffects: readonly QueuedParticleEffect[] = []

type EventHost = Pick<
  ParticleEffectInstance,
  | 'program'
  | 'random'
  | 'expressions'
  | 'addDiagnosticOnce'
  | 'path'
  | 'dispatchParticleEffect'
  | 'eventPositionInBlocks'
>

export class ParticleEvents {
  constructor(
    private readonly host: EventHost,
    private readonly onSound: ParticleRuntimeOptions['onSoundEvent']
  ) {}

  readonly #eventStack: {
    definition: unknown
    name: string
    index: number
    randomized: boolean
  }[] = []
  #eventDepth = 0

  get running() {
    return this.#eventDepth > 0
  }

  // Reuse frames across triggers. Named events can form chains deeper than the JS stack.
  #pushEvent(definition: unknown, name: string) {
    const frame = (this.#eventStack[this.#eventDepth] ??= {
      definition,
      name,
      index: 0,
      randomized: false
    })
    frame.definition = definition
    frame.name = name
    frame.index = 0
    frame.randomized = false
    this.#eventDepth++
  }

  #popEvent() {
    const frame = this.#eventStack[--this.#eventDepth]!
    frame.definition = undefined
    frame.name = ''
  }

  #reportEventLimit(name: string, reason: string) {
    this.host.addDiagnosticOnce({
      severity: 'warning',
      code: 'particle-event-limit',
      component: 'events',
      path: this.host.path,
      message: `Stopped particle event "${name}" ${reason}.`
    })
  }

  run(
    name: string,
    particle: ParticleState | undefined,
    deferred: QueuedParticleEffect[] | undefined
  ) {
    // A reentrant trigger from a host callback starts an independent path.
    const start = this.#eventDepth
    let visits = 0
    this.#pushEvent(this.host.program.config.events[name], name)
    try {
      while (this.#eventDepth > start) {
        const frame = this.#eventStack[this.#eventDepth - 1]!
        if (frame.index === 0 && ++visits > maxEventVisits) {
          this.#reportEventLimit(name, `after ${maxEventVisits} visits`)
          return
        }
        const definition = frame.definition
        if (typeof definition === 'string') {
          const target = this.host.program.config.events[definition]
          // A sequence would repeat every spawn before the back-edge. A weighted
          // choice can terminate on a later visit, so only the budget applies across it.
          for (let i = this.#eventDepth - 2; i >= start; i--) {
            const parent = this.#eventStack[i]!
            if (parent.randomized) break
            if (parent.definition === target) {
              this.#reportEventLimit(name, 'because it references itself')
              return
            }
          }
          frame.definition = target
          continue
        } else if (Array.isArray(definition)) {
          if (frame.index < definition.length) {
            this.#pushEvent(definition[frame.index++], frame.name)
            continue
          }
        } else if (definition && typeof definition === 'object') {
          const event = definition as Record<string, unknown>
          if (frame.index === 0 && typeof event.pre_effect_expression === 'string')
            this.host.expressions.evaluateEmitter(event.pre_effect_expression)
          const sequence = Array.isArray(event.sequence) ? event.sequence : undefined
          if (sequence && frame.index < sequence.length) {
            const index = frame.index++
            this.#pushEvent(sequence[index], `${frame.name}.${index}`)
            continue
          }
          if (frame.index === (sequence?.length ?? 0) && Array.isArray(event.randomize)) {
            const choice = this.#chooseEvent(event.randomize, particle)
            if (choice !== undefined) {
              frame.index++
              frame.randomized = true
              this.#pushEvent(choice, frame.name)
              continue
            }
          }
          this.#finishEvent(event, frame.name, particle, deferred)
        }
        this.#popEvent()
      }
    } finally {
      while (this.#eventDepth > start) this.#popEvent()
    }
  }

  #finishEvent(
    event: Record<string, unknown>,
    eventName: string,
    particle: ParticleState | undefined,
    deferred: QueuedParticleEffect[] | undefined
  ) {
    const expression = event.expression
    if (typeof expression === 'string') {
      // Bedrock evaluates event expressions in the emitter context, even
      // when the event was fired by an individual particle.
      this.host.expressions.evaluateEmitter(expression)
    }

    const log = event.log
    if (typeof log === 'string' || (log && typeof log === 'object' && !Array.isArray(log))) {
      const message =
        typeof log === 'string'
          ? log
          : typeof (log as Record<string, unknown>).message === 'string'
            ? ((log as Record<string, unknown>).message as string)
            : JSON.stringify(log)
      this.host.addDiagnosticOnce({
        severity: 'info',
        code: 'particle-event-log',
        component: `events.${eventName}.log`,
        path: this.host.path,
        message
      })
    }
    const effect = event.particle_effect
    if (effect && typeof effect === 'object' && !Array.isArray(effect)) {
      const effectRecord = effect as Record<string, unknown>
      if (typeof effectRecord.effect === 'string' && effectRecord.effect.length > 0) {
        const queued: QueuedParticleEffect = {
          name: eventName,
          effect: effectRecord.effect,
          type: typeof effectRecord.type === 'string' ? effectRecord.type : undefined,
          preEffectExpression:
            typeof effectRecord.pre_effect_expression === 'string'
              ? effectRecord.pre_effect_expression
              : undefined
        }
        if (deferred) deferred.push(queued)
        else this.host.dispatchParticleEffect(queued, particle)
      }
    }

    const sound = event.sound_effect
    if (sound && typeof sound === 'object' && !Array.isArray(sound)) {
      const soundRecord = sound as Record<string, unknown>
      const soundName = soundRecord.event_name ?? soundRecord.sound
      if (typeof soundName === 'string' && soundName.length > 0) {
        const evaluate = (value: unknown) =>
          typeof value === 'string' || typeof value === 'number'
            ? particle
              ? this.host.expressions.evaluateParticle(particle, value)
              : this.host.expressions.evaluateEmitter(value)
            : undefined
        this.onSound?.({
          name: eventName,
          sound: soundName,
          position: this.host.eventPositionInBlocks(particle),
          volume: evaluate(soundRecord.volume),
          pitch: evaluate(soundRecord.pitch),
          sourcePath: this.host.path,
          sourceInstance: this.host
        })
      }
    }
  }

  #chooseEvent(entries: unknown[], particle: ParticleState | undefined) {
    if (entries.length > 0) {
      const choices = entries.map(entry => {
        const object =
          entry && typeof entry === 'object' && !Array.isArray(entry)
            ? (entry as Record<string, unknown>)
            : {}
        const weight = this.host.expressions.evaluateEmitter(
          typeof object.weight === 'string' || typeof object.weight === 'number' ? object.weight : 1
        )
        return { entry, weight: Math.max(0, weight) }
      })
      const total = choices.reduce((sum, choice) => sum + choice.weight, 0)
      if (total > 0) {
        let cursor = (particle?.random.next() ?? this.host.random.next()) * total
        const selected =
          choices.find(choice => {
            cursor -= choice.weight
            return cursor <= 0
          }) ?? choices[choices.length - 1]
        return selected?.entry
      }
    }
  }
}
