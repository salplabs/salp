/** Build a detached editor part or append it to its parent. */
export function part(name: string, parent?: HTMLElement): HTMLDivElement {
  const node = document.createElement('div')
  node.className = 'salp-code-' + name
  parent?.append(node)
  return node
}
