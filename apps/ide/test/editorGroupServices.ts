import { vi } from 'vitest'
import type { EditorGroupServices } from '../solid/editor/contracts'

export function editorGroupServices(): EditorGroupServices {
  return {
    bind: () => () => {},
    focus: vi.fn(),
    select: vi.fn(),
    tabEvent: vi.fn(),
    pin: vi.fn(),
    close: vi.fn(),
    toggleGroup: vi.fn(),
    split: vi.fn(),
    openMenu: vi.fn(),
    setMenuOpen: vi.fn(),
    runMenu: vi.fn(),
    runAction: vi.fn(),
    search: vi.fn(),
    searchKey: vi.fn(),
    selectControl: vi.fn(),
    rename: vi.fn(),
    feature: vi.fn(),
    getNativePane: () => null,
    subscribeNativePane: () => () => {},
    getCodeState: () => ({ panels: null, error: null }),
    subscribeCode: () => () => {},
    codeMenu: () => [],
    runCodeMenu: vi.fn(),
    codeDetail: () => undefined
  }
}
