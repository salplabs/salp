import { Surface } from '@salplabs/ui'

/**
 * The outlines of a salp chain that runs off the top, the end and the bottom of a panel that is 953
 * units high. Arcs with a radius of 16 round the corners where an outline meets the edge.
 */
const START =
  '480.1 0A16 16 0 0 1 496.1 16.5A104 104 0 0 0 503 57C522 106 490 133 457 130A66 66 0 0 0 444 262C483 266 512 302 481 351A100 100 0 0 0 470 431C484 482 450 504 418 499A62 62 0 0 0 396 621C429 628 454 662 421 705A98 98 0 0 0 407 795C422 840 393 864 360 860A70 70 0 0 0 282.2 935.7A16 16 0 0 1 266.3 953'
const BOTTOM_TO_END =
  '437.7 953A16 16 0 0 1 421.8 935.7A70 70 0 0 0 420 914C412 881 434 850 480 860A98 98 0 1 0 508 666C454 662 445 621 462 591A62 62 0 0 0 469 551C464 518 487 485 538 500A100 100 0 0 0 566 504H614A16 16 0 0 1 630 520'
const END_TO_TOP =
  '630 288A16 16 0 0 1 614 304H567C509 303 495 259 511 225A66 66 0 0 0 516 180C508 147 528 112 580 122A104 104 0 0 0 600 124H614A16 16 0 0 1 630 140'
/** The outlines, closed 10 units outside of the panel so that they also cut its border and shadow. */
const HOLE = `M${START}V963H437.7L${BOTTOM_TO_END}H640V288H630L${END_TO_TOP}H640V-10H480.1Z`
const MASK = `url("data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="260 -10 380 973"><path d="${HOLE}"/></svg>`
)}") right -1.05cqh top 50% / auto 102.1% no-repeat border-box no-clip exclude, linear-gradient(#000 0 0) border-box no-clip`

/**
 * The background and border of the Library, with a salp chain cut out if there is room beside the
 * projects. It is a layer of its own, so scrolling the projects doesn't draw the mask again.
 */
export function LibraryPanel(props: { cutout: boolean }) {
  return (
    <div
      aria-hidden="true"
      data-cutout={props.cutout ? '' : undefined}
      class="group/panel pointer-events-none absolute inset-0 -z-1 [@container(min-width:72rem)_and_(min-aspect-ratio:13/10)]:data-cutout:drop-shadow-[0_1px_5px_rgb(41_28_20/.1)] dark:[@container(min-width:72rem)_and_(min-aspect-ratio:13/10)]:data-cutout:drop-shadow-[0_2px_6px_rgb(0_0_0/.6)]"
    >
      <Surface
        variant="floating"
        class="relative h-full [@container(min-width:72rem)_and_(min-aspect-ratio:13/10)]:group-data-cutout/panel:[mask:var(--salp-library-mask)]"
        style={{ '--salp-library-mask': MASK }}
      >
        {/* The mask hides the half of the stroke that is inside the hole. */}
        <svg
          viewBox="270 0 360 953"
          fill="none"
          class="absolute -end-px -top-px hidden h-[calc(100%+2px)] overflow-visible stroke-[var(--salp-floating-border)] stroke-2 [@container(min-width:72rem)_and_(min-aspect-ratio:13/10)]:group-data-cutout/panel:block"
        >
          <path vector-effect="non-scaling-stroke" d={`M${START}M${BOTTOM_TO_END}M${END_TO_TOP}`} />
        </svg>
      </Surface>
    </div>
  )
}
