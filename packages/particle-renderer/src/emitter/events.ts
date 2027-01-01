import type { ParticleState } from '../arena'
import type { ParticleEffectInstance } from '../emitter'

export type QueuedParticleEffect = {
  name: string
  effect: string
  type?: string
  preEffectExpression?: string
}

const maxEventVisits = 1024
export const emptyQueuedEffects: QueuedParticleEffect[] = []

type EventHost = Pick<
  ParticleEffectInstance,
  'program' | 'random' | 'expressions' | 'addDiagnosticOnce' | 'path' | 'finishEvent'
>

export class ParticleEvents {
  constructor(private readonly host: EventHost) {}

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
    deferEffects: boolean,
    effects: QueuedParticleEffect[]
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
          this.host.finishEvent(event, frame.name, particle, deferEffects, effects)
        }
        this.#popEvent()
      }
    } finally {
      while (this.#eventDepth > start) this.#popEvent()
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
