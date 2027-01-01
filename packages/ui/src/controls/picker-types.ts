import type { JSX } from '@solidjs/web'
import type { OverlayPlacement } from '../overlays/types'
import type { ControlChrome } from './shared'

export type SelectOption = {
  value: string
  label: string
  description?: string
  /** Short trailing context, such as Project or Vanilla; never changes the selected value. */
  meta?: string
  /** Additional searchable identifiers or aliases, without changing visible labels. */
  searchText?: string
  disabled?: boolean
  icon?: JSX.Element
}

export type SelectProps = ControlChrome & {
  options: readonly SelectOption[]
  value: string | null
  onValueChange: (value: string | null) => void
  placeholder?: string
  leading?: JSX.Element
  trailing?: JSX.Element
  loading?: boolean
  loadingLabel?: string
  emptyLabel?: string
  clearable?: boolean
  clearLabel?: string
  /** Accessible name of the separate options toggle. */
  toggleLabel?: string
  onClear?: () => void
  open?: boolean
  onOpenChange?: (open: boolean) => void
  placement?: OverlayPlacement
  renderOption?: (option: SelectOption) => JSX.Element
  viewportRef?: (element: HTMLUListElement) => void
}

export type ComboboxProps = Omit<SelectProps, 'options'> & {
  options: readonly SelectOption[]
  query: string
  onQueryChange: (query: string) => void
  /** The typed text counts without a pick: closing the list keeps it, only Escape drops it. */
  keepTyped?: boolean
  /** Open options on input focus/click. Defaults to true; false retains type-to-open behavior. */
  openOnFocus?: boolean
  /** Server-filtered options bypass local filtering. */
  filter?: 'contains' | 'startsWith' | 'none'
  onCreate?: (query: string) => void
  createLabel?: (query: string) => string
  inputRef?: (element: HTMLInputElement) => void
  /** Fixed-height rows retain the full keyboard collection while bounding mounted option DOM. */
  virtualization?: {
    rowHeight: number
    maxHeight?: number
    overscan?: number
    showDescriptions?: boolean
  }
  onLoadMore?: () => void | Promise<void>
  hasMore?: boolean
  loadMoreThreshold?: number
}
