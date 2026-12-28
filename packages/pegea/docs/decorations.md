# Decorations

Decorations are everything an editor shows on top of its text: squiggles, highlights, hints and blocks. Run the demo with `?marks` in its URL to see all of them at once.

You put them into a set once. The set moves with the text until you fill it again:

```ts
const ERROR = defineMark({ paint: paintOf(defineColor('error'), WAVE), place: 'under' })
const problems = new MarkSet()
problems.set(starts, ends, values) // typed arrays, sorted by start; values from markValue(ERROR, index)
const hide = view.showMarks(problems)
```

| To add                                         | Use          |
| ---------------------------------------------- | ------------ |
| Squiggles, outlines and highlights             | `showMarks`  |
| Other text colors, such as semantic ones       | `showColors` |
| Text between characters: hints, color swatches | `showLabels` |
| An element between two lines                   | `addBlock`   |

They look the same whether the GPU or the page draws them.
