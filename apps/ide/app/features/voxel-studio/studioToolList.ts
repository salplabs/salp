export const STUDIO_TOOLS = [
  {
    id: 'select',
    label: 'Select',
    icon: 'i-lucide-box-select',
    key: 'M',
    description:
      'Drag to select a region. Drag the handles to resize. Double-click selects connected blocks.'
  },
  {
    id: 'pencil',
    label: 'Pencil',
    icon: 'i-lucide-pencil',
    key: 'P',
    description:
      'Click to place a block, drag to draw. Right-click removes a block. Shift+click draws a line.'
  },
  {
    id: 'brush',
    label: 'Brush',
    icon: 'i-lucide-paintbrush',
    key: 'B',
    description: 'Paint with a sphere, cube or cylinder. [ and ] change the size.'
  },
  {
    id: 'line',
    label: 'Line',
    icon: 'i-lucide-pen-line',
    key: 'L',
    description: 'Click a start and an end point.'
  },
  {
    id: 'shape',
    label: 'Shape',
    icon: 'i-lucide-shapes',
    key: 'U',
    description: 'Drag a footprint, release, move to set the height, click to build.'
  },
  {
    id: 'fill',
    label: 'Fill',
    icon: 'i-lucide-paint-bucket',
    key: 'G',
    description: 'Replace a connected area of the same block.'
  },
  {
    id: 'extrude',
    label: 'Extrude',
    icon: 'i-lucide-layers-3',
    key: 'X',
    description: 'Drag a surface outward to grow it. Shift+click pushes it in.'
  },
  {
    id: 'pick',
    label: 'Pick block',
    icon: 'i-lucide-pipette',
    key: 'I',
    description: 'Click a block to use it. Middle-click picks with any tool.'
  }
] as const

export type StudioToolId = (typeof STUDIO_TOOLS)[number]['id']

export function isStudioTool(value: unknown): value is StudioToolId {
  return STUDIO_TOOLS.some(tool => tool.id === value)
}

export function needsEditableSource(id: StudioToolId) {
  return id !== 'select' && id !== 'pick'
}

export function studioToolOf(viewState: Record<string, unknown>): StudioToolId {
  const studio = viewState.studio
  return studio && typeof studio === 'object' && 'tool' in studio && isStudioTool(studio.tool)
    ? studio.tool
    : 'pencil'
}
