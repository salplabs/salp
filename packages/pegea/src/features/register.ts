/** Adds a handler or painter of an extension to those of a view. Returns what removes it again. */
export function register<T>(list: T[], item: T): () => void {
  list.push(item)
  return () => {
    list.splice(list.indexOf(item), 1)
  }
}
