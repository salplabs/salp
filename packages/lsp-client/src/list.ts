const ROW_HEIGHT = 24
const ROWS_SHOWN = 11
/** Space above the first and below the last row. */
const PADDING = 4
let lastId = 0

/** Fills a row. Its element is reused for other items. */
export type RenderRow = (row: ListRow, index: number) => void

export interface ListRow {
  readonly element: HTMLElement
  readonly icon: HTMLElement
  readonly label: HTMLElement
  readonly detail: HTMLElement
}

/** A list with a selected row, which only has elements for the rows that are visible. */
export class VirtualList {
  readonly element = document.createElement('div')
  selected = 0
  private count = 0
  /** How far it is scrolled. Asking the element would lay out the page. */
  private top = 0
  private readonly spacer = document.createElement('div')
  private readonly rows: ListRow[] = []
  private readonly id = `salp-list-${++lastId}`

  constructor(
    private readonly render: RenderRow,
    private readonly onSelect: (index: number) => void,
    private readonly onPick: (index: number) => void
  ) {
    const { element } = this
    element.className = 'salp-list'
    element.id = this.id
    element.setAttribute('role', 'listbox')
    element.append(this.spacer)
    element.addEventListener(
      'scroll',
      () => {
        // Some browsers scroll beyond the ends for a moment, where there are no rows.
        const end = Math.max(0, this.contentHeight - this.height)
        const top = Math.max(0, Math.min(element.scrollTop, end))
        if (this.top === top) return
        this.top = top
        this.draw()
      },
      { passive: true }
    )
    element.addEventListener('click', event => {
      const y = event.clientY - element.getBoundingClientRect().top + this.top
      const index = Math.floor((y - PADDING) / ROW_HEIGHT)
      if (index >= 0 && index < this.count) this.onPick(index)
    })
  }

  /** The id of the selected row, for `aria-activedescendant`. */
  get selectedId(): string {
    return `${this.id}-${this.selected % this.rows.length}`
  }

  /** Shows other items, from the first one on. */
  reset(count: number): void {
    this.count = count
    this.selected = 0
    this.element.style.height = `${this.height}px`
    this.spacer.style.height = `${this.contentHeight}px`
    this.scrollTo(0)
    this.draw()
  }

  private get height(): number {
    return Math.min(this.count, ROWS_SHOWN) * ROW_HEIGHT + 2 * PADDING
  }

  private get contentHeight(): number {
    return this.count * ROW_HEIGHT + 2 * PADDING
  }

  /** Moves the selection. A single step goes around the ends. */
  move(step: number): void {
    const { count } = this
    const next = this.selected + step
    this.select(
      Math.abs(step) === 1 ? (next + count) % count : Math.max(0, Math.min(count - 1, next))
    )
  }

  movePage(direction: -1 | 1): void {
    this.move(direction * (ROWS_SHOWN - 1))
  }

  private select(index: number): void {
    this.selected = index
    const start = index * ROW_HEIGHT
    const lowest = start + ROW_HEIGHT + 2 * PADDING - this.height
    this.scrollTo(Math.max(lowest, Math.min(start, this.top)))
    this.draw()
    this.onSelect(index)
  }

  private scrollTo(top: number): void {
    if (top === this.top) return
    this.top = top
    this.element.scrollTop = top
  }

  private draw(): void {
    const first = Math.max(0, Math.floor((this.top - PADDING) / ROW_HEIGHT))
    // One more than fits, because the first and the last may both be cut off.
    const last = Math.min(this.count, first + ROWS_SHOWN + 1)
    while (this.rows.length < Math.min(this.count, ROWS_SHOWN + 1)) this.addRow()
    for (const { element } of this.rows) element.hidden = true
    for (let index = first; index < last; index++) {
      const row = this.rows[index % this.rows.length]!
      row.element.hidden = false
      row.element.style.transform = `translateY(${index * ROW_HEIGHT + PADDING}px)`
      row.element.setAttribute('aria-selected', String(index === this.selected))
      this.render(row, index)
    }
  }

  private addRow(): void {
    const create = (name: string, parent: HTMLElement) => {
      const created = document.createElement('div')
      created.className = `salp-list-${name}`
      parent.append(created)
      return created
    }
    const element = create('row', this.element)
    element.id = `${this.id}-${this.rows.length}`
    element.setAttribute('role', 'option')
    this.rows.push({
      element,
      icon: create('icon', element),
      label: create('label', element),
      detail: create('detail', element)
    })
  }
}
