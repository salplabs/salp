import type { Accessor, Signal } from '@solidjs/signals'

/** Native state contracts for shared spatial editing controllers. */
export type StudioCell<T> = Signal<T>
export type StudioReadCell<T> = Accessor<T>
