import { Molang, onIndexedWrite, type MolangEnvironment } from '@salplabs/molang'
import {
  EntityScripts,
  type HeldVariables,
  type IndexedWrites,
  type ScriptSource,
  type VariableSnapshot
} from './entityRuntime'

/** Frames a second the scripts run at: what they build up is the same at any display rate. */
const FRAME_RATE = 60

/** The most frames run at once: a minute. Past that, what scripts add up is approximate. */
const MAX_REPLAY = 60 * FRAME_RATE

/**
 * An entity's `initialize` and `pre_animation` scripts for one clip outside
 * the entity, such as a timeline's: `at` leaves the clip's variables as the
 * scripts have them after it played for a time. A script may build on its last
 * frame (`v.x = v.x + query.delta_time`), so an earlier time runs again from
 * the clip's start and scrubbing shows what playing does.
 */
export class ClipScripts {
  private readonly scripts: EntityScripts
  // An index can be computed, and another variable can alias its container.
  // Remember only the cells actually written. Replaced arrays can be collected.
  private indexed?: IndexedWrites
  private get snapshotNames() {
    return this.scripts.indexedAssignments ? undefined : this.scripts.assigned
  }
  private readonly temp: Record<string, unknown> = {}
  /** Whole frames run since the start; more than any time has before the first run. */
  private frames = Infinity
  /** What the scripts' variables hold after those frames. */
  private settled?: VariableSnapshot
  /** What `at` last left in the variables: where they differ now, the clip itself wrote. */
  private shown?: VariableSnapshot
  /** The time the variables hold now. */
  private time = NaN
  private delta = 0

  constructor(
    readonly source: ScriptSource,
    private readonly clip: { elapsed: number },
    /** The clip's own queries, which read its `elapsed`. */
    query: Record<string, unknown>,
    variables: Record<string, unknown>,
    private readonly held: HeldVariables
  ) {
    const own = Object.create(query) as Record<string, unknown>
    own.life_time = () => clip.elapsed
    own.delta_time = () => this.delta
    own.anim_time = () => 0
    const environment = {
      query: own,
      variable: variables,
      temp: this.temp,
      context: {},
      [onIndexedWrite]: (target: object, key: string | number, length?: number) => {
        if (this.settled) return
        this.indexed ??= new WeakMap()
        let writes = this.indexed.get(target)
        if (!writes) this.indexed.set(target, (writes = { keys: new Set(), length }))
        writes.keys.add(key)
      }
    }
    this.scripts = new EntityScripts(
      source,
      new Molang(environment as MolangEnvironment, { useCache: true }),
      environment as MolangEnvironment,
      variables
    )
  }

  /** Bring the variables to `time` seconds after the clip's start. */
  at(time: number) {
    if (time === this.time) return
    const { elapsed } = this.clip
    const frames = Math.floor(time * FRAME_RATE + 1e-6)
    this.undoFraction()
    if (frames < this.frames) {
      this.held.clear(this.scripts.assigned, this.indexed)
      this.indexed = undefined
      this.clip.elapsed = 0
      this.scripts.start()
      this.step(0, 0)
      this.frames = 0
    }
    // Count backwards so even frame numbers beyond integer precision terminate.
    for (let left = Math.min(MAX_REPLAY, frames - this.frames); left > 0; left--)
      this.step((frames - (left - 1)) / FRAME_RATE, 1 / FRAME_RATE)
    this.frames = frames
    const rest = time - frames / FRAME_RATE
    if (rest > 1e-6 && this.scripts.hasPreAnimation) {
      this.settled = this.held.copy(this.snapshotNames)
      this.step(time, rest)
      this.shown = this.held.copy(this.snapshotNames, this.settled)
    }
    this.clip.elapsed = elapsed
    this.time = time
  }

  /** Only a fractional step must be taken back before the next whole frame. */
  private undoFraction() {
    if (this.settled) this.held.restore(this.settled, this.shown)
    this.settled = this.shown = undefined
  }

  /** Sample other times in `run`, then go on from here. */
  aside<T>(run: () => T): T {
    const { frames, settled, shown, time, indexed } = this
    const saved = this.held.copy(this.snapshotNames, settled)
    if (indexed) this.indexed = this.held.copyWrites(indexed, saved)
    try {
      return run()
    } finally {
      this.indexed = indexed
      this.frames = frames
      this.settled = settled
      this.shown = shown
      this.time = time
      this.held.restore(saved)
    }
  }

  /**
   * The scripts' inputs changed: run them again from the start, or, for a clip
   * looping for longer than that may take, go on from here as Play does.
   */
  invalidate() {
    if (this.frames <= MAX_REPLAY) this.frames = Infinity
    this.time = NaN
  }

  /** Take back every variable the scripts set. */
  clear() {
    this.undoFraction()
    this.held.clear(this.scripts.assigned, this.indexed)
    this.frames = Infinity
    this.time = NaN
  }

  private step(time: number, delta: number) {
    this.clip.elapsed = time
    this.delta = delta
    for (const name in this.temp) delete this.temp[name]
    this.scripts.frame()
  }
}
