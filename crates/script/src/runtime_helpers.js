globalThis.__salp_virtual = Object.create(null);
// JSON dependencies arrive as text and are parsed on first use, once per
// call: a hook that never asks for one never pays to parse it.
globalThis.__salp_dependency = (input, path) => {
  const values = input.dependencies;
  if (Object.prototype.hasOwnProperty.call(values, path)) return values[path];
  const texts = input.dependency_texts;
  if (!texts || !Object.prototype.hasOwnProperty.call(texts, path)) return undefined;
  return (values[path] = JSON.parse(texts[path]));
};

// A finalizer returns `{ [path]: content }`; each file joins the virtual
// file result channel without applying a loader or transformer.
globalThis.__salp_finalized = (state, result) => {
  if (
    result === null ||
    typeof result !== 'object' ||
    Array.isArray(result) ||
    result instanceof Uint8Array
  ) {
    throw new TypeError('finalize must return an object of file paths and contents');
  }
  for (const [path, content] of Object.entries(result)) {
    if (typeof content !== 'string' && !(content instanceof Uint8Array)) {
      throw new TypeError('finalize output must be a string or Uint8Array: ' + path);
    }
    state.virtualFiles.push({ path, content });
  }
  return null;
};

// Imports stay stable across calls; hook helpers are active only during a hook,
// while Collection and resolveRelative work during module evaluation too.
(() => {
  const scope = { current: undefined };
  globalThis.__salp_build_scope = scope;
  const api = Object.create(null);
  for (const name of ["dependency", "read", "passthrough", "omitFile", "omitDependency", "createVirtualFile", "setTransformers"]) {
    api[name] = (...args) => {
      const active = scope.current;
      if (!active) throw new Error(`${name} is only available during a build hook`);
      return active[name](...args);
    };
  }
  api.Collection = class Collection {
    constructor() {
      this.__salp_collection = true;
      this.files = new Map();
    }
    add(path, content, transformers = []) {
      this.files.set(String(path), { content, transformers });
    }
    get __files() {
      return Array.from(this.files, ([path, entry]) => ({
        path,
        content: entry.content,
        transformers: entry.transformers || [],
      }));
    }
  };
  api.resolveRelative = function resolveRelative(file, dependency) {
    const parts = String(file).split('/');
    parts.pop();
    for (const part of String(dependency).replaceAll('\\', '/').split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') parts.pop();
      else parts.push(part);
    }
    return parts.join('/');
  };
  globalThis.__salp_virtual["@salplabs/build"] = Object.freeze(api);
  globalThis.__salp_run_build_hook = (services, hook, ...args) => {
    const previous = scope.current;
    scope.current = services;
    try {
      const result = hook(...args);
      return result instanceof Promise ? result : services.finish(result);
    }
    finally { scope.current = previous; }
  };
})();
