// Custom components: reusable pieces of a Bedrock file, defined once and
// used by name.
//
// A definition is a JSON file under a `components/` folder of a pack:
//
//   { "$component_definition": {
//       "name": "demo:glowing",
//       "parameters": { "level": 15 },
//       "template": { "minecraft:entity": { "components": {
//         "minecraft:light": { "level": "{{level}}" } } } } } }
//
// A file uses it with a member named `$component:<name>`, anywhere:
//
//   "components": { "$component:demo:glowing": { "level": 10 } }
//
// The use is removed and the template, with `{{parameter}}` replaced (a
// string that is exactly `{{parameter}}` takes the value's own type), is
// merged into the file's root: objects merge, arrays append, other values are
// replaced. Uses apply in file order. Definitions are not written to the pack.
//
// Salp ships this as an ordinary plugin: the definition files it reads are
// declared in the manifest (`reads`), so Salp orders them before every file
// using them, rebuilds those files when a definition changes, and records the
// definitions as their inputs.

import { dependency, omitFile } from "@salp/build";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Object = { [key: string]: Json };

const PREFIX = "$component:";
const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
const EXACT = /^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/;

function isObject(value: Json): value is Object {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function apply(filePath: string, content: Json, args: string[], _options: unknown): Json {
  if (isObject(content) && "$component_definition" in content) {
    omitFile();
    return content;
  }
  const definitions = new Map<string, { parameters: Object; template: Json }>();
  for (const path of args) {
    const file = dependency(path);
    if (!isObject(file) || !isObject(file.$component_definition)) {
      continue;
    }
    const definition = file.$component_definition;
    if (typeof definition.name !== "string") {
      throw new Error(`${path}: a component definition needs a "name"`);
    }
    definitions.set(definition.name, {
      parameters: isObject(definition.parameters) ? definition.parameters : {},
      template: definition.template ?? {},
    });
  }
  const uses: { name: string; values: Object }[] = [];
  const stripped = strip(content, uses);
  let out = stripped;
  for (const use of uses) {
    const definition = definitions.get(use.name);
    if (!definition) {
      throw new Error(`${filePath}: unknown component "${use.name}"`);
    }
    const values = new Map<string, Json>(Object.entries({ ...definition.parameters, ...use.values }));
    out = merge(out, substitute(definition.template, values));
  }
  return out;
}

/// `value` without its `$component:` members, collecting them in order.
function strip(value: Json, uses: { name: string; values: Object }[]): Json {
  if (Array.isArray(value)) {
    return value.map((item) => strip(item, uses));
  }
  if (!isObject(value)) {
    return value;
  }
  const out: Object = {};
  for (const key of Object.keys(value)) {
    if (key.startsWith(PREFIX)) {
      const values = value[key];
      uses.push({ name: key.slice(PREFIX.length), values: isObject(values) ? values : {} });
    } else {
      out[key] = strip(value[key], uses);
    }
  }
  return out;
}

function substitute(value: Json, values: Map<string, Json>): Json {
  if (typeof value === "string") {
    const exact = EXACT.exec(value);
    if (exact && values.has(exact[1])) {
      return values.get(exact[1]) as Json;
    }
    return value.replace(PLACEHOLDER, (whole, name: string) => {
      if (!values.has(name)) {
        return whole;
      }
      const item = values.get(name) as Json;
      return typeof item === "string" ? item : JSON.stringify(item);
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => substitute(item, values));
  }
  if (isObject(value)) {
    const out: Object = {};
    for (const key of Object.keys(value)) {
      out[String(substitute(key, values))] = substitute(value[key], values);
    }
    return out;
  }
  return value;
}

function merge(target: Json, source: Json): Json {
  if (isObject(target) && isObject(source)) {
    const out: Object = { ...target };
    for (const key of Object.keys(source)) {
      out[key] = key in out ? merge(out[key], source[key]) : source[key];
    }
    return out;
  }
  if (Array.isArray(target) && Array.isArray(source)) {
    return [...target, ...source];
  }
  return source;
}
