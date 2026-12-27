/** Identifier text shared by Create Feature, Explorer and the agent. */

/** Text as an identifier part: lowercase, runs of other characters as `_`; empty when nothing is left. */
export function identifierSlug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '_')
    .replace(/^_+|_+$/g, '')
}

const NAMESPACED = /^[a-z0-9_.-]+:[a-z0-9_.-]+$/
const NAMESPACED_PATH = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/

/** `namespace:name` in lowercase letters, digits, `_ . -`; `paths` also allows `/` in the name (structures). */
export function isNamespacedIdentifier(value: string, options: { paths?: boolean } = {}): boolean {
  return (options.paths ? NAMESPACED_PATH : NAMESPACED).test(value)
}
