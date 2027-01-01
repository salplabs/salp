type Tool = {
  label: string
  icon: string
  keybind: { key: string; shift?: boolean }
  actionTitle?: string
  actionIcon?: string
  cursor?: 'move' | 'copy'
  brush?: boolean
  paint?: boolean
  ink?: boolean
  pixelPerfect?: boolean
  filled?: boolean
  tolerance?: boolean
  selection?: boolean
  recentColor?: boolean
} & (
  | { gesture: 'shape'; constraint: string }
  | { gesture: 'stroke' | 'fill' | 'gradient' | 'pick' | 'select' | 'move' }
)

const paint = { paint: true, ink: true, recentColor: true }
const shape = { ...paint, gesture: 'shape', brush: true } as const
const select = { gesture: 'select', selection: true } as const

const tools = {
  pencil: {
    ...paint,
    label: 'Pencil',
    icon: 'pencil',
    keybind: { key: 'b' },
    gesture: 'stroke',
    brush: true,
    pixelPerfect: true
  },
  eraser: {
    label: 'Eraser',
    icon: 'eraser',
    keybind: { key: 'e' },
    gesture: 'stroke',
    brush: true,
    paint: true
  },
  bucket: {
    ...paint,
    label: 'Fill',
    icon: 'paint-bucket',
    keybind: { key: 'g' },
    gesture: 'fill',
    tolerance: true
  },
  gradient: {
    label: 'Gradient',
    icon: 'blend',
    keybind: { key: 'g', shift: true },
    gesture: 'gradient',
    recentColor: true
  },
  pick: {
    label: 'Pick color',
    icon: 'pipette',
    keybind: { key: 'i' },
    gesture: 'pick',
    cursor: 'copy'
  },
  line: {
    ...shape,
    label: 'Line',
    icon: 'slash',
    actionIcon: 'i-lucide-minus',
    keybind: { key: 'l' },
    constraint: 'Snap angle'
  },
  rectangle: {
    ...shape,
    label: 'Rectangle',
    icon: 'square',
    keybind: { key: 'u' },
    constraint: 'Square',
    filled: true
  },
  ellipse: {
    ...shape,
    label: 'Ellipse',
    icon: 'circle',
    keybind: { key: 'o' },
    constraint: 'Circle',
    filled: true
  },
  marquee: {
    ...select,
    label: 'Select',
    actionTitle: 'Rectangle select',
    icon: 'square-dashed',
    keybind: { key: 'm' }
  },
  lasso: { ...select, label: 'Lasso', icon: 'lasso', keybind: { key: 'q' } },
  wand: {
    ...select,
    label: 'Magic wand',
    icon: 'wand-sparkles',
    keybind: { key: 'w' },
    tolerance: true
  },
  move: {
    label: 'Move',
    icon: 'move',
    keybind: { key: 'v' },
    gesture: 'move',
    cursor: 'move',
    selection: true
  }
} satisfies Record<string, Tool>

export type ToolId = keyof typeof tools
export const textureTools: Readonly<Record<ToolId, Tool>> = tools

export function isToolId(value: unknown): value is ToolId {
  return typeof value === 'string' && Object.hasOwn(tools, value)
}

export const toolIds = Object.keys(tools).filter(isToolId)
