#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
use std::cell::RefCell;

#[cfg(feature = "native-quickjs")]
use salp_script::JavaScriptHost;

#[cfg(feature = "native-quickjs")]
thread_local! {
    static JAVASCRIPT_HOST: RefCell<Option<JavaScriptHost>> = const { RefCell::new(None) };
}

#[cfg(feature = "wasm")]
use salp_script::JavaScriptHost;

#[cfg(feature = "wasm")]
thread_local! {
    static JAVASCRIPT_PLUGIN_HOST: RefCell<Option<JavaScriptHost>> = const { RefCell::new(None) };
    static JAVASCRIPT_GENERATOR_HOST: RefCell<Option<JavaScriptHost>> = const { RefCell::new(None) };
}

#[cfg(feature = "native-quickjs")]
pub(crate) fn with_plugin_host<T>(callback: impl FnOnce(&mut JavaScriptHost) -> T) -> T {
    JAVASCRIPT_HOST.with(|slot| {
        let mut slot = slot.borrow_mut();
        callback(slot.get_or_insert_with(JavaScriptHost::default))
    })
}

#[cfg(feature = "wasm")]
pub(crate) fn with_plugin_host<T>(callback: impl FnOnce(&mut JavaScriptHost) -> T) -> T {
    JAVASCRIPT_PLUGIN_HOST.with(|slot| {
        let mut slot = slot.borrow_mut();
        callback(slot.get_or_insert_with(JavaScriptHost::default))
    })
}

#[cfg(feature = "native-quickjs")]
pub(crate) fn with_generator_host<T>(callback: impl FnOnce(&mut JavaScriptHost) -> T) -> T {
    with_plugin_host(callback)
}

#[cfg(feature = "wasm")]
pub(crate) fn with_generator_host<T>(callback: impl FnOnce(&mut JavaScriptHost) -> T) -> T {
    JAVASCRIPT_GENERATOR_HOST.with(|slot| {
        let mut slot = slot.borrow_mut();
        callback(slot.get_or_insert_with(JavaScriptHost::default))
    })
}

/// Drop this thread's script hosts, so the next hook call starts with fresh
/// module state. Speculative evaluation does this before every run: a
/// plugin's module-level state from a superseded run must not leak into the
/// next one, and rejecting a stale result cannot undo it otherwise.
pub fn reset_script_hosts() {
    #[cfg(feature = "native-quickjs")]
    JAVASCRIPT_HOST.with(|slot| drop(slot.borrow_mut().take()));
    #[cfg(feature = "wasm")]
    {
        JAVASCRIPT_PLUGIN_HOST.with(|slot| drop(slot.borrow_mut().take()));
        JAVASCRIPT_GENERATOR_HOST.with(|slot| drop(slot.borrow_mut().take()));
        JavaScriptHost::reset_modules();
    }
}
