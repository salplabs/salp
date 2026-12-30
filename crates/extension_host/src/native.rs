//! WebAssembly guests on native hosts, compiled to machine code by wasmtime
//! (Cranelift).
//!
//! Guests get bounded memory and can read scoped build inputs. A background ticker
//! advances the engine's epoch, so a running call checks its cancellation
//! flag and time budget every tick instead of hanging the language server.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex, OnceLock};
use std::time::{Duration, Instant};

use wasmtime::{
    Caller, Config, Engine, Func, Instance, Memory, Module, Store, StoreLimits, StoreLimitsBuilder,
    Strategy, TypedFunc, UpdateDeadline,
};

use crate::{ExtensionError, InputReads, MEMORY_LIMIT};

const TICK: Duration = Duration::from_millis(10);
/// How long one editor call (projection, completion, formatting) may run:
/// it answers a keystroke.
const TIME_BUDGET: Duration = Duration::from_secs(5);
/// How long one build or lint call may run: a build hook may do heavy work.
const BUILD_TIME_BUDGET: Duration = Duration::from_secs(60);

fn time_budget(hook: u32) -> Duration {
    use salp_extension::wire::{
        HOOK_COMPLETE, HOOK_FORMAT, HOOK_PROJECT, HOOK_QUICK_FIX, HOOK_SCALAR,
    };
    match hook {
        HOOK_PROJECT | HOOK_SCALAR | HOOK_COMPLETE | HOOK_FORMAT | HOOK_QUICK_FIX => TIME_BUDGET,
        _ => BUILD_TIME_BUDGET,
    }
}

/// Calls running now; the ticker sleeps while there are none.
static ACTIVE: AtomicUsize = AtomicUsize::new(0);
static TICKER: OnceLock<std::thread::Thread> = OnceLock::new();

/// Counts one running call, waking the ticker for it.
struct Ticking;

impl Ticking {
    fn start() -> Self {
        if ACTIVE.fetch_add(1, Ordering::AcqRel) == 0 {
            if let Some(ticker) = TICKER.get() {
                ticker.unpark();
            }
        }
        Self
    }
}

impl Drop for Ticking {
    fn drop(&mut self) {
        ACTIVE.fetch_sub(1, Ordering::AcqRel);
    }
}

/// One engine for every guest, so compiled code and the ticker are shared.
static ENGINE: LazyLock<Engine> = LazyLock::new(|| {
    let mut config = Config::new();
    config
        .strategy(Strategy::Cranelift)
        .epoch_interruption(true);
    Engine::new(&config).expect("wasmtime supports this host")
});

fn engine() -> &'static Engine {
    TICKER.get_or_init(|| {
        std::thread::Builder::new()
            .name("salp-extension-epoch".into())
            .spawn(|| loop {
                // A spurious or early wake only costs one more check.
                if ACTIVE.load(Ordering::Acquire) == 0 {
                    std::thread::park();
                    continue;
                }
                std::thread::sleep(TICK);
                ENGINE.increment_epoch();
            })
            .expect("start the extension epoch ticker")
            .thread()
            .clone()
    });
    &ENGINE
}

/// Identifies the machine code `compile` produces, for the compiled-module cache.
pub(crate) fn compatibility() -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    engine().precompile_compatibility_hash().hash(&mut hasher);
    hasher.finish()
}

pub(crate) fn compile(bytes: &[u8]) -> Result<Module, ExtensionError> {
    Module::new(engine(), bytes).map_err(ExtensionError::failed)
}

/// A module compiled by [`compile`] and serialized, or `None` when it was
/// compiled by another engine configuration.
pub(crate) fn deserialize(bytes: &[u8]) -> Option<Module> {
    // SAFETY: the bytes come from `Module::serialize` on this engine
    // configuration, kept in the user's own cache directory; wasmtime
    // rejects artifacts from another version or configuration.
    unsafe { Module::deserialize(engine(), bytes) }.ok()
}

pub(crate) struct Guest {
    module: Module,
    /// Idle instances. A call takes one, so concurrent calls never share a
    /// guest's memory; a failed or cancelled call drops its instance.
    idle: Mutex<Vec<Running>>,
}

struct State {
    limits: StoreLimits,
    cancelled: Option<Arc<AtomicBool>>,
    deadline: Instant,
    inputs: Option<InputReads>,
}

struct Running {
    store: Store<State>,
    memory: Memory,
    alloc: TypedFunc<u32, u32>,
    call: TypedFunc<(u32, u32, u32), u32>,
}

impl Guest {
    pub(crate) fn new(module: Module) -> Result<Self, ExtensionError> {
        for import in module.imports() {
            if (import.module(), import.name()) != crate::HOST_IMPORT {
                return Err(crate::unknown_import(import.module(), import.name()));
            }
        }
        let guest = Self {
            module,
            idle: Mutex::new(Vec::new()),
        };
        // Check the exports and ABI version once, with the first instance.
        let running = guest.instantiate()?;
        guest.idle.lock().expect("guest pool").push(running);
        Ok(guest)
    }

    fn instantiate(&self) -> Result<Running, ExtensionError> {
        // A start function runs guest code too.
        let _ticking = Ticking::start();
        let state = State {
            limits: StoreLimitsBuilder::new().memory_size(MEMORY_LIMIT).build(),
            cancelled: None,
            inputs: None,
            deadline: Instant::now() + TIME_BUDGET,
        };
        let mut store = Store::new(engine(), state);
        store.limiter(|state| &mut state.limits);
        store.set_epoch_deadline(1);
        store.epoch_deadline_callback(|state| {
            let state = state.data();
            let cancelled = state
                .cancelled
                .as_ref()
                .is_some_and(|flag| flag.load(Ordering::Acquire));
            Ok(if cancelled || Instant::now() > state.deadline {
                UpdateDeadline::Interrupt
            } else {
                UpdateDeadline::Continue(1)
            })
        });
        // A guest has at most one distinct host function. Supply it directly
        // in import order and let Wasmtime check every declared signature.
        let imports = self.module.imports().len();
        let instance = if imports == 0 {
            Instance::new(&mut store, &self.module, &[])
        } else {
            let input = Func::try_wrap(&mut store, read_input).map_err(ExtensionError::failed)?;
            if imports == 1 {
                Instance::new(&mut store, &self.module, &[input.into()])
            } else {
                // WebAssembly allows the same import to appear more than once.
                let mut repeated = Vec::new();
                repeated
                    .try_reserve_exact(imports)
                    .map_err(ExtensionError::failed)?;
                repeated.resize(imports, input.into());
                Instance::new(&mut store, &self.module, &repeated)
            }
        }
        .map_err(|error| ExtensionError::Failed(format!("cannot start the extension: {error}")))?;
        let export = |name: &str| -> ExtensionError {
            ExtensionError::Failed(format!("the extension does not export `{name}`"))
        };
        let version = typed::<(), u32>(&instance, &mut store, "salp_abi_version")
            .ok_or_else(|| export("salp_abi_version"))?
            .call(&mut store, ())
            .map_err(ExtensionError::failed)?;
        if version != salp_extension::wire::ABI_VERSION {
            return Err(ExtensionError::Failed(format!(
                "the extension uses ABI version {version}; this Salp supports {}",
                salp_extension::wire::ABI_VERSION
            )));
        }
        Ok(Running {
            memory: instance
                .get_memory(&mut store, "memory")
                .ok_or_else(|| export("memory"))?,
            alloc: typed(&instance, &mut store, "salp_alloc")
                .ok_or_else(|| export("salp_alloc"))?,
            call: typed(&instance, &mut store, "salp_call").ok_or_else(|| export("salp_call"))?,
            store,
        })
    }

    pub(crate) fn call(
        &self,
        hook: u32,
        request: &[u8],
        cancelled: Option<&Arc<AtomicBool>>,
        inputs: Option<InputReads>,
    ) -> Result<Vec<u8>, ExtensionError> {
        let idle = self.idle.lock().expect("guest pool").pop();
        let mut running = match idle {
            Some(running) => running,
            None => self.instantiate()?,
        };
        running.store.data_mut().inputs = inputs;
        let response = running.call(hook, request, cancelled)?;
        running.store.data_mut().inputs = None;
        self.idle.lock().expect("guest pool").push(running);
        Ok(response)
    }
}

fn typed<Params: wasmtime::WasmParams, Results: wasmtime::WasmResults>(
    instance: &Instance,
    store: &mut Store<State>,
    name: &str,
) -> Option<TypedFunc<Params, Results>> {
    instance.get_typed_func(store, name).ok()
}

impl Running {
    fn call(
        &mut self,
        hook: u32,
        request: &[u8],
        cancelled: Option<&Arc<AtomicBool>>,
    ) -> Result<Vec<u8>, ExtensionError> {
        if cancelled.is_some_and(|flag| flag.load(Ordering::Acquire)) {
            return Err(ExtensionError::Cancelled);
        }
        let len = u32::try_from(request.len())
            .map_err(|_| ExtensionError::failed("the request is too large"))?;
        let state = self.store.data_mut();
        state.cancelled = cancelled.cloned();
        state.deadline = Instant::now() + time_budget(hook);
        let _ticking = Ticking::start();
        let failed = |store: &Store<State>, error: wasmtime::Error| {
            let cancelled = store
                .data()
                .cancelled
                .as_ref()
                .is_some_and(|flag| flag.load(Ordering::Acquire));
            if cancelled {
                ExtensionError::Cancelled
            } else if Instant::now() > store.data().deadline {
                ExtensionError::failed("the extension took too long")
            } else {
                ExtensionError::Failed(format!("the extension failed: {error}"))
            }
        };
        let ptr = self
            .alloc
            .call(&mut self.store, len)
            .map_err(|error| failed(&self.store, error))?;
        self.memory
            .write(&mut self.store, ptr as usize, request)
            .map_err(ExtensionError::failed)?;
        let location = self
            .call
            .call(&mut self.store, (hook, ptr, len))
            .map_err(|error| failed(&self.store, error))?;
        let memory = self.memory.data(&self.store);
        let word = |at: usize| {
            memory
                .get(at..at + 4)
                .map(|bytes| u32::from_le_bytes(bytes.try_into().unwrap()) as usize)
        };
        let location = location as usize;
        word(location)
            .zip(word(location + 4))
            .and_then(|(start, len)| memory.get(start..start.checked_add(len)?))
            .map(<[u8]>::to_vec)
            .ok_or_else(|| ExtensionError::failed("the extension returned an invalid response"))
    }
}

fn read_input(mut caller: Caller<'_, State>, index: u32, ptr: u32, capacity: u32) -> u32 {
    let Some(memory) = caller
        .get_export("memory")
        .and_then(|export| export.into_memory())
    else {
        return 0;
    };
    let (memory, state) = memory.data_and_store_mut(&mut caller);
    let Some(bytes) = state.inputs.as_mut().and_then(|inputs| inputs.bytes(index)) else {
        return 0;
    };
    let Ok(len) = u32::try_from(bytes.len() + 1) else {
        return 0;
    };
    if capacity != 0 {
        let start = ptr as usize;
        let Some(end) = start.checked_add(bytes.len()) else {
            return 0;
        };
        if (capacity as usize) < bytes.len() {
            return 0;
        }
        let Some(dst) = memory.get_mut(start..end) else {
            return 0;
        };
        dst.copy_from_slice(bytes);
    }
    len
}
