export const frame =
  'relative min-h-5 min-w-0 select-none group-data-[orientation=vertical]/slider:flex-1 group-data-[orientation=vertical]/slider:min-h-0 group-data-[orientation=vertical]/slider:w-5'
/**
 * The native range, invisible above the rail. Its thumb is as large as the one that shows, so both
 * are at the same place for every value.
 */
export const input =
  'absolute inset-0 z-[3] m-0 size-full cursor-grab appearance-none opacity-0 active:cursor-grabbing disabled:cursor-not-allowed group-data-[orientation=vertical]/slider:[direction:rtl] group-data-[orientation=vertical]/slider:[writing-mode:vertical-lr] [&::-webkit-slider-runnable-track]:size-full [&::-webkit-slider-thumb]:size-4 [&::-webkit-slider-thumb]:appearance-none [&::-moz-range-thumb]:size-4 [&::-moz-range-thumb]:border-0'
export const rail =
  'absolute inset-x-2 top-1/2 h-[var(--salp-slider-track-size)] -translate-y-1/2 group-data-[orientation=vertical]/slider:inset-x-auto group-data-[orientation=vertical]/slider:inset-y-2 group-data-[orientation=vertical]/slider:left-1/2 group-data-[orientation=vertical]/slider:h-auto group-data-[orientation=vertical]/slider:w-[var(--salp-slider-track-size)] group-data-[orientation=vertical]/slider:-translate-x-1/2 group-data-[orientation=vertical]/slider:translate-y-0'
/** The visible track inside the rail, clipped to its rounded shape. */
export const track =
  'pointer-events-none absolute inset-0 overflow-hidden rounded-full shadow-[inset_0_0_0_1px_#0002] group-data-disabled/slider:opacity-50'
export const fill =
  'absolute inset-y-0 start-0 bg-[var(--salp-accent)] group-data-[orientation=vertical]/slider:inset-x-0 group-data-[orientation=vertical]/slider:top-auto group-data-[orientation=vertical]/slider:bottom-0'
export const thumb =
  'absolute top-1/2 z-[2] box-border size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 shadow-[0_0_0_1px_#0006,0_1px_3px_#0003] group-data-disabled/slider:opacity-50 group-has-[:focus-visible]/slider:shadow-[0_0_0_1px_#0006,0_0_0_3px_var(--salp-border-accented)] rtl:translate-x-1/2 group-data-[orientation=vertical]/slider:top-auto group-data-[orientation=vertical]/slider:left-1/2 group-data-[orientation=vertical]/slider:-translate-x-1/2 group-data-[orientation=vertical]/slider:translate-y-1/2'

/** Rail thickness; the rail reads it for its own size. */
export const defaultRail = '[--salp-slider-track-size:0.375rem]'
export const customRail = '[--salp-slider-track-size:0.75rem]'
export const defaultTrack = 'bg-[var(--salp-border-accented)]'
export const customTrack = ''
export const defaultThumb = 'border-[var(--salp-surface)] bg-[var(--salp-accent)]'
export const customThumb = 'border-white bg-transparent'
