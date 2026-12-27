/** Display text for identifiers and keys, shared by the IDE runtime and editor packages. */

/** `value` matched literally inside a regular expression. */
export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * An identifier or key as title-cased words without its namespace:
 * `demo:mud_pig` reads as `Mud Pig`, `minecraft:behavior.melee_attack` as
 * `Behavior Melee Attack`.
 */
export function readableName(name: string): string {
  return name
    .replace(/^.*:/, '')
    .split(/[_\-\s.]+/)
    .filter(Boolean)
    .map(word => word[0]!.toUpperCase() + word.slice(1))
    .join(' ')
}
