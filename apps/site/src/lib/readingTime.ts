const WORDS_PER_MINUTE = 220

/** How many minutes a post takes to read, from its MDX source. Code counts, imports and tags do not. */
export function readingMinutes(source: string): number {
  const text = source
    .replace(/^(?:import|export)\s.*$/gm, '')
    .replace(/<\/?[A-Za-z][^>]*>/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
  const words = text.match(/[\p{L}\p{N}][\p{L}\p{N}'’.-]*/gu)?.length ?? 0
  return Math.max(1, Math.round(words / WORDS_PER_MINUTE))
}
