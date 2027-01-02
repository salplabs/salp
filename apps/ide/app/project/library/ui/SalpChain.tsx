import { For } from 'solid-js'

const CHAIN =
  'M503 57C522 106 490 133 457 130A66 66 0 0 0 444 262C483 266 512 302 481 351A100 100 0 0 0 470 431C484 482 450 504 418 499A62 62 0 0 0 396 621C429 628 454 662 421 705A98 98 0 0 0 407 795C422 840 393 864 360 860A70 70 0 1 0 420 914C412 881 434 850 480 860A98 98 0 1 0 508 666C454 662 445 621 462 591A62 62 0 0 0 469 551C464 518 487 485 538 500A100 100 0 1 0 567 304C509 303 495 259 511 225A66 66 0 0 0 516 180C508 147 528 112 580 122A104 104 0 1 0 503 57Z'
/** Center and radius of each salp in `CHAIN`. */
const SALPS = [
  [600, 20, 104],
  [452, 196, 66],
  [566, 404, 100],
  [408, 560, 62],
  [500, 764, 98],
  [352, 930, 70]
] as const
/** Strokes that darken the edge together. */
const SHADES = [68, 59, 50, 41, 32, 23]

/**
 * The chain of the logo, in the colors of the theme, along the end of a positioned parent, or in its corner if that is narrow.
 * Gradients and strokes give it depth, since SVG filters are slow to draw at this size. Its size
 * comes from the parent alone, and `contain` keeps it out of the layout of the page.
 */
export function SalpChain() {
  return (
    <div
      aria-hidden="true"
      class="pointer-events-none absolute inset-0 overflow-hidden contain-strict"
    >
      <svg
        viewBox="270 0 330 1010"
        fill="none"
        class="absolute end-0 -top-37 h-72 @2xl:top-0 @2xl:h-[106%]"
      >
        <defs>
          <linearGradient
            id="salp-chain-body"
            gradientUnits="userSpaceOnUse"
            x1="0"
            y1="0"
            x2="0"
            y2="1000"
          >
            <stop class="[stop-color:var(--salp-chain)]" />
            <stop
              offset=".5"
              class="[stop-color:color-mix(in_oklch,var(--salp-chain),var(--salp-chain-far))]"
            />
            <stop offset="1" class="[stop-color:var(--salp-chain-far)]" />
          </linearGradient>
          <radialGradient id="salp-chain-light" cx=".44" cy=".4" r=".38">
            <stop stop-color="#fff" stop-opacity=".14" />
            <stop offset="1" stop-color="#fff" stop-opacity="0" />
          </radialGradient>
          <path id="salp-chain" d={CHAIN} />
          <clipPath id="salp-chain-clip">
            <use href="#salp-chain" />
          </clipPath>
        </defs>
        <use href="#salp-chain" fill="url(#salp-chain-body)" />
        <g clip-path="url(#salp-chain-clip)">
          <g
            class="[stroke:color-mix(in_oklab,var(--salp-chain-far)_60%,black)]"
            stroke-opacity=".025"
          >
            <For each={SHADES}>{width => <use href="#salp-chain" stroke-width={width} />}</For>
          </g>
          <For each={SALPS}>
            {([x, y, r]) => <circle cx={x} cy={y} r={r} fill="url(#salp-chain-light)" />}
          </For>
          <use href="#salp-chain" stroke="#fff" stroke-opacity=".24" stroke-width="11" />
          <use href="#salp-chain" stroke="url(#salp-chain-body)" stroke-width="7" />
        </g>
      </svg>
    </div>
  )
}
