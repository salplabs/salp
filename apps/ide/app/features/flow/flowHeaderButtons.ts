import { nodeAt, type GraphView } from '@salplabs/catena'
import { FRAME, kindOf, leftPin, NONE } from '@salplabs/catena/graph'
import { FONT_SIZE, MOST_DETAIL, TEXT_INSET } from '@salplabs/catena/scene'
import { COMPONENT, EVENT, STEPS, type FlowDocument, type Point } from '@salplabs/editor-flow'
import { Cell } from '~/shared/cell'
import { isKind, titleOf } from './flowCards'

/** The size of a button in a header, and how far it is from the pin at the right, on the canvas. */
const BUTTON = 20
const BUTTON_INSET = 12
/** Between a button and the texts next to it. */
const BUTTON_GAP = 4
/** CSS pixels that a finger may move during a tap, as in the view. */
const TAP_REACH = 4
const BLANK = '\u00a0'
/** From further away, nobody could hit them. */
const BUTTONS_SCALE = 0.5

/** A button in the header of a card, which adds something to a frame or an event, or edits a component. */
export const buttonOf = (node: number, isEdit: boolean): number => node * 2 + +isEdit

/** What the button of a card does. Components have a pencil, and what has parts has a plus. */
export function buttonKind({ graph }: FlowDocument, node: number): 'add' | 'edit' | null {
  const kind = kindOf(graph.look[node * 2]!)
  if (graph.hasFlag(node, FRAME) || kind === EVENT || kind === STEPS) return 'add'
  return kind === COMPONENT ? 'edit' : null
}

/** The buttons in the headers of cards: which ones are shown, where, and the room they need. */
export class FlowHeaderButtons {
  /** Those on the screen, see {@link buttonOf}. */
  readonly current = new Cell<readonly number[]>([])
  /** Inside of the view, so that the wheel and the pointer do the same above a button. */
  readonly layer = document.createElement('div')
  private readonly elements: { button: number; element: HTMLElement }[] = []
  /** Those of this frame, which are used again so that moving the camera makes no garbage. */
  private readonly shownButtons: number[] = []
  /** Changes when cards could be called something else, for the names of their buttons. */
  private readonly named = new Cell(0)
  /** The button that a finger went down on. */
  private touched = NONE
  private touchedX = 0
  private touchedY = 0
  private readonly ruler = document.createElement('canvas').getContext('2d')
  /** Of frames, by their node. Every frame that is drawn needs them, and measuring makes garbage. */
  private readonly nameWidths: (number | undefined)[] = []
  /** As wide as a button, in the font of the cards. */
  private blanks = ''

  constructor(
    private readonly flow: FlowDocument,
    private readonly view: GraphView,
    private readonly isReadonly: Cell<boolean>,
    private font: string,
    press: (button: number) => void
  ) {
    const { layer } = this
    const { element } = view
    element.addEventListener('pointerdown', () => (this.touched = NONE), { capture: true })
    // The view can put another surface on top of what is there, for example that of the GPU.
    layer.style.cssText = 'position:absolute;left:0;top:0;z-index:1'
    element.append(layer)
    // A click on a button must not move its card. What it opens takes the focus from the canvas.
    layer.addEventListener('pointerdown', event => {
      if (event.pointerType !== 'touch') {
        if (event.button) return
        event.stopPropagation()
        element.focus({ preventScroll: true })
        return
      }
      // A finger can be one of two, so the view hears of it. It then gets the click as well.
      const { target } = event
      const touched = this.elements.find(other => other.element.contains(target as Node))
      this.touched = touched && event.isPrimary ? touched.button : NONE
      this.touchedX = event.clientX
      this.touchedY = event.clientY
    })
    element.addEventListener('click', event => {
      const { touched } = this
      this.touched = NONE
      // A finger that has moved a card or the canvas can still end in a click.
      const way = Math.hypot(event.clientX - this.touchedX, event.clientY - this.touchedY)
      if (touched !== NONE && way < TAP_REACH && !layer.contains(event.target as Node))
        press(touched)
    })
    layer.addEventListener('mousedown', event => event.preventDefault())
    layer.addEventListener('dblclick', event => event.stopPropagation())
  }

  setFont(font: string): void {
    this.font = font
    this.measureAgain()
  }

  readonly measureAgain = (): void => {
    this.nameWidths.length = 0
    this.blanks = ''
    this.rewrite()
  }

  /** The next frame shows or hides the buttons, and moves the texts next to them. */
  rewrite(): void {
    const { graph } = this.flow
    for (let at = 0; at < graph.nodeCount; at++) graph.rewrite(graph.order[at]!)
    this.view.invalidate()
  }

  /** Cards can have other names now. */
  rename(): void {
    this.named.set(this.named.now + 1)
    this.nameWidths.length = 0
  }

  bind(button: number, element: HTMLElement): void {
    this.elements.push({ button, element })
    this.placeOne(button, element)
  }

  release(element: HTMLElement): void {
    const at = this.elements.findIndex(other => other.element === element)
    if (at >= 0) this.elements.splice(at, 1)
  }

  /** Runs in every frame. Solid only hears of buttons that come or go. */
  place(): void {
    const { view, flow, current, shownButtons: shown } = this
    const { scene } = view
    const { data, count } = scene.visible
    shown.length = 0
    if (scene.scale >= BUTTONS_SCALE && !flow.isBroken)
      for (let at = 0; at < count; at++) {
        const node = data[at]!
        const kind = buttonKind(flow, node)
        if (!kind || (kind === 'add' && view.isReadonly)) continue
        if (this.canShow(node)) shown.push(buttonOf(node, kind === 'edit'))
      }
    const { now } = current
    if (shown.length !== now.length || shown.some((button, at) => button !== now[at]))
      current.set(shown.slice())
    for (const { button, element } of this.elements) this.placeOne(button, element)
  }

  private placeOne(button: number, element: HTMLElement): void {
    const { scene } = this.view
    const node = button >> 1
    if (!this.flow.graph.isLive(node)) return
    const x = (this.buttonX(node) - BUTTON / 2 - scene.x) * scene.scale
    const y = (this.buttonY(node) - BUTTON / 2 - scene.y) * scene.scale
    element.style.transform = `translate(${x}px,${y}px) scale(${scene.scale})`
  }

  /** Buttons are above all cards, so those of a card behind another one must go. */
  private canShow(node: number): boolean {
    const { graph } = this.flow
    const top = nodeAt(graph, this.buttonX(node), this.buttonY(node), this.view.scene.visible)
    return top === node && (!graph.hasFlag(node, FRAME) || this.hasRoom(node))
  }

  /**
   * Whether the button of a frame is next to its name. Names are cut off before it, but they grow
   * when they are far away.
   */
  private hasRoom(frame: number): boolean {
    const { flow, view } = this
    const { graph } = flow
    const end = graph.box[frame * 4 + 2]! - BUTTON_INSET - BUTTON
    const known = this.nameWidths[frame]
    const name = known ?? this.measure(flow.label(graph.firstRow[frame]!), 600)
    this.nameWidths[frame] = name
    const shown = Math.min(name, end - TEXT_INSET - BUTTON_GAP)
    return TEXT_INSET + shown * Math.max(1, 0.75 / view.scene.scale) <= end
  }

  /** The middle of the button of a card, on the canvas. */
  private buttonX(node: number): number {
    const { box } = this.flow.graph
    return box[node * 4]! + box[node * 4 + 2]! - BUTTON_INSET - BUTTON / 2
  }

  private buttonY(node: number): number {
    const { graph } = this.flow
    return this.rowY(graph.firstRow[node]!)
  }

  private rowY(row: number): number {
    return this.flow.graph.pinY(leftPin(row))
  }

  /** Where a list opens that belongs to a row, which is below the button in a header. */
  below(row: number): Point {
    const node = this.flow.graph.nodeOfRow(row)
    return { x: this.buttonX(node) - BUTTON / 2, y: this.rowY(row) + BUTTON / 2 + 4 }
  }

  private measure(text: string, weight: number): number {
    const { ruler, font } = this
    if (ruler) ruler.font = `${weight} ${FONT_SIZE}px ${font}`
    // Without a canvas, about as wide as most letters are.
    return ruler?.measureText(text).width ?? text.length * FONT_SIZE * 0.6
  }

  /** What a header says at its right. A button there has blanks below it, which move the text. */
  detail(row: number): string {
    const { flow } = this
    const { graph } = flow
    const text = flow.detail(row)
    const node = graph.nodeOfRow(row)
    if (graph.indexOfRow(row)) return text
    const kind = buttonKind(flow, node)
    if (!kind || (kind === 'add' && this.isReadonly.now)) return text
    const room = BUTTON_INSET + BUTTON + BUTTON_GAP - TEXT_INSET
    this.blanks ||= BLANK.repeat(Math.ceil(room / this.measure(BLANK, 400)))
    if (!text) return this.blanks
    // A text that is cut off by the view would lose the blanks first.
    const most = (graph.box[node * 4 + 2]! - TEXT_INSET * 2) * MOST_DETAIL
    const width = this.measure(text, 400)
    const rest = most - this.measure(this.blanks, 400)
    if (width <= rest) return text + this.blanks
    let kept = Math.floor((text.length * rest) / width)
    while (kept > 0 && this.measure(`${text.slice(0, kept)}…`, 400) > rest) kept--
    return `${text.slice(0, kept)}…${this.blanks}`
  }

  /** What a button does. A new card can have the number of one that is gone, so this can change. */
  actionOf(button: number): string {
    const { value: version } = this.named
    if (button & 1) return 'Edit component'
    if (version >= 0 && isKind(this.flow, button >> 1, STEPS)) return 'Add step'
    return version >= 0 && isKind(this.flow, button >> 1, EVENT) ? 'Add response' : 'Add component'
  }

  /** What a button does and to which card, for those who can't see where it is. */
  labelOf(button: number): string {
    const action = this.actionOf(button)
    const node = button >> 1
    const name = this.flow.graph.isLive(node) ? titleOf(this.flow, node) : ''
    return button & 1 ? `${action} ${name}` : `${action} to ${name}`
  }
}
