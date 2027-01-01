import { addStyle, make, mark } from './style'

export interface PickerItem {
  readonly label: string
  /** Shown at the other end, and found by the search as well. */
  readonly detail?: string
  readonly description?: string | null
  readonly value: unknown
}

export interface PickerQuestion {
  readonly label: string
  /** Where the list goes. A sheet at the bottom of a phone doesn't need it. */
  readonly anchor: DOMRect
  readonly isSheet: boolean
  /** The field that somebody types into. A sheet takes it in, and without one, there is another. */
  readonly field?: HTMLTextAreaElement
  /** Says why a text that is none of the items can't be used, or null if it can. */
  checkOther?(text: string): string | null
  choose(item: PickerItem | null, text: string): void
  cancel?(): void
}

const OVERSCAN = 4
const EDGE = 8

/** How well an item fits. Lower is better, and -1 is not at all. */
function rank(label: string, detail: string, query: string): number {
  if (label === query || detail === query) return 0
  if (label.startsWith(query) || detail.startsWith(query)) return 1
  const at = label.indexOf(query)
  const inDetail = detail.indexOf(query)
  if (at < 0 && inDetail < 0) return -1
  return /[\s_:./]/.test(at > 0 ? label[at - 1]! : (detail[inDetail - 1] ?? '')) ? 2 : 3
}

/** A list to choose from. It has elements only for the items that are visible. */
export class Picker {
  readonly element: HTMLElement
  readonly input: HTMLInputElement
  isOpen = false

  private readonly list: HTMLElement
  private readonly sizer: HTMLElement
  private readonly note: HTMLElement
  private readonly pool: HTMLElement[] = []
  private question: PickerQuestion | null = null
  private items: readonly PickerItem[] = []
  private labels: string[] = []
  private details: string[] = []
  private matches: number[] = []
  private index = -1
  private query = ''
  private isTyped = false
  private isMoved = false
  private rowHeight = 28

  constructor(parent: HTMLElement) {
    const owner = parent.ownerDocument
    addStyle(owner)
    this.element = make(owner, 'div', 'form-picker')
    this.element.popover = 'manual'
    this.input = make(owner, 'input')
    this.input.autocomplete = 'off'
    this.input.spellcheck = false
    this.input.setAttribute('role', 'combobox')
    this.list = make(owner, 'div', 'form-picker-list')
    this.list.setAttribute('role', 'listbox')
    this.sizer = make(owner, 'div')
    this.note = make(owner, 'p')
    this.list.append(this.sizer)
    this.element.append(this.input, this.list, this.note)
    parent.append(this.element)

    this.list.addEventListener('scroll', () => this.draw(), { passive: true })
    this.input.addEventListener('input', () => this.search(this.input.value))
    this.input.addEventListener('keydown', event => {
      if (this.onKey(event)) event.preventDefault()
      event.stopPropagation()
    })
    this.input.addEventListener('blur', () => {
      if (this.isOpen && !this.question?.field) this.cancel()
    })
    // The field keeps the focus, and with it the keyboard of a phone.
    this.element.addEventListener('pointerdown', event => {
      if (event.target !== this.input) event.preventDefault()
      event.stopPropagation()
    })
    this.element.addEventListener('mousedown', event => {
      if (event.target !== this.input) event.preventDefault()
    })
    this.list.addEventListener('click', event => {
      const row = (event.target as HTMLElement).closest<HTMLElement>('[role=option]')
      if (!row) return
      this.index = Number(row.dataset.index)
      this.accept()
    })
  }

  open(question: PickerQuestion, items: readonly PickerItem[], query = ''): void {
    this.question = question
    this.isOpen = true
    this.isTyped = !!query
    this.isMoved = false
    const { element, input } = this
    element.classList.toggle('form-sheet', question.isSheet)
    this.rowHeight = question.isSheet ? 46 : 28
    input.hidden = !!question.field
    if (question.isSheet && question.field) {
      // The sheet covers its row.
      element.dataset.label = question.label
      question.field.hidden = false
      element.prepend(question.field)
    } else delete element.dataset.label
    input.value = ''
    input.placeholder = question.label
    input.setAttribute('aria-label', question.label)
    this.list.setAttribute('aria-label', question.label)
    element.showPopover?.()
    this.setItems(items, query)
    if (!question.field) input.focus({ preventScroll: true })
    element.ownerDocument.defaultView?.visualViewport?.addEventListener('resize', this.place)
  }

  /** More items can arrive while the list is open. What is chosen stays chosen. */
  setItems(items: readonly PickerItem[], query = this.query): void {
    const chosen = this.items[this.matches[this.index]!]
    this.items = items
    this.labels = items.map(({ label }) => label.toLowerCase())
    this.details = items.map(({ detail }) => detail?.toLowerCase() ?? '')
    this.find(query, chosen)
  }

  /** Somebody has typed something. */
  search(text: string): void {
    this.isTyped = true
    this.find(text)
  }

  private find(text: string, chosen?: PickerItem): void {
    this.query = text
    const query = text.trim().toLowerCase()
    const { labels, details } = this
    if (!query) this.matches = labels.map((_, index) => index)
    else {
      const ranks = labels.map((label, index) => rank(label, details[index]!, query))
      this.matches = labels.map((_, index) => index).filter(index => ranks[index]! >= 0)
      this.matches.sort((a, b) => ranks[a]! - ranks[b]! || a - b)
    }
    const kept = chosen ? this.matches.findIndex(at => this.items[at] === chosen) : -1
    // A text that can be used as it is wins, until an item fits it.
    const isFree = !!this.question?.checkOther
    this.index = kept >= 0 ? kept : query && this.matches.length && !isFree ? 0 : -1
    if (isFree && query && this.matches.length) {
      const first = this.matches[0]!
      if (labels[first] === query || details[first] === query || !this.question!.field)
        this.index = 0
    }
    if (!this.question?.field && this.index < 0 && this.matches.length) this.index = 0
    this.sizer.style.height = `${this.matches.length * this.rowHeight}px`
    this.list.scrollTop = 0
    this.show()
    this.place()
  }

  /** Points at the current value, as long as nobody has looked for another. */
  point(value: unknown): void {
    if (this.isTyped || this.isMoved) return
    this.index = this.matches.findIndex(at => this.items[at]!.value === value)
    this.show()
  }

  /** Returns whether the key was for the list. */
  onKey(event: KeyboardEvent): boolean {
    if (!this.isOpen) return false
    const last = this.matches.length - 1
    const page = Math.floor(this.list.clientHeight / this.rowHeight) || 1
    switch (event.key) {
      case 'ArrowDown':
        this.index = this.index >= last ? 0 : this.index + 1
        break
      case 'ArrowUp':
        this.index = this.index <= 0 ? last : this.index - 1
        break
      case 'PageDown':
        this.index = Math.min(last, this.index + page)
        break
      case 'PageUp':
        this.index = Math.max(0, this.index - page)
        break
      case 'Enter':
        this.accept()
        return true
      case 'Escape':
        this.cancel()
        return true
      default:
        return false
    }
    this.isMoved = true
    this.show()
    return true
  }

  accept(): void {
    const { question } = this
    if (!question) return
    const item = this.items[this.matches[this.index]!] ?? null
    const text = this.query.trim()
    if (!item) {
      if (!this.isTyped) return this.cancel()
      const problem = question.checkOther ? question.checkOther(text) : 'Choose one of the list.'
      if (problem !== null) {
        this.note.textContent = problem
        return
      }
    }
    this.close()
    question.choose(item, text)
  }

  cancel(): void {
    const { question } = this
    this.close()
    question?.cancel?.()
  }

  close(): void {
    if (!this.isOpen) return
    this.isOpen = false
    this.question?.field?.removeAttribute('aria-activedescendant')
    this.question = null
    this.element.hidePopover?.()
    this.items = []
    this.matches = []
    this.sizer.replaceChildren()
    this.pool.length = 0
    this.element.ownerDocument.defaultView?.visualViewport?.removeEventListener(
      'resize',
      this.place
    )
  }

  dispose(): void {
    this.close()
    this.element.remove()
  }

  private show(): void {
    const { list, rowHeight, index, question } = this
    if (index >= 0) {
      const top = index * rowHeight
      const height = list.clientHeight
      if (top < list.scrollTop) list.scrollTop = top
      else if (top + rowHeight > list.scrollTop + height) list.scrollTop = top + rowHeight - height
    }
    const item = this.items[this.matches[index]!]
    const text = this.query.trim()
    this.note.textContent =
      item?.description ||
      (item || this.matches.length
        ? ''
        : !question?.checkOther
          ? 'Nothing found.'
          : text
            ? (question.checkOther(text) ?? (question.field ? '' : `Press Enter to add “${text}”.`))
            : '')
    // A field on its own row stays when nothing fits, without an empty list below it.
    const hasOwnField = !!question?.field && !question.isSheet
    this.element.hidden = hasOwnField && !this.matches.length && !this.note.textContent
    this.draw()
  }

  private draw(): void {
    const { list, matches, rowHeight, pool, items } = this
    const first = Math.max(0, Math.floor(list.scrollTop / rowHeight) - OVERSCAN)
    const count = Math.ceil((list.clientHeight || 252) / rowHeight) + 2 * OVERSCAN
    while (pool.length < Math.min(count, matches.length)) {
      const row = make(list.ownerDocument, 'div')
      row.setAttribute('role', 'option')
      row.append(make(list.ownerDocument, 'span'), make(list.ownerDocument, 'span'))
      this.sizer.append(row)
      pool.push(row)
    }
    for (let at = 0; at < pool.length; at++) {
      const row = pool[at]!
      // Every element stays with every n-th item, so that scrolling moves few of them.
      const index = first + ((at - (first % pool.length) + pool.length) % pool.length)
      const item = items[matches[index]!]
      row.hidden = !item
      row.style.display = item ? '' : 'none'
      if (!item) continue
      row.id = `form-option-${index}`
      row.dataset.index = String(index)
      row.style.transform = `translateY(${index * rowHeight}px)`
      row.setAttribute('aria-selected', String(index === this.index))
      const [label, detail] = row.children
      label!.textContent = item.label
      detail!.textContent = item.detail ?? ''
    }
    const field = this.question?.field ?? this.input
    mark(field, 'aria-activedescendant', this.index < 0 ? null : `form-option-${this.index}`)
  }

  private readonly place = (): void => {
    const { element, question } = this
    const view = element.ownerDocument.defaultView
    if (!question || !view) return
    const { style } = element
    const visible = view.visualViewport
    const bottom = visible ? visible.offsetTop + visible.height : view.innerHeight
    if (question.isSheet) {
      style.left = style.width = ''
      style.top = `${bottom - element.offsetHeight}px`
      return
    }
    const { anchor } = question
    const width = Math.min(view.innerWidth - 2 * EDGE, Math.max(300, anchor.width))
    const height = element.offsetHeight
    const isBelow = anchor.bottom + height + EDGE <= bottom || anchor.top < bottom - anchor.bottom
    style.width = `${width}px`
    style.left = `${Math.max(EDGE, Math.min(anchor.left, view.innerWidth - width - EDGE))}px`
    style.top = `${isBelow ? anchor.bottom + 2 : Math.max(EDGE, anchor.top - height - 2)}px`
  }
}
