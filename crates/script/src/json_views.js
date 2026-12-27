// Lazy views over a Rust `salp_json::JsonDocument` buffer, for hook inputs.
//
// A port of `openJsonBuffer` (`packages/protocol/src/jsonBuffer.ts`) without
// `TextDecoder`, which QuickJS lacks: Rust passes the source and the decoded
// escaped strings as strings. Objects and arrays are proxies that decode a
// member when it is read; the first write copies that one level into a plain
// target. `__salp_write_json` writes a result back as `JSON.stringify` would,
// copying the source text of every view nothing wrote to. Rust lists the
// literals JavaScript writes differently (`2.50`, `\/`) with what it writes,
// which copies splice in, and the objects it reorders or merges (integer-like
// or duplicate keys); when a copy holds one, the host rewrites the result. Only
// documents without comments inside their root value are opened, so a view's
// source text is always valid JSON.
(() => {
  const KIND_NULL = 0, KIND_TRUE = 1, KIND_FALSE = 2, KIND_NUMBER = 3, KIND_STRING = 4;
  const KIND_OBJECT = 5, KIND_ARRAY = 6, KIND_MISSING = 8;
  const FLAG_ESCAPED = 1, FLAG_FLOAT = 2, FLAG_INCOMPLETE = 4, FLAG_SHADOWED = 8;
  const HEADER_WORDS = 7;
  const INDEXED_MEMBERS = 16;
  const STATE = Symbol('salp.jsonView');

  // Materialize own properties without invoking inherited setters. A custom
  // prototype may be a proxy, so do not ask it whether the key exists.
  const setMember = (out, key, value, custom) => {
    if (custom || key in out) {
      Object.defineProperty(out, key, { __proto__: null, value, enumerable: true, writable: true, configurable: true });
    } else {
      out[key] = value;
    }
  };
  // Check identity without invoking a user proxy's get trap or reading an
  // inherited symbol. Only our own proxies can refer to a source slice.
  const views = new WeakSet();
  const stateOf = (value) => views.has(value) ? value[STATE] : undefined;

  function openDocument(bytes, text, stringsText, literals, literalTexts, literalEnds, objects) {
    const header = new Uint32Array(bytes.buffer, bytes.byteOffset, HEADER_WORDS);
    const nodeCount = header[2], escapeCount = header[3], keyCount = header[6];
    const nodesAt = bytes.byteOffset + HEADER_WORDS * 4;
    const escapesAt = nodesAt + nodeCount * 16;
    const keysAt = escapesAt + escapeCount * 8;
    return {
      nodes: new Uint32Array(bytes.buffer, nodesAt, nodeCount * 4),
      escapes: new Uint32Array(bytes.buffer, escapesAt, escapeCount * 2),
      keys: new Uint32Array(bytes.buffer, keysAt, keyCount),
      keyNames: new Array(keyCount),
      text,
      stringsText,
      // Where JavaScript writes the source differently (`JsRewrites`):
      // literals with their text, and objects it reorders or merges.
      literals,
      literalTexts,
      literalEnds,
      objects,
    };
  }

  // Index of the first id at or after `node` in ascending `ids`.
  function firstFrom(ids, node) {
    let low = 0, high = ids.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (ids[middle] < node) low = middle + 1;
      else high = middle;
    }
    return low;
  }
  const anyIn = (ids, start, end) => {
    const at = firstFrom(ids, start);
    return at < ids.length && ids[at] < end;
  };

  const kindOf = (doc, node) => doc.nodes[node * 4 + 3] & 0xf;
  const flagsOf = (doc, node) => (doc.nodes[node * 4 + 3] >>> 4) & 0xf;
  const countOf = (doc, node) => doc.nodes[node * 4 + 3] >>> 8;
  const subtreeEnd = (doc, node) => {
    const kind = kindOf(doc, node);
    return kind === KIND_OBJECT || kind === KIND_ARRAY ? doc.nodes[node * 4 + 2] : node + 1;
  };

  function stringAt(doc, node) {
    const nodes = doc.nodes, at = node * 4, flags = nodes[at + 3] >>> 4;
    if (flags & FLAG_ESCAPED) {
      const slot = nodes[at + 2] * 2;
      return doc.stringsText.slice(doc.escapes[slot], doc.escapes[slot + 1]);
    }
    const start = nodes[at] + 1;
    const end = flags & FLAG_INCOMPLETE ? nodes[at + 1] : nodes[at + 1] - 1;
    return doc.text.slice(start, end > start ? end : start);
  }

  function keyAt(doc, node) {
    const id = doc.nodes[node * 4 + 3] >>> 8;
    return doc.keyNames[id] ??= stringAt(doc, doc.keys[id]);
  }

  function numberAt(doc, node) {
    const nodes = doc.nodes, at = node * 4, start = nodes[at], end = nodes[at + 1], text = doc.text;
    if ((nodes[at + 3] >>> 4) & FLAG_FLOAT || end - start > 15) return Number(text.slice(start, end));
    let index = start;
    const negative = text.charCodeAt(index) === 45;
    if (negative) index++;
    let value = 0;
    for (; index < end; index++) value = value * 10 + text.charCodeAt(index) - 48;
    return negative ? -value : value;
  }

  function valueAt(scope, node) {
    const doc = scope.doc;
    switch (kindOf(doc, node)) {
      case KIND_NULL:
      case KIND_MISSING: return null;
      case KIND_TRUE: return true;
      case KIND_FALSE: return false;
      case KIND_NUMBER: return numberAt(doc, node);
      case KIND_STRING: return stringAt(doc, node);
      default: {
        const views = (scope.views ??= new Array(doc.nodes.length / 4));
        return views[node] ??=
          kindOf(doc, node) === KIND_OBJECT ? objectView(scope, node) : arrayView(scope, node);
      }
    }
  }

  function memberTable(doc, node) {
    const names = [], values = [];
    let index = countOf(doc, node) > INDEXED_MEMBERS ? new Map() : undefined;
    const end = doc.nodes[node * 4 + 2];
    for (let key = node + 1; key < end;) {
      const value = key + 1;
      const next = subtreeEnd(doc, value);
      if (kindOf(doc, value) !== KIND_MISSING) {
        const name = keyAt(doc, key);
        if ((flagsOf(doc, key) & FLAG_SHADOWED || index?.has(name)) && !index) {
          index = new Map();
          for (let i = 0; i < names.length; i++) index.set(names[i], i);
        }
        const seen = index?.get(name);
        if (seen === undefined) {
          index?.set(name, names.length);
          names.push(name);
          values.push(value);
        } else {
          values[seen] = value;
        }
      }
      key = next;
    }
    // JavaScript lists integer-like keys first, ascending; only an object
    // listed as rewritten can have one.
    if (doc.objects[firstFrom(doc.objects, node)] === node) {
      const order = names.map((_, at) => at);
      const rank = (name) => (isIndexKey(name) ? Number(name) : Infinity);
      order.sort((a, b) => rank(names[a]) - rank(names[b]) || a - b);
      if (order.some((from, at) => from !== at)) {
        const sortedNames = order.map((at) => names[at]);
        const sortedValues = order.map((at) => values[at]);
        if (index) for (let at = 0; at < sortedNames.length; at++) index.set(sortedNames[at], at);
        return { names: sortedNames, values: sortedValues, index };
      }
    }
    return { names, values, index };
  }
  const isIndexKey = (name) => /^(0|[1-9][0-9]{0,9})$/.test(name) && Number(name) < 4294967295;
  const position = (table, name) => table.index ? table.index.get(name) ?? -1 : table.names.indexOf(name);

  // Member accesses through view traps since the host last took the count.
  // A hook that reads many members runs faster on `JSON.parse` output, and
  // the host switches it to that after one such call.
  let trapReads = 0;
  globalThis.__salp_take_view_reads = () => {
    const reads = trapReads;
    trapReads = 0;
    return reads;
  };

  // QuickJS validates every key an `ownKeys` trap returns, against the others
  // too, and enumeration then asks each key's descriptor: a key costs a few reads.
  const enumerated = (keys) => {
    trapReads += keys.length * 4;
    return keys;
  };

  // preventExtensions removes STATE. Never consult another view through the prototype.
  const viewState = (target) => Object.hasOwn(target, STATE) ? target[STATE] : undefined;
  const visibleKeys = (target) => Reflect.ownKeys(target).filter((key) => key !== STATE);
  const table = (state) => state.members ??= memberTable(state.scope.doc, state.node);
  // `owned` answers membership while a hook runs; `touched` asks for a range
  // of node ids, answered from a sorted copy made once after the last write.
  const own = (scope, node) => {
    scope.owned.add(node);
    scope.sorted = undefined;
  };
  const isOwned = (state) =>
    state === undefined || (state.scope.owned.size > 0 && state.scope.owned.has(state.node));

  // A write through the view itself lands on its owned target directly:
  // passing the proxy as receiver would route it back through
  // `defineProperty`, which QuickJS rejects for an array's `length`.
  const setOwned = (target, key, value, receiver, state) =>
    state !== undefined && receiver === state.view
      ? Reflect.set(target, key, value)
      : Reflect.set(target, key, value, receiver);

  function ownObject(target) {
    const state = viewState(target);
    if (isOwned(state)) return;
    const { names, values } = table(state);
    const custom = Object.getPrototypeOf(target) !== Object.prototype;
    for (let i = 0; i < names.length; i++) setMember(target, names[i], valueAt(state.scope, values[i]), custom);
    own(state.scope, state.node);
  }

  // Enumerating asks for every member's descriptor, which through the traps
  // builds a view per member. An object enumerated before anything below it
  // was read is instead filled by one native `JSON.parse` of its source and
  // owned from then on. Once a view below exists, the object stays lazy, so
  // a view the hook still holds keeps writing into it.
  // Views are never dropped, so a found one is remembered.
  function viewsBelow(state) {
    if (state.below) return true;
    const views = state.scope.views;
    if (views === undefined) return false;
    const end = subtreeEnd(state.scope.doc, state.node);
    for (let node = state.node + 1; node < end; node++) {
      if (views[node] !== undefined) return (state.below = true);
    }
    return false;
  }

  function parseInto(target, state) {
    const doc = state.scope.doc, at = state.node * 4;
    const parsed = JSON.parse(doc.text.slice(doc.nodes[at], doc.nodes[at + 1]));
    const custom = Object.getPrototypeOf(target) !== Object.prototype;
    for (const key of Object.keys(parsed)) setMember(target, key, parsed[key], custom);
    own(state.scope, state.node);
  }

  const objectHandler = {
    get(target, key, receiver) {
      trapReads++;
      const state = viewState(target);
      if (key === STATE) return state;
      if (typeof key === 'string' && !isOwned(state)) {
        const members = table(state);
        const at = position(members, key);
        if (at >= 0) return valueAt(state.scope, members.values[at]);
      }
      return Reflect.get(target, key, receiver);
    },
    has(target, key) {
      const state = viewState(target);
      if (typeof key === 'string' && !isOwned(state) && position(table(state), key) >= 0) return true;
      return key !== STATE && Reflect.has(target, key);
    },
    ownKeys(target) {
      const state = viewState(target);
      if (!isOwned(state) && !viewsBelow(state)) parseInto(target, state);
      return enumerated(isOwned(state) ? visibleKeys(target) : table(state).names.slice());
    },
    getOwnPropertyDescriptor(target, key) {
      trapReads++;
      const state = viewState(target);
      if (typeof key === 'string' && !isOwned(state)) {
        const members = table(state);
        const at = position(members, key);
        return at < 0 ? undefined : {
          value: valueAt(state.scope, members.values[at]), writable: true, enumerable: true, configurable: true,
        };
      }
      return key === STATE ? undefined : Reflect.getOwnPropertyDescriptor(target, key);
    },
    set(target, key, value, receiver) {
      const state = viewState(target);
      ownObject(target);
      return setOwned(target, key, value, receiver, state);
    },
    deleteProperty(target, key) { ownObject(target); return Reflect.deleteProperty(target, key); },
    defineProperty(target, key, descriptor) { ownObject(target); return Reflect.defineProperty(target, key, descriptor); },
    preventExtensions(target) {
      ownObject(target);
      delete target[STATE];
      return Reflect.preventExtensions(target);
    },
  };

  function objectView(scope, node) {
    const target = {};
    const view = new Proxy(target, objectHandler);
    target[STATE] = { scope, node, view, members: undefined, below: false };
    views.add(view);
    return view;
  }

  function elements(doc, node) {
    const out = [];
    const end = doc.nodes[node * 4 + 2];
    for (let child = node + 1; child < end; child = subtreeEnd(doc, child)) out.push(child);
    return out;
  }

  function arrayIndex(key, length) {
    if (typeof key !== 'string' || key.length === 0 || key.length > 10) return -1;
    const first = key.charCodeAt(0);
    if (first < 48 || first > 57 || (first === 48 && key.length > 1)) return -1;
    let index = 0;
    for (let i = 0; i < key.length; i++) {
      const code = key.charCodeAt(i);
      if (code < 48 || code > 57) return -1;
      index = index * 10 + code - 48;
    }
    return index < length ? index : -1;
  }

  const child = (state, index) => (state.children ??= elements(state.scope.doc, state.node))[index];

  function ownArray(target) {
    const state = viewState(target);
    if (isOwned(state)) return;
    const custom = Object.getPrototypeOf(target) !== Array.prototype || Object.getPrototypeOf(Array.prototype) !== Object.prototype;
    for (let index = 0; index < state.length; index++) {
      setMember(target, index, valueAt(state.scope, child(state, index)), custom);
    }
    own(state.scope, state.node);
  }

  const arrayHandler = {
    get(target, key, receiver) {
      trapReads++;
      const state = viewState(target);
      if (key === STATE) return state;
      if (!isOwned(state)) {
        const index = arrayIndex(key, state.length);
        if (index >= 0) return valueAt(state.scope, child(state, index));
      }
      return Reflect.get(target, key, receiver);
    },
    has(target, key) {
      const state = viewState(target);
      return (!isOwned(state) && arrayIndex(key, state.length) >= 0) || (key !== STATE && Reflect.has(target, key));
    },
    ownKeys(target) {
      const state = viewState(target);
      if (isOwned(state)) return enumerated(visibleKeys(target));
      const keys = [];
      for (let index = 0; index < state.length; index++) keys.push(String(index));
      keys.push('length');
      return enumerated(keys);
    },
    getOwnPropertyDescriptor(target, key) {
      trapReads++;
      const state = viewState(target);
      if (!isOwned(state)) {
        const index = arrayIndex(key, state.length);
        if (index >= 0) {
          return { value: valueAt(state.scope, child(state, index)), writable: true, enumerable: true, configurable: true };
        }
      }
      return key === STATE ? undefined : Reflect.getOwnPropertyDescriptor(target, key);
    },
    set(target, key, value, receiver) {
      const state = viewState(target);
      ownArray(target);
      return setOwned(target, key, value, receiver, state);
    },
    deleteProperty(target, key) { ownArray(target); return Reflect.deleteProperty(target, key); },
    defineProperty(target, key, descriptor) { ownArray(target); return Reflect.defineProperty(target, key, descriptor); },
    preventExtensions(target) {
      ownArray(target);
      delete target[STATE];
      return Reflect.preventExtensions(target);
    },
  };

  function arrayView(scope, node) {
    const doc = scope.doc;
    const length = countOf(doc, node) < 0xff_ffff ? countOf(doc, node) : elements(doc, node).length;
    const target = new Array(length);
    const view = new Proxy(target, arrayHandler);
    target[STATE] = { scope, node, view, length, children: undefined };
    views.add(view);
    return view;
  }

  // Whether any node in `node`'s subtree was written: the first owned id at
  // or after `node` lies before the subtree's end.
  function touched(scope, node) {
    if (scope.owned.size === 0) return false;
    const sorted = (scope.sorted ??= Uint32Array.from(scope.owned).sort());
    return anyIn(sorted, node, subtreeEnd(scope.doc, node));
  }

  // Whether the last written result copied an object JavaScript reorders or
  // merges; the host then rewrites that result as JavaScript would.
  let copiedObject = false;
  // An unwritten subtree's source, with each literal JavaScript writes
  // differently replaced by what it writes.
  function copySource(doc, node) {
    const nodes = doc.nodes, start = nodes[node * 4], end = nodes[node * 4 + 1];
    const last = subtreeEnd(doc, node);
    if (!copiedObject) copiedObject = anyIn(doc.objects, node, last);
    const literals = doc.literals, ends = doc.literalEnds;
    let at = firstFrom(literals, node);
    if (at >= literals.length || literals[at] >= last) return doc.text.slice(start, end);
    const parts = [];
    let from = start;
    for (; at < literals.length && literals[at] < last; at++) {
      const literal = literals[at];
      parts.push(doc.text.slice(from, nodes[literal * 4]), doc.literalTexts.slice(at > 0 ? ends[at - 1] : 0, ends[at]));
      from = nodes[literal * 4 + 1];
    }
    parts.push(doc.text.slice(from, end));
    return parts.join('');
  }

  globalThis.__salp_open_document = (bytes, text, stringsText, ...rewrites) => {
    const doc = openDocument(bytes, text, stringsText, ...rewrites);
    return doc.nodes.length === 0 ? null : valueAt({ doc, views: undefined, owned: new Set(), sorted: undefined }, 0);
  };

  const write = globalThis.__salp_json_writer(stateOf, touched, copySource);

  // Whether `write` copies `value` from document source: an unwritten view.
  globalThis.__salp_is_copied = (value) => {
    const state = stateOf(value);
    return state !== undefined && !touched(state.scope, state.node);
  };

  // The result's text, and whether the host must rewrite it as JavaScript.
  globalThis.__salp_write_json = (value) => {
    copiedObject = false;
    return [write(value), copiedObject];
  };
})();
