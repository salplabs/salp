# Decorations

Decorations are squiggles, highlights, hints and blocks shown with the text. The demo shows all of them with `?marks` in the URL.

A `MarkSet` moves with the text until it is set again:

```ts
const ERROR = defineMark({ paint: paintOf(defineColor('error'), WAVE), place: 'under' })
const problems = new MarkSet()
problems.set(starts, ends, values) // typed arrays, sorted by start; values from markValue(ERROR, index)
const hide = view.showMarks(problems)
```

| To add                                                    | Use          |
| --------------------------------------------------------- | ------------ |
| Squiggles, outlines and highlights                        | `showMarks`  |
| Text colors, such as semantic tokens                      | `showColors` |
| Text between characters, such as hints and color swatches | `showLabels` |
| An element between two lines                              | `addBlock`   |

WebGPU and the DOM render them identically.
