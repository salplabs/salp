
// The first viewable document replaces these with the view-aware helpers.
// Keep them installed thereafter because hooks can retain earlier views.
{
  const write = globalThis.__salp_json_writer();
  globalThis.__salp_write_json = value => [write(value), false];
}
globalThis.__salp_take_view_reads = () => 0;
globalThis.__salp_is_copied = () => false;
globalThis.__salp_empty_input = {
  dependencies: Object.create(null),
  finalize: false
};
globalThis.__salp_context_bridge = (() => {
  const bridge = {
    input: globalThis.__salp_empty_input,
    state: { passthrough: false, omitFile: false, omitDependencies: [], transformers: [], virtualFiles: [], reads: [] },
    ctx: null,
    reset(input) {
      bridge.input = input;
      bridge.state.passthrough = false;
      bridge.state.omitFile = false;
      bridge.state.omitDependencies.length = 0;
      bridge.state.transformers.length = 0;
      bridge.state.virtualFiles.length = 0;
      bridge.state.reads.length = 0;
      return bridge.ctx;
    }
  };
  bridge.ctx = {
    dependency: (p) => {
      if (bridge.input.finalize) throw new TypeError("use read() in a finalizer");
      return globalThis.__salp_dependency(bridge.input, p);
    },
    read: (p) => {
      if (!bridge.input.finalize) throw new TypeError("read() is only available in a finalizer");
      bridge.state.reads.push(String(p));
      return globalThis.__salp_dependency(bridge.input, String(p));
    },
    finish: (result) => bridge.input.finalize ? globalThis.__salp_finalized(bridge.state, result) : result,
    passthrough: () => { if (bridge.input.finalize) throw new TypeError("passthrough() is unavailable in a finalizer"); bridge.state.passthrough = true; },
    omitFile: () => { if (bridge.input.finalize) throw new TypeError("omitFile() is unavailable in a finalizer"); bridge.state.omitFile = true; },
    omitDependency: (p) => { if (bridge.input.finalize) throw new TypeError("omitDependency() is unavailable in a finalizer"); bridge.state.omitDependencies.push(String(p)); },
    createVirtualFile: (path, fileContent) => {
      if (!bridge.input.allow_virtual_files) {
        throw new TypeError('createVirtualFile is only available in plugin load hooks');
      }
      if (typeof path !== 'string') {
        throw new TypeError('virtual file path must be a string');
      }
      if (typeof fileContent !== 'string' && !(fileContent instanceof Uint8Array)) {
        throw new TypeError('virtual file content must be a string or Uint8Array');
      }
      bridge.state.virtualFiles.push({ path, content: fileContent });
    },
    setTransformers: (v) => { if (bridge.input.finalize) throw new TypeError("setTransformers() is unavailable in a finalizer");
      bridge.state.transformers.length = 0;
      if (Array.isArray(v)) {
        for (const item of v) bridge.state.transformers.push(String(item));
      }
    }
  };
  return bridge;
})();
