import {
  type Changes,
  COLLAPSED,
  DIVIDED,
  EXTERNAL,
  FRAME,
  FRAME_HEADER,
  type Graph,
  HEADER,
  isRight,
  kindOf,
  leftPin,
  NONE,
  ROW,
  SELECTED,
  type Texts,
  WARNING
} from '../graph'
import { clamp, nodesIn, Visible, wireReach } from '../geometry'
import {
  ACCENT,
  ALARM,
  BORDER,
  CARD,
  colorsOf,
  FONT_SIZE,
  GRID,
  HEAD,
  PINS,
  WIRES,
  HEADERS_SCALE,
  ROWS_SCALE,
  type Scene,
  type Surface,
  TEXT_INSET,
  type Theme,
  gridStep
} from '../scene'
import { Shapes } from '../shapes'
import { BOLD, fontOf } from '../text'

/** How much is drawn of a wire that is not drawn as a whole, at each end. */
const STUB = 36
/** Pins are drawn in whole parts of a pixel. Numbers with a fraction would each be an object. */
const PART = 8
/** What cards, wires and pins look different for. */
const WATCHED = [
  'hoveredNode',
  'hoveredPin',
  'hoveredWire',
  'selectedWire',
  'wirePin',
  'wireTarget'
] as const
/** Rows that get elements in one frame, which has to have room for their styles and layout too. */
const ROWS_PER_FRAME = 40
/** CSS pixels around the view that are drawn as well, so that a moving camera only moves a layer. */
const MARGIN = 120
const SOLID: number[] = []
const DASHED = [4, 3]
/** The corners of a header, above its rows. */
const TOP = -7

/** What the canvas paints for frames and cards, in this order. */
const enum Layer {
  Inside,
  FrameHeader,
  Dashed,
  Line,
  Card,
  Tint,
  Edge
}
/** Selected cards have the last three again, because they are dragged above the others. */
const ABOVE = 3
/** How much of its color each layer has. */
const OPACITY = [0.06, 0.16, 1, 1, 1, 0.22, 1, 1, 0.22, 1]
/** More than there are per layer, wire or pin. */
const KEYS = 32

/** A live card owns its slot and last painted state. Recycle the whole node. */
interface Card extends HTMLDivElement {
  node: number
  /** The frame it was last visible in. */
  seen: number
  /** What its style says already. Negative while the pointer is on it. */
  look: number
}

const STYLE = `
.catena-world{position:absolute;left:${MARGIN}px;top:${MARGIN}px;transform-origin:0 0}
.catena-card{position:absolute;left:0;top:0;box-sizing:border-box;contain:strict;border-radius:8px;
 background:var(--catena-card);font:${FONT_SIZE}px var(--catena-font);
 color:var(--catena-muted);overflow:hidden;white-space:nowrap}
.catena-card>div{position:relative;top:-1px;display:flex;align-items:center;gap:8px;
 height:${ROW}px;padding:0 ${TEXT_INSET - 1}px;box-sizing:border-box}
.catena-card>div:first-child{height:${HEADER}px;font-weight:600;color:var(--catena-text);
 background:color-mix(in srgb,var(--kind) 22%,var(--catena-header));box-shadow:inset 3px 0 var(--kind)}
.catena-card>div>span{overflow:hidden;text-overflow:ellipsis}
.catena-card>div>span:last-child{margin-left:auto;max-width:55%;flex:none;font-weight:400;color:var(--catena-muted)}
.catena-card>.catena-row{background:color-mix(in srgb,var(--catena-accent) 18%,transparent)}
`

const write = (element: Node, text: string): void => {
  if (element.textContent !== text) element.textContent = text
}

/** The color of the line around a card or frame. */
const lineOf = (look: number, isHovered: boolean): number =>
  look & SELECTED
    ? ACCENT
    : look & WARNING
      ? ALARM
      : isHovered
        ? kindOf(look)
        : BORDER

/**
 * Draws without a GPU. Cards that are large enough to read have elements, which are used again for
 * other cards. Those far away are drawn on the canvas below them, together with the wires, and so is
 * every card until it is its turn to get an element. Pins are on a canvas above. Moving the camera
 * moves all three as one layer. Frames are always on the canvas.
 */
export class DomSurface implements Surface {
  readonly element = document.createElement('div')
  // Flatten the sparse world into one viewport-sized layer before moving it.
  readonly #camera = document.createElement('div')
  readonly #world = document.createElement('div')
  readonly #under = document.createElement('canvas')
  readonly #over = document.createElement('canvas')
  readonly #changes: Changes
  /** By their node. */
  readonly #cards = new Map<number, Card>()
  /** Cards that left the screen. All are kept, because freeing many at once takes several frames. */
  readonly #spare: Card[] = []
  readonly #shapes = new Shapes()
  readonly #near = new Visible()
  /** One dot of the background, which is drawn again and again. */
  #dot: CanvasPattern | null = null
  readonly #tile = document.createElement('canvas')
  #dotCell = 0
  /** What the canvas says to a screen reader is about other cards. */
  #isUnread = false
  #frame = 0
  #density = 1
  #theme: Theme | undefined
  #colors: string[] = []
  #selectedRow: HTMLElement | undefined
  /** Some cards wait for their elements. */
  #isWaiting = false
  #x = 0
  #y = 0
  #scale = 0
  readonly #watched: Partial<Record<(typeof WATCHED)[number], number>> = {}

  constructor(
    private readonly graph: Graph,
    private readonly texts: Texts
  ) {
    this.#changes = graph.watch()
    const { element } = this
    const world = this.#world
    const under = this.#under
    const over = this.#over
    element.style.cssText = 'position:absolute;inset:0;overflow:hidden;pointer-events:none'
    under.style.cssText = over.style.cssText =
      'position:absolute;left:0;top:0;width:100%;height:100%'
    world.className = 'catena-world'
    const style = document.createElement('style')
    style.textContent = STYLE
    this.#camera.style.cssText = `position:absolute;inset:-${MARGIN}px;contain:strict;overflow:clip;will-change:transform;transform-origin:0 0`
    this.#camera.append(under, world, over)
    element.append(style, this.#camera)
  }

  setTheme(theme: Theme): void {
    this.#theme = theme
    this.#colors = colorsOf(theme)
    this.#scale = this.#dotCell = 0
    const { style } = this.element
    // Including lists that no style uses.
    for (const [name, value] of Object.entries(theme))
      style.setProperty(`--catena-${name}`, String(value))
    for (const card of [...this.#cards.values(), ...this.#spare]) card.look = NONE
  }

  /** Elements follow on their own. */
  readFont(): void {
    this.#scale = 0
  }

  resize(width: number, height: number, density: number): void {
    this.#density = density
    this.#scale = this.#dotCell = 0
    this.#under.width = Math.round((width + MARGIN * 2) * density)
    this.#under.height = Math.round((height + MARGIN * 2) * density)
  }

  /** Returns whether some cards still wait for their elements. */
  draw(scene: Scene): boolean {
    const changes = this.#changes
    const theme = this.#theme
    if (!theme) return false
    const { scale } = scene
    const updated = scene.visible.update(scene, changes)
    // Keep the same picture during a gesture while it covers the view. Draw another one at rest,
    // so that fractional translations and zoom finish at native resolution.
    const zoom = scale / this.#scale
    const x = (this.#x - scene.x) * scale
    const y = (this.#y - scene.y) * scale
    const isSame = zoom === 1 && x === -MARGIN && y === -MARGIN
    const isKept =
      isSame ||
      (!updated &&
        scene.isMoving &&
        x <= 0 &&
        y <= 0 &&
        x + (scene.width + MARGIN * 2) * zoom >= scene.width &&
        y + (scene.height + MARGIN * 2) * zoom >= scene.height &&
        zoom <= 1.25 &&
        scale < ROWS_SCALE === this.#scale < ROWS_SCALE)
    this.#camera.style.transform =
      isKept && !isSame ? `translate(${x + MARGIN}px,${y + MARGIN}px) scale(${zoom})` : ''
    if (!isKept) {
      this.#scale = scale
      this.#x = scene.x - MARGIN / scale
      this.#y = scene.y - MARGIN / scale
      this.#world.style.transform = `translate(${-scene.x * scale}px,${-scene.y * scale}px) scale(${scale})`
    }
    let isStale = updated || !isKept || this.#isWaiting || !changes.isEmpty
    for (const key of WATCHED) {
      if (this.#watched[key] === scene[key]) continue
      this.#watched[key] = scene[key]
      isStale = true
    }
    if (isStale || (this.#isUnread && !scene.isMoving)) {
      this.#updateCards(scene)
      const context = this.#under.getContext('2d')
      if (context) {
        this.#clear(context)
        this.#drawWires(context, scene, theme)
        this.#drawCards(context, scene)
        this.#drawNames(context, scene, theme)
      }
      this.#drawPins(scene)
    }
    this.#selectRow(scene.selectedRow)
    changes.clear()
    return this.#isWaiting
  }

  /** Brings the elements up to date, and gives some more cards theirs, first those in the view. */
  #updateCards(scene: Scene): void {
    const { look, rowCount } = this.graph
    const { contents, nodes, order } = this.#changes
    const { data } = scene.visible
    // Nobody can read rows from far away, so those cards have no elements at all.
    const count = this.#scale < ROWS_SCALE ? 0 : scene.visible.count
    const frame = ++this.#frame
    const cards = this.#cards
    const update = (card: Card, isNew: boolean) => {
      card.seen = frame
      if (isNew || contents.has(card.node)) this.#write(card)
      if (isNew || nodes.has(card.node)) this.#place(card)
      if (isNew || order) card.style.zIndex = `${look[card.node * 2 + 1]!}`
      this.#classify(card, scene.hoveredNode)
    }
    for (let at = 0; at < count; at++) {
      const card = cards.get(data[at]!)
      if (card) update(card, false)
    }
    for (const card of cards.values()) {
      if (card.seen === frame) continue
      cards.delete(card.node)
      card.style.display = 'none'
      this.#spare.push(card)
    }
    this.#isWaiting = false
    // The first frame only draws, because so much happens for the first time in it.
    let room = frame > 1 ? ROWS_PER_FRAME : 0
    for (let margin = 0; margin <= MARGIN; margin += MARGIN) {
      const left = scene.x - margin / scene.scale
      const top = scene.y - margin / scene.scale
      const right = left + (scene.width + margin * 2) / scene.scale
      const bottom = top + (scene.height + margin * 2) / scene.scale
      const near = this.#near
      const end = count && nodesIn(this.graph, left, top, right, bottom, near)
      for (let at = 0; at < end; at++) {
        const node = near.data[at]!
        if (cards.has(node) || look[node * 2]! & FRAME) continue
        if (room <= 0) {
          this.#isWaiting = true
          return
        }
        room -= rowCount[node]!
        let card = this.#spare.pop()
        if (!card) {
          card = this.#world.appendChild(document.createElement('div')) as Card
          card.className = 'catena-card'
        }
        card.node = node
        cards.set(node, card)
        card.style.display = ''
        update(card, true)
      }
    }
  }

  dispose(): void {
    this.graph.unwatch(this.#changes)
    this.element.remove()
  }

  #selectRow(row: number): void {
    const { graph } = this
    const index = graph.indexOfRow(row)
    // A header is not selected by itself.
    const element = index
      ? (this.#cards.get(graph.nodeOfRow(row))?.children[index] as HTMLElement | undefined)
      : undefined
    if (element === this.#selectedRow) return
    if (this.#selectedRow) this.#selectedRow.className = ''
    if (element) element.className = 'catena-row'
    this.#selectedRow = element
  }

  #place(card: Card): void {
    const { box } = this.graph
    const at = card.node * 4
    const { style } = card
    style.transform = `translate(${box[at]}px,${box[at + 1]}px)`
    style.width = `${box[at + 2]}px`
    style.height = `${box[at + 3]}px`
  }

  #classify(card: Card, hovered: number): void {
    const look = this.graph.look[card.node * 2]!
    const isHovered = card.node === hovered
    // The look of a card that is there is always more than 1.
    const next = isHovered ? -look : look
    if (next === card.look) return
    card.look = next
    const { style } = card
    const isSelected = look & SELECTED
    const line = look & EXTERNAL && !isSelected ? 'dashed' : 'solid'
    style.border = `${isSelected ? 2 : 1}px ${line} ${this.#colors[lineOf(look, isHovered)]}`
    style.setProperty('--kind', this.#colors[kindOf(look)]!)
  }

  #write(card: Card): void {
    const { graph, texts } = this
    const first = graph.firstRow[card.node]!
    const count = graph.rowCount[card.node]!
    const rows = card.children
    for (let index = 0; index < count; index++) {
      let row = rows[index] as HTMLElement | undefined
      if (!row) {
        row = card.appendChild(document.createElement('div'))
        row.innerHTML = '<span></span><span></span>'
      }
      row.style.borderTop =
        graph.row[(first + index) * 2 + 1]! & DIVIDED ? '1px solid var(--catena-border)' : ''
      write(row.firstChild!, texts.label(first + index))
      write(row.lastChild!, texts.detail(first + index))
    }
    while (rows.length > count) card.lastElementChild!.remove()
  }

  /** Draws frames, and cards that have no element. */
  #drawCards(context: CanvasRenderingContext2D, scene: Scene): void {
    const { box, look } = this.graph
    const { data, count } = scene.visible
    const scale = this.#scale
    const shapes = this.#shapes
    for (let at = 0; at < count; at++) {
      const node = data[at]!
      if (this.#cards.has(node)) continue
      const x = box[node * 4]!
      const y = box[node * 4 + 1]!
      const width = box[node * 4 + 2]!
      const height = box[node * 4 + 3]!
      const add = (
        layer: number,
        color: number,
        inset: number,
        bottom: number,
        radius: number,
        right = width
      ) =>
        shapes.add(
          layer * KEYS + color,
          x + inset,
          y + inset,
          right - inset * 2,
          bottom - inset * 2,
          // Corners that are smaller than a pixel only cost time.
          scale > 0.15 ? radius : 0
        )
      const bits = look[node * 2]!
      const kind = kindOf(bits)
      if (bits & FRAME) {
        add(Layer.Inside, kind, 0, height, 12)
        add(Layer.FrameHeader, kind, 0, FRAME_HEADER, TOP)
        const isWhole = bits & (SELECTED | WARNING | COLLAPSED)
        add(isWhole ? Layer.Line : Layer.Dashed, lineOf(bits, true), 0.5, height, 12)
        continue
      }
      const above = bits & SELECTED ? ABOVE : 0
      const edge = above ? 2 : 1
      add(Layer.Card + above, lineOf(bits, node === scene.hoveredNode), 0, height, 8)
      add(Layer.Card + above, CARD, edge, height, 7)
      add(Layer.Card + above, HEAD, edge, HEADER, TOP)
      add(Layer.Tint + above, kind, edge, HEADER, TOP)
      add(Layer.Edge + above, kind, edge, HEADER, 0, 3 + edge * 2)
    }
    context.lineWidth = 1
    shapes.draw(context, key => {
      const layer = (key / KEYS) | 0
      context.fillStyle = context.strokeStyle = this.#colors[key % KEYS]!
      context.globalAlpha = OPACITY[layer]!
      // From far away, nobody can tell dashes from a line.
      context.setLineDash(layer === Layer.Dashed && scale > 0.15 ? DASHED : SOLID)
      if (layer === Layer.Dashed || layer === Layer.Line) context.stroke()
      else context.fill()
    })
    context.globalAlpha = 1
  }

  /** The texts of the headers, which only frames have from very far away. */
  #drawNames(context: CanvasRenderingContext2D, scene: Scene, theme: Theme): void {
    const { graph, texts } = this
    const { box } = graph
    const { data, count } = scene.visible
    const scale = this.#scale
    let spoken = ''
    let face = ''
    /** Writes at the left or right end of a header, and returns how much of it is taken. */
    const write = (
      text: string,
      x: number,
      y: number,
      most: number,
      weight: number,
      size: number
    ) => {
      // Less than that is only a smear.
      if (!text || size * scale < 0.2) return 0
      const font = fontOf(theme.font, weight, FONT_SIZE * size)
      if (font !== face) {
        context.font = face = font
        context.fillStyle = weight ? theme.text : theme.muted
      }
      let { width } = context.measureText(text)
      if (width > most) {
        text = `${text.slice(0, (text.length * most) / width - 1)}…`
        width = most
      }
      context.fillText(text, weight ? x : x - width, y + FONT_SIZE * size * 0.36)
      return width + 8
    }
    for (let at = 0; at < count; at++) {
      const node = data[at]!
      if (this.#cards.has(node)) continue
      const isFrame = graph.hasFlag(node, FRAME)
      // Frames are first in the list.
      if (!isFrame && scale < HEADERS_SCALE) break
      const row = graph.firstRow[node]!
      const label = texts.label(row)
      const detail = texts.detail(row)
      const left = box[node * 4]! + TEXT_INSET
      const room = box[node * 4 + 2]! - TEXT_INSET * 2
      const middle = graph.pinY(leftPin(row))
      const used = write(detail, left + room, middle, room * 0.55, 0, 1)
      // The names of frames stay readable for longer.
      write(label, left, middle, room - used, BOLD, isFrame ? clamp(0.75 / scale, 1, 2.4) : 1)
      spoken += `${label} ${detail}\n`
    }
    this.#isUnread = scene.isMoving
    // Screen readers find these inside of the canvas, as they find the texts of elements.
    if (!scene.isMoving) this.#under.innerText = spoken
  }

  #drawWires(context: CanvasRenderingContext2D, scene: Scene, theme: Theme): void {
    const { graph } = this
    const scale = this.#scale
    const shapes = this.#shapes
    const { data, count, end } = scene.visible
    for (let at = count + 2; at < end; at += 3) {
      const wire = data[at]!
      if (wire === scene.movedWire) continue
      const isActive = scene.isActive(wire)
      const key = graph.wireStyle(wire) * 2 + +isActive
      const from = graph.wireFrom(wire)
      const to = graph.wireTo(wire)
      const x0 = graph.pinX(from)
      const y0 = graph.pinY(from)
      const x1 = graph.pinX(to)
      const y1 = graph.pinY(to)
      if (graph.isBusy(wire) && !isActive) {
        shapes.add(key, x0, y0, x0 + STUB, y0)
        shapes.add(key, x1 - STUB, y1, x1, y1)
      } else shapes.add(key, x0, y0, x1, y1)
    }
    shapes.draw(
      context,
      key => {
        const style = key >> 1
        context.strokeStyle = this.#colors[WIRES + style]!
        context.globalAlpha = scene.wirePin !== NONE ? 0.2 : key & 1 ? 1 : 0.7
        context.lineWidth = Math.max(2, 1 / scale) + (key & 1) / scale
        context.setLineDash(theme.dashed[style] ? [6 / scale, 4 / scale] : SOLID)
        context.stroke()
      },
      (x0, y0, x1, y1) => {
        const reach = wireReach(x1 - x0, y1 - y0)
        context.moveTo(x0, y0)
        context.bezierCurveTo(x0 + reach, y0, x1 - reach, y1, x1, y1)
      }
    )
  }

  /** Lists the pins of each type, and those that are filled. */
  #collectPins(scene: Scene): void {
    const { graph } = this
    for (let at = 0; at < scene.visible.count; at++) {
      const node = scene.visible.data[at]!
      const first = leftPin(graph.firstRow[node]!)
      const last = first + graph.rowCount[node]! * 2
      for (let pin = first; pin < last; pin++) {
        const type = graph.pinType(pin)
        if (!type) continue
        const isActive =
          pin === scene.hoveredPin || pin === scene.wireTarget || pin === scene.wirePin
        const isLegal =
          scene.wirePin !== NONE &&
          isRight(pin) !== isRight(scene.wirePin) &&
          (scene.legalTypes >> type) & 1
        this.#shapes.add(
          type * 2 + +(isActive || graph.firstWire[pin] !== NONE),
          (graph.pinX(pin) * PART) | 0,
          (graph.pinY(pin) * PART) | 0,
          PART * 4.5 * (isActive ? 1.5 : isLegal ? 1.35 : 1)
        )
      }
    }
  }

  #drawPins(scene: Scene): void {
    const { graph } = this
    const context = this.#over.getContext('2d')
    if (!context) return
    const over = this.#over
    // Release the full-resolution foreground bitmap when it has nothing to draw.
    if (this.#scale > 0.2) this.#collectPins(scene)
    if (!this.#shapes.end) {
      if (over.width) over.width = 0
      return
    }
    const { width, height } = this.#under
    if (over.width !== width || over.height !== height) {
      over.width = width
      over.height = height
    }
    this.#clear(context)
    context.scale(1 / PART, 1 / PART)
    context.lineWidth = 1.4 * PART
    this.#shapes.draw(
      context,
      key => {
        const type = key >> 1
        const color = this.#colors[PINS + type]!
        const isLegal = scene.wirePin === NONE || (scene.legalTypes >> type) & 1
        context.globalAlpha = isLegal ? 1 : 0.3
        context.fillStyle = key & 1 ? color : this.#colors[CARD]!
        context.fill()
        context.strokeStyle = color
        context.stroke()
      },
      (x, y, radius) => {
        const left = (x - radius * 0.75) | 0
        const middle = (x + radius * 0.1) | 0
        const height = (radius * 0.9) | 0
        context.moveTo(left, y - height)
        context.lineTo(middle, y - height)
        context.lineTo((x + radius) | 0, y)
        context.lineTo(middle, y + height)
        context.lineTo(left, y + height)
        context.closePath()
      }
    )
    context.globalAlpha = 1
  }

  #clear(context: CanvasRenderingContext2D): void {
    const density = this.#density
    const { canvas } = context
    context.setTransform(1, 0, 0, 1, 0, 0)
    context.clearRect(0, 0, canvas.width, canvas.height)
    const scale = this.#scale * density
    if (canvas === this.#under) {
      const step = gridStep(this.#scale) * density
      const cell = Math.ceil(step)
      if (cell !== this.#dotCell) {
        this.#dotCell = cell
        const tile = this.#tile
        tile.width = tile.height = cell
        const inner = tile.getContext('2d')!
        const size = 1.5 * density
        inner.fillStyle = this.#colors[GRID]!
        inner.fillRect(0, 0, size, size)
        this.#dot = context.createPattern(tile, 'repeat')
      }
      if (this.#dot) {
        // The tile has whole pixels, and the steps between the dots do not.
        const a = step / cell
        context.setTransform(a, 0, 0, a, (-this.#x * scale) % step, (-this.#y * scale) % step)
        context.fillStyle = this.#dot
        context.fillRect(-cell * 2, -cell * 2, canvas.width * 2, canvas.height * 2)
      }
    }
    context.setTransform(scale, 0, 0, scale, -this.#x * scale, -this.#y * scale)
  }
}
