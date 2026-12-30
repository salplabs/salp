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
import { clamp, wireReach } from '../geometry'
import {
  FONT_SIZE,
  HEADERS_SCALE,
  ROWS_SCALE,
  type Scene,
  type Surface,
  TEXT_INSET,
  type Theme,
  gridStep
} from '../scene'
import { BOLD, fontOf } from '../text'

/** How much is drawn of a wire that is not drawn as a whole, at each end. */
const STUB = 36
/** Pins are drawn in whole parts of a pixel. Numbers with a fraction would each be an object. */
const PART = 8
/** Cards that left the screen and are kept for others. */
const MOST_SPARE = 64
/** Rows that get elements in one frame, which has to have room for their styles and layout too. */
const ROWS_PER_FRAME = 40
/** CSS pixels around the view that are drawn as well, so that a moving camera only moves a layer. */
const MARGIN = 120
const SOLID: number[] = []
const DASHED = [4, 3]
/** The corners of a header, above its rows. */
const TOP = [7, 7, 0, 0]

/**
 * What the canvas paints for frames and cards, in this order. Most layers have the color of the kind,
 * the others have a {@link Plain} one.
 */
const enum Layer {
  Inside,
  FrameHeader,
  Dashed,
  Closed,
  FrameBorder,
  Hovered,
  Card,
  Tint,
  Edge
}
/** Selected cards have the last three again, because they are dragged above the others. */
const ABOVE = 3
/** How much of its color each layer has. */
const OPACITY = [0.06, 0.16, 1, 1, 1, 1, 1, 0.22, 1, 1, 0.22, 1]
const enum Plain {
  Border,
  Warning,
  Accent,
  Card,
  Header
}
/** More than there are kinds, plain colors, or styles of a wire. */
const COLORS = 16

/** A live card owns its slot and last painted state. Recycle the whole node. */
interface Card extends HTMLDivElement {
  node: number
  /** The frame it was last visible in. */
  seen: number
  /** What its style says already. A card that is dragged only changes its place. */
  width: number
  height: number
  /** Negative while the pointer is on it. */
  look: number
}

const STYLE = `
.catena-world{position:absolute;left:${MARGIN}px;top:${MARGIN}px;transform-origin:0 0}
.catena-card{position:absolute;left:0;top:0;box-sizing:border-box;contain:strict;border-radius:8px;
 border:1px solid var(--catena-border);background:var(--catena-card);font:${FONT_SIZE}px var(--catena-font);
 color:var(--catena-muted);overflow:hidden;white-space:nowrap}
.catena-card>div{position:relative;top:-1px;display:flex;align-items:center;gap:8px;
 height:${ROW}px;padding:0 ${TEXT_INSET - 1}px;box-sizing:border-box}
.catena-card>div:first-child{height:${HEADER}px;font-weight:600;color:var(--catena-text);
 background:color-mix(in srgb,var(--kind) 22%,var(--catena-header));box-shadow:inset 3px 0 var(--kind)}
.catena-card>div>span{overflow:hidden;text-overflow:ellipsis}
.catena-card>div>span:last-child{margin-left:auto;max-width:55%;flex:none;font-weight:400;color:var(--catena-muted)}
.catena-card>.catena-row{background:color-mix(in srgb,var(--catena-accent) 18%,transparent)}
.catena-external{border-style:dashed}
.catena-hovered{border-color:var(--kind)}
.catena-warning{border-color:var(--catena-warning)}
.catena-selected{border:2px solid var(--catena-accent)}
`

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
  readonly #underContext = this.#under.getContext('2d')
  readonly #overContext = this.#over.getContext('2d')
  readonly #changes: Changes
  readonly #cards: (Card | undefined)[] = []
  readonly #spare: Card[] = []
  readonly #live: Card[] = []
  /** One dot of the background, which is drawn again and again. */
  #dot: CanvasPattern | null = null
  readonly #tile = document.createElement('canvas')
  #dotCell = 0
  /** What the canvas says to a screen reader is about other cards. */
  #isUnread = false
  #frame = 0
  #density = 1
  #theme: Theme | undefined
  #selectedRow: HTMLElement | undefined
  /** Some cards wait for their elements. */
  #isWaiting = false
  #x = 0
  #y = 0
  #scale = 0
  #hover = NONE
  #pin = NONE
  #wire = NONE
  #selected = NONE
  #overlay = false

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
    this.#scale = this.#dotCell = 0
    const { style } = this.element
    for (const name of [
      'card',
      'header',
      'border',
      'text',
      'muted',
      'accent',
      'warning',
      'font'
    ] as const)
      style.setProperty(`--catena-${name}`, theme[name])
    for (const card of this.#live.concat(this.#spare)) card.look = NONE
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
    const camera = this.#camera.style
    const transform =
      isKept && !isSame ? `translate(${x + MARGIN}px,${y + MARGIN}px) scale(${zoom})` : ''
    if (camera.transform !== transform) camera.transform = transform
    if (!isKept) {
      this.#scale = scale
      this.#x = scene.x - MARGIN / scale
      this.#y = scene.y - MARGIN / scale
      this.#world.style.transform = `translate(${-scene.x * scale}px,${-scene.y * scale}px) scale(${scale})`
    }
    const overlay = scene.wirePin !== NONE || scene.right > scene.left
    if (
      updated ||
      !isKept ||
      overlay ||
      this.#overlay ||
      this.#isWaiting ||
      (this.#isUnread && !scene.isMoving) ||
      changes.nodes.count ||
      changes.contents.count ||
      changes.rows.count ||
      this.#hover !== scene.hoveredNode ||
      this.#pin !== scene.hoveredPin ||
      this.#wire !== scene.hoveredWire ||
      this.#selected !== scene.selectedWire
    ) {
      this.#overlay = overlay
      this.#hover = scene.hoveredNode
      this.#pin = scene.hoveredPin
      this.#wire = scene.hoveredWire
      this.#selected = scene.selectedWire
      this.#updateCards(scene, theme)
      const context = this.#underContext
      if (context) {
        this.#clear(context, theme)
        this.#drawWires(context, scene, theme)
        this.#drawCards(context, scene, theme)
        this.#drawNames(context, scene, theme)
      }
      this.#drawPins(scene, theme)
    }
    this.#selectRow(scene.selectedRow)
    changes.clear()
    return this.#isWaiting
  }

  /** Brings the elements up to date, and gives some more cards theirs, first those in the view. */
  #updateCards(scene: Scene, theme: Theme): void {
    const { box, look, rowCount } = this.graph
    const { contents, nodes, order } = this.#changes
    const { data } = scene.visible
    // Nobody can read rows from far away, so those cards have no elements at all.
    const count = this.#scale < ROWS_SCALE ? 0 : scene.visible.count
    const frame = ++this.#frame
    const cards = this.#cards
    const live = this.#live
    const update = (card: Card, isNew: boolean) => {
      card.seen = frame
      if (isNew || contents.has(card.node)) this.#write(card)
      if (isNew || nodes.has(card.node)) this.#place(card)
      if (isNew || order) card.style.zIndex = `${look[card.node * 2 + 1]!}`
      this.#classify(card, theme, scene.hoveredNode)
    }
    for (let at = 0; at < count; at++) {
      const card = cards[data[at]!]
      if (card) update(card, false)
    }
    for (let at = live.length - 1; at >= 0; at--) {
      const card = live[at]!
      if (card.seen === frame) continue
      cards[card.node] = undefined
      live[at] = live[live.length - 1]!
      live.pop()
      card.style.display = 'none'
      if (this.#spare.length < MOST_SPARE) this.#spare.push(card)
      else card.remove()
    }
    this.#isWaiting = false
    // The first frame only draws, because so much happens for the first time in it.
    let room = frame > 1 ? ROWS_PER_FRAME : 0
    for (let margin = 0; margin <= MARGIN; margin += MARGIN) {
      const left = scene.x - margin / scene.scale
      const top = scene.y - margin / scene.scale
      const right = left + (scene.width + margin * 2) / scene.scale
      const bottom = top + (scene.height + margin * 2) / scene.scale
      for (let at = 0; at < count; at++) {
        const node = data[at]!
        const x = box[node * 4]!
        const y = box[node * 4 + 1]!
        if (cards[node] || look[node * 2]! & FRAME || x > right || y > bottom) continue
        if (x + box[node * 4 + 2]! < left || y + box[node * 4 + 3]! < top) continue
        if (room <= 0) {
          this.#isWaiting = true
          return
        }
        room -= rowCount[node]!
        const card =
          this.#spare.pop() ?? (this.#world.appendChild(document.createElement('div')) as Card)
        card.node = node
        cards[node] = card
        live.push(card)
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
    const card = row === NONE ? undefined : this.#cards[this.graph.nodeOfRow(row)]
    const index = row === NONE ? 0 : this.graph.indexOfRow(row)
    const element = index ? (card?.children[index] as HTMLElement | undefined) : undefined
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
    if (card.width !== box[at + 2]) style.width = `${(card.width = box[at + 2]!)}px`
    if (card.height !== box[at + 3]) style.height = `${(card.height = box[at + 3]!)}px`
  }

  #classify(card: Card, theme: Theme, hovered: number): void {
    const look = this.graph.look[card.node * 2]!
    const isHovered = card.node === hovered
    // The look of a card that is there is always more than 1.
    const next = isHovered ? -look : look
    if (next === card.look) return
    card.look = next
    let name = 'catena-card'
    if (look & EXTERNAL) name += ' catena-external'
    if (isHovered) name += ' catena-hovered'
    if (look & WARNING) name += ' catena-warning'
    if (look & SELECTED) name += ' catena-selected'
    card.className = name
    card.style.setProperty('--kind', theme.kinds[kindOf(look)] ?? '')
  }

  #write(card: Card): void {
    const { graph, texts } = this
    const first = graph.firstRow[card.node]!
    const count = graph.rowCount[card.node]!
    const rows = card.children
    for (let index = 0; index < count; index++) {
      let row = rows[index] as HTMLElement | undefined
      if (!row) {
        row = document.createElement('div')
        row.append(document.createElement('span'), document.createElement('span'))
        card.append(row)
      }
      const border =
        graph.row[(first + index) * 2 + 1]! & DIVIDED ? '1px solid var(--catena-border)' : ''
      if (row.style.borderTop !== border) row.style.borderTop = border
      const label = texts.label(first + index)
      const detail = texts.detail(first + index)
      if (row.firstChild!.textContent !== label) row.firstChild!.textContent = label
      if (row.lastChild!.textContent !== detail) row.lastChild!.textContent = detail
    }
    while (rows.length > count) card.lastElementChild!.remove()
  }

  /**
   * Draws frames, and cards that have no element. There is one path per color, because thousands of
   * rectangles cost the page and the graphics process several times as much one by one.
   */
  #drawCards(context: CanvasRenderingContext2D, scene: Scene, theme: Theme): void {
    const { box, look } = this.graph
    const { data, count } = scene.visible
    const scale = this.#scale
    const paths: Path2D[] = []
    const add = (
      layer: number,
      color: number,
      x: number,
      y: number,
      width: number,
      height: number,
      corners: number | number[]
    ) => {
      const path = (paths[layer * COLORS + color] ??= new Path2D())
      // Corners that are smaller than a pixel only cost time.
      if (scale > 0.15) path.roundRect(x, y, width, height, corners)
      else path.rect(x, y, width, height)
    }
    for (let at = 0; at < count; at++) {
      const node = data[at]!
      if (this.#cards[node]) continue
      const x = box[node * 4]!
      const y = box[node * 4 + 1]!
      const width = box[node * 4 + 2]!
      const height = box[node * 4 + 3]!
      const bits = look[node * 2]!
      const kind = kindOf(bits)
      const border = bits & SELECTED ? Plain.Accent : bits & WARNING ? Plain.Warning : Plain.Border
      if (bits & FRAME) {
        add(Layer.Inside, kind, x, y, width, height, 12)
        add(Layer.FrameHeader, kind, x, y, width, FRAME_HEADER, TOP)
        const line = border ? Layer.FrameBorder : bits & COLLAPSED ? Layer.Closed : Layer.Dashed
        add(line, border || kind, x + 0.5, y + 0.5, width - 1, height - 1, 12)
        continue
      }
      const above = bits & SELECTED ? ABOVE : 0
      const edge = above ? 2 : 1
      const left = x + edge
      const top = y + edge
      const inside = width - edge * 2
      const header = HEADER - edge * 2
      if (node === scene.hoveredNode && !border) add(Layer.Hovered, kind, x, y, width, height, 8)
      else add(Layer.Card + above, border, x, y, width, height, 8)
      add(Layer.Card + above, Plain.Card, left, top, inside, height - edge * 2, 7)
      add(Layer.Card + above, Plain.Header, left, top, inside, header, TOP)
      add(Layer.Tint + above, kind, left, top, inside, header, TOP)
      add(Layer.Edge + above, kind, left, top, 3, header, 0)
    }
    const { kinds, border, warning, accent, card, header } = theme
    const plain = [border, warning, accent, card, header]
    context.lineWidth = 1
    paths.forEach((path, at) => {
      const layer = (at / COLORS) | 0
      const isLine = layer >= Layer.Dashed && layer <= Layer.FrameBorder
      const isPlain = layer > Layer.Closed && layer % ABOVE < 1
      context.fillStyle = context.strokeStyle =
        (isPlain || layer === Layer.FrameBorder ? plain : kinds)[at % COLORS] ?? ''
      context.globalAlpha = OPACITY[layer]!
      // From far away, nobody can tell dashes from a line.
      context.setLineDash(layer === Layer.Dashed && scale >= ROWS_SCALE ? DASHED : SOLID)
      if (isLine) context.stroke(path)
      else context.fill(path)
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
      if (this.#cards[node]) continue
      const isFrame = graph.hasFlag(node, FRAME)
      // Frames are first in the list.
      if (!isFrame && scale < HEADERS_SCALE) break
      const row = graph.firstRow[node]!
      const label = texts.label(row)
      const detail = texts.detail(row)
      const left = box[node * 4]! + TEXT_INSET
      const room = box[node * 4 + 2]! - TEXT_INSET * 2
      const middle = box[node * 4 + 1]! + (isFrame ? FRAME_HEADER : HEADER) / 2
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
    const { data, count, end: limit } = scene.visible
    // One path per style and strength, because every stroke costs a lot more than its length.
    const paths: Path2D[] = []
    for (let at = count + 2; at < limit; at += 3) {
      const wire = data[at]!
      if (wire === scene.movedWire) continue
      const from = graph.wireFrom(wire)
      const to = graph.wireTo(wire)
      const y0 = graph.pinY(from)
      const y1 = graph.pinY(to)
      const x0 = graph.pinX(from)
      const x1 = graph.pinX(to)
      const reach = wireReach(x1 - x0, y1 - y0)
      const isActive = scene.isActive(wire)
      const path = (paths[graph.wireStyle(wire) * 2 + Number(isActive)] ??= new Path2D())
      path.moveTo(x0, y0)
      if (graph.isBusy(wire) && !isActive) {
        path.lineTo(x0 + STUB, y0)
        path.moveTo(x1 - STUB, y1)
        path.lineTo(x1, y1)
      } else path.bezierCurveTo(x0 + reach, y0, x1 - reach, y1, x1, y1)
    }
    paths.forEach((path, pass) => {
      const style = pass >> 1
      context.strokeStyle = theme.wires[style] ?? ''
      context.globalAlpha = scene.wirePin !== NONE ? 0.2 : pass & 1 ? 1 : 0.7
      context.lineWidth = Math.max(2, 1 / scale) + (pass & 1) / scale
      context.setLineDash(theme.dashed[style] ? [6 / scale, 4 / scale] : SOLID)
      context.stroke(path)
    })
  }

  /** One path for the pins of each type, and one for those that are filled. */
  #collectPins(scene: Scene): Path2D[] {
    const { graph } = this
    const paths: Path2D[] = []
    for (let at = 0; at < scene.visible.count; at++) {
      const node = scene.visible.data[at]!
      const first = leftPin(graph.firstRow[node]!)
      const last = first + graph.rowCount[node]! * 2
      for (let pin = first; pin < last; pin++) {
        const type = graph.pinType(pin)
        if (!type) continue
        const isActive =
          pin === scene.hoveredPin || pin === scene.wireTarget || pin === scene.wirePin
        const isFilled = isActive || graph.firstWire[pin] !== NONE
        const isLegal =
          scene.wirePin !== NONE &&
          isRight(pin) !== isRight(scene.wirePin) &&
          (scene.legalTypes >> type) & 1
        const radius = PART * 4.5 * (isActive ? 1.5 : isLegal ? 1.35 : 1)
        const x = (graph.pinX(pin) * PART) | 0
        const y = (graph.pinY(pin) * PART) | 0
        const left = (x - radius * 0.75) | 0
        const middle = (x + radius * 0.1) | 0
        const height = (radius * 0.9) | 0
        const path = (paths[type * 2 + Number(isFilled)] ??= new Path2D())
        path.moveTo(left, y - height)
        path.lineTo(middle, y - height)
        path.lineTo((x + radius) | 0, y)
        path.lineTo(middle, y + height)
        path.lineTo(left, y + height)
        path.closePath()
      }
    }
    return paths
  }

  #drawPins(scene: Scene, theme: Theme): void {
    const { graph } = this
    const context = this.#overContext
    if (!context) return
    const paths = this.#scale > 0.2 ? this.#collectPins(scene) : []
    // Release the full-resolution foreground bitmap when it has nothing to draw.
    const over = this.#over
    if (!paths.length && !this.#overlay) {
      if (over.width) over.width = 0
      return
    }
    if (over.width !== this.#under.width) over.width = this.#under.width
    if (over.height !== this.#under.height) over.height = this.#under.height
    this.#clear(context)
    context.scale(1 / PART, 1 / PART)
    context.lineWidth = 1.4 * PART
    paths.forEach((path, at) => {
      const color = theme.pins[at >> 1] ?? ''
      const isLegal = scene.wirePin === NONE || (scene.legalTypes >> (at >> 1)) & 1
      context.globalAlpha = isLegal ? 1 : 0.3
      context.fillStyle = at & 1 ? color : theme.card
      context.fill(path)
      context.strokeStyle = color
      context.stroke(path)
    })
    context.scale(PART, PART)
    context.globalAlpha = 1
    if (scene.wirePin !== NONE) {
      const pin = scene.wirePin
      const target = scene.wireTarget
      const x0 = graph.pinX(pin)
      const y0 = graph.pinY(pin)
      const x1 = target === NONE ? scene.wireX : graph.pinX(target)
      const y1 = target === NONE ? scene.wireY : graph.pinY(target)
      // It leaves a pin at the left side to the left.
      const side = isRight(pin) ? 1 : -1
      const reach = side * wireReach(x1 - x0, y1 - y0)
      context.beginPath()
      context.moveTo(x0, y0)
      context.bezierCurveTo(x0 + reach, y0, x1 - reach, y1, x1, y1)
      context.strokeStyle = theme.pins[graph.pinType(pin)]!
      context.lineWidth = 2.5 / this.#scale
      context.stroke()
    }
    if (scene.right > scene.left) {
      context.fillStyle = context.strokeStyle = theme.accent
      context.lineWidth = 1 / this.#scale
      context.beginPath()
      context.rect(scene.left, scene.top, scene.right - scene.left, scene.bottom - scene.top)
      context.globalAlpha = 0.12
      context.fill()
      context.globalAlpha = 0.9
      context.stroke()
    }
  }

  #clear(context: CanvasRenderingContext2D, theme?: Theme): void {
    const density = this.#density
    const { canvas } = context
    context.setTransform(1, 0, 0, 1, 0, 0)
    context.clearRect(0, 0, canvas.width, canvas.height)
    const scale = this.#scale * density
    if (theme) {
      const step = gridStep(this.#scale) * density
      const cell = Math.ceil(step)
      const dots = this.#dots(context, cell, theme.grid)
      if (dots) {
        // The tile has whole pixels, and the steps between the dots do not.
        const a = step / cell
        dots.setTransform({ a, d: a, e: (-this.#x * scale) % step, f: (-this.#y * scale) % step })
        context.fillStyle = dots
        context.fillRect(0, 0, canvas.width, canvas.height)
      }
    }
    context.setTransform(scale, 0, 0, scale, -this.#x * scale, -this.#y * scale)
  }

  #dots(context: CanvasRenderingContext2D, cell: number, color: string) {
    if (cell === this.#dotCell) return this.#dot
    this.#dotCell = cell
    const tile = this.#tile
    tile.width = tile.height = cell
    const inner = tile.getContext('2d')!
    const size = 1.5 * this.#density
    inner.fillStyle = color
    inner.fillRect(0, 0, size, size)
    return (this.#dot = context.createPattern(tile, 'repeat'))
  }
}
