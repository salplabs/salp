/** Offset of each line's first character, for looking up many positions in one source. */
export function lineStartsOf(source: string): number[] {
  const starts = [0]
  for (let next = source.indexOf('\n'); next >= 0; next = source.indexOf('\n', next + 1))
    starts.push(next + 1)
  return starts
}
