/**
 * A view that fills its host and waits there while `data-parked`. It keeps its layout, so showing
 * it again costs about nothing. It waits below the shown one instead of with `pointer-events: none`,
 * which its whole content would inherit. Browsers without `content-visibility` take it out of the
 * layout.
 */
export const PARKED_VIEW =
  'absolute inset-0 flex flex-col data-parked:-z-1 data-parked:[content-visibility:hidden] not-supports-[content-visibility:hidden]:data-parked:hidden'
