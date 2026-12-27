// Use one serializer before and after the first document. In particular,
// getters and toJSON methods must see the same calls in both cases.
globalThis.__salp_json_writer = (stateOf = () => undefined, touched, copySource) => {
  // `JSON.stringify(value)`, except that a view nothing wrote to is copied
  // from its source text, and a written view is walked one level at a time so
  // its unwritten children are copied too. Other values are written natively;
  // a view inside one serializes through its traps, as its parsed value would.
  const writing = new Set();
  function write(value, key) {
    const state = stateOf(value);
    if (state === undefined) {
      if (key === '' || value === null || (typeof value !== 'object' && typeof value !== 'function' && typeof value !== 'bigint')) {
        return JSON.stringify(value);
      }
      // A holder gives a nested toJSON its property key. Returning the holder
      // from toJSON keeps a property named "toJSON" from acting on the holder.
      const text = JSON.stringify({ toJSON: () => ({ [key]: value }) });
      return text === '{}' ? undefined : text.slice(JSON.stringify(key).length + 2, -1);
    }
    const toJSON = value.toJSON;
    if (typeof toJSON === 'function') {
      // The native serializer converts the result without calling its own
      // toJSON again, including when a method returns a copy of the view.
      return JSON.stringify({ toJSON: () => Reflect.apply(toJSON, value, [key]) });
    }
    if (!touched(state.scope, state.node)) return copySource(state.scope.doc, state.node);
    if (writing.has(value)) throw new TypeError('circular reference');
    writing.add(value);
    try {
      const parts = [];
      if (Array.isArray(value)) {
        for (let index = 0, length = value.length; index < length; index++) {
          parts.push(write(value[index], String(index)) ?? 'null');
        }
        return '[' + parts.join(',') + ']';
      }
      for (const name of Object.keys(value)) {
        const text = write(value[name], name);
        if (text !== undefined) parts.push(JSON.stringify(name) + ':' + text);
      }
      return '{' + parts.join(',') + '}';
    } finally {
      writing.delete(value);
    }
  }

  return value => {
    try {
      return write(value, '');
    } finally {
      writing.clear();
    }
  };
};
