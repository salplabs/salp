// `$loop`: expand a template once per item, inside any JSON file.
//
//   "events": {
//     "$loop": {
//       "as": "color",
//       "in": ["red", "blue"],
//       "template": {
//         "demo:paint_{{color}}": { "add": { "component_groups": ["demo:{{color}}"] } }
//       }
//     }
//   }
//
// `in` is a list, a count (`3` is 0, 1, 2) or `{ "from": 1, "to": 3 }`
// (inclusive). In the template, `{{name}}` in keys and strings is replaced by
// the item; a string that is exactly `{{name}}` becomes the item itself, so
// numbers and objects keep their type. `as` defaults to `i`. A `$loop` value
// may be a list of loops. Expansions merge into the object holding `$loop`;
// members written next to it win. Loops nest, and an inner loop sees the
// outer loop's names.
//
// Salp ships this as an ordinary plugin: it runs through the same plugin API
// as project plugins, bound to the built-in `json` format, and only on files
// whose text contains `"$loop"`.

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Names = Map<string, Json>;

const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
const EXACT = /^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/;

export function apply(filePath: string, content: Json): Json {
  return expand(content, new Map(), filePath);
}

function isObject(value: Json): value is { [key: string]: Json } {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value: string, names: Names): string {
  return value.replace(PLACEHOLDER, (whole, name: string) =>
    names.has(name) ? display(names.get(name) as Json) : whole,
  );
}

function display(value: Json): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function substitute(value: Json, names: Names): Json {
  if (typeof value === "string") {
    const exact = EXACT.exec(value);
    if (exact && names.has(exact[1])) {
      return names.get(exact[1]) as Json;
    }
    return text(value, names);
  }
  if (Array.isArray(value)) {
    return value.map((item) => substitute(item, names));
  }
  if (isObject(value)) {
    const out: { [key: string]: Json } = {};
    for (const key of Object.keys(value)) {
      // An inner `$loop` substitutes when it expands, with its own names.
      out[key === "$loop" ? key : text(key, names)] =
        key === "$loop" ? value[key] : substitute(value[key], names);
    }
    return out;
  }
  return value;
}

function items(spec: Json, filePath: string): Json[] {
  if (Array.isArray(spec)) {
    return spec;
  }
  if (typeof spec === "number" && Number.isInteger(spec) && spec >= 0) {
    return Array.from({ length: spec }, (_, index) => index);
  }
  if (isObject(spec) && typeof spec.from === "number" && typeof spec.to === "number") {
    const out: Json[] = [];
    for (let value = spec.from; value <= spec.to; value += 1) {
      out.push(value);
      if (value === spec.to) break;
      if (value + 1 === value) throw new Error(`${filePath}: "$loop" range cannot advance`);
    }
    return out;
  }
  throw new Error(
    `${filePath}: "$loop" needs "in" as a list, a count or { "from", "to" }`,
  );
}

function loops(spec: Json, names: Names, filePath: string, into: { [key: string]: Json }) {
  for (const loop of Array.isArray(spec) ? spec : [spec]) {
    if (!isObject(loop) || !("template" in loop)) {
      throw new Error(`${filePath}: "$loop" needs a "template"`);
    }
    const name = typeof loop.as === "string" ? loop.as : "i";
    for (const item of items(loop.in ?? null, filePath)) {
      const inner = new Map(names);
      inner.set(name, item);
      const expanded = expand(substitute(loop.template, inner), inner, filePath);
      if (!isObject(expanded)) {
        throw new Error(`${filePath}: a "$loop" template must be an object`);
      }
      for (const key of Object.keys(expanded)) {
        into[key] = expanded[key];
      }
    }
  }
}

function expand(value: Json, names: Names, filePath: string): Json {
  if (Array.isArray(value)) {
    return value.map((item) => expand(item, names, filePath));
  }
  if (!isObject(value)) {
    return value;
  }
  const out: { [key: string]: Json } = {};
  if ("$loop" in value) {
    loops(value.$loop, names, filePath, out);
  }
  for (const key of Object.keys(value)) {
    if (key !== "$loop") {
      out[key] = expand(value[key], names, filePath);
    }
  }
  return out;
}
