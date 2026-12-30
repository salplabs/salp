import { Jsonc } from './sourceEdits'

type AsText<T> = T extends Jsonc ? string : T

type OnText<F> = F extends (file: Jsonc, ...rest: infer Rest) => infer Result
  ? (source: string, ...rest: Rest) => AsText<Result>
  : F

/** An edit of a {@link Jsonc} that takes and gives the text, for tests that compare what is written. */
export const onText = <F extends (file: Jsonc, ...rest: never[]) => unknown>(edit: F) =>
  ((source: string, ...rest: never[]) => {
    const result = edit(new Jsonc(source), ...rest)
    return result instanceof Jsonc ? result.source : result
  }) as OnText<F>

/** The same for all edits of an object. */
export const onTexts = <T extends object>(edits: T) =>
  Object.fromEntries(
    Object.entries(edits).map(([name, edit]) => [
      name,
      typeof edit === 'function' ? onText(edit as never) : edit
    ])
  ) as { [K in keyof T]: OnText<T[K]> }
