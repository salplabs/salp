export type ExampleTreeItem = {
  id: string
  label: string
  depth: number
  parent?: string
  children?: readonly ExampleTreeItem[]
  disabled?: boolean
  modified?: boolean
  warnings?: number
}
export const EXAMPLE_TREE: readonly ExampleTreeItem[] = [
  {
    id: 'behavior',
    label: 'Behavior pack',
    depth: 0,
    children: [
      {
        id: 'entities',
        label: 'entities',
        parent: 'behavior',
        depth: 1,
        children: [
          { id: 'firefly', label: 'firefly.json', parent: 'entities', depth: 2, modified: true },
          { id: 'fox', label: 'fox.json', parent: 'entities', depth: 2, warnings: 2 }
        ]
      },
      {
        id: 'scripts',
        label: 'scripts',
        parent: 'behavior',
        depth: 1,
        children: [{ id: 'main', label: 'main.ts', parent: 'scripts', depth: 2 }]
      }
    ]
  },
  {
    id: 'resources',
    label: 'Resource pack',
    depth: 0,
    children: [
      {
        id: 'textures',
        label: 'textures',
        parent: 'resources',
        depth: 1,
        children: [{ id: 'firefly-texture', label: 'firefly.png', parent: 'textures', depth: 2 }]
      }
    ]
  },
  { id: 'generated', label: 'Generated assets', depth: 0, disabled: true },
  { id: 'manifest', label: 'manifest.json', depth: 0 }
]
