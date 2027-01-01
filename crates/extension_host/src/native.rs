//! WebAssembly guests on native hosts, compiled to machine code by wasmtime
//! (Cranelift).
//!
//! Guests get bounded memory and can read scoped build inputs. A background ticker
//! advances the engine's epoch, so a running call checks its cancellation
//! flag and time budget every tick instead of hanging the language server.

use std::ops::Range;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex, OnceLock};
use std::time::{Duration, Instant};

use wasmtime::{
    Caller, Config, Engine, Func, Instance, Memory, Module, Store, StoreLimits, StoreLimitsBuilder,
    Strategy, TypedFunc, UpdateDeadline,
};

use crate::{ExtensionError, InputReads, MEMORY_LIMIT, RETAINED_GROWTH};

const TICK: Duration = Duration::from_millis(10);
/// How long one editor call (projection, completion, formatting) may run:
/// it answers a keystroke.
const TIME_BUDGET: Duration = Duration::from_secs(5);
/// How long one build or lint call may run: a build hook may do heavy work.
const BUILD_TIME_BUDGET: Duration = Duration::from_secs(60);
/// How many functions a guest's table may hold: those a program calls through
/// pointers. The YAML extension has 48, and Salp's whole web engine 7,000.
const TABLE_LIMIT: usize = 64 * 1024;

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
        .epoch_interruption(true)
        // Only system unwinders read these tables: traps and backtraces walk
        // frame pointers. Windows requires them as part of its ABI.
        .native_unwind_info(cfg!(windows));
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
    crate::refuse_component(bytes)?;
    Module::new(engine(), bytes).map_err(|error| {
        // The outer errors only say which step failed.
        let reason = error.root_cause();
        ExtensionError::Failed(format!("Salp can't run this module: {reason}"))
    })
}

/// A module compiled by [`compile`] and serialized, or `None` when it was
/// compiled by another engine configuration.
pub(crate) fn deserialize(bytes: &[u8]) -> Option<Module> {
    // SAFETY: the bytes come from `Module::serialize` on this engine
    // configuration, kept in the user's own cache directory, whose checksum
    // the caller compared; wasmtime rejects artifacts from another version or
    // configuration.
    unsafe { Module::deserialize(engine(), bytes) }.ok()
}

pub(crate) struct Guest {
    module: Module,
    pool: Mutex<Pool>,
}

/// Instances between calls. A call takes one, so concurrent calls never share
/// a guest's memory; a failed or cancelled call drops its instance.
#[derive(Default)]
struct Pool {
    idle: Vec<Running>,
    /// Calls that hold a [`Lease`].
    active: usize,
}

/// One call's use of the pool. Dropping it keeps `returned` for later calls.
/// Once no call runs, one instance is enough: the rest of a parallel build's
/// instances would hold their memory until the project closes.
struct Lease<'a> {
    pool: &'a Mutex<Pool>,
    returned: Option<Running>,
}

impl<'a> Lease<'a> {
    fn start(pool: &'a Mutex<Pool>) -> (Self, Option<Running>) {
        let mut state = pool.lock().expect("guest pool");
        state.active += 1;
        let idle = state.idle.pop();
        drop(state);
        let lease = Self {
            pool,
            returned: None,
        };
        (lease, idle)
    }
}

impl Drop for Lease<'_> {
    fn drop(&mut self) {
        // Unmapping guest memory happens after the lock is released.
        let _surplus = {
            let mut pool = self.pool.lock().expect("guest pool");
            pool.active -= 1;
            pool.idle.extend(self.returned.take());
            if pool.active == 0 && pool.idle.len() > 1 {
                let last = pool.idle.pop();
                std::mem::replace(&mut pool.idle, last.into_iter().collect())
            } else {
                Vec::new()
            }
        };
    }
}

struct State {
    limits: StoreLimits,
    cancelled: Option<Arc<AtomicBool>>,
    deadline: Instant,
    inputs: Option<InputReads>,
    /// The exported memory, once the guest has started.
    memory: Option<Memory>,
}

struct Running {
    store: Store<State>,
    memory: Memory,
    /// Bytes of memory after starting, before any call.
    initial_memory: usize,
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
            pool: Mutex::default(),
        };
        // Check the exports and ABI version once, with the first instance.
        let running = guest.instantiate()?;
        guest.pool.lock().expect("guest pool").idle.push(running);
        Ok(guest)
    }

    fn instantiate(&self) -> Result<Running, ExtensionError> {
        // A start function runs guest code too.
        let _ticking = Ticking::start();
        let state = State {
            // The sizes are per memory and per table, so their number counts too.
            // Compilers for `wasm32-unknown-unknown` give a guest one of each.
            limits: StoreLimitsBuilder::new()
                .memories(1)
                .memory_size(MEMORY_LIMIT)
                .tables(1)
                .table_elements(TABLE_LIMIT)
                .build(),
            cancelled: None,
            inputs: None,
            memory: None,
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
        let memory = instance
            .get_memory(&mut store, "memory")
            .ok_or_else(|| export("memory"))?;
        store.data_mut().memory = Some(memory);
        Ok(Running {
            memory,
            initial_memory: memory.data_size(&store),
            alloc: typed(&instance, &mut store, "salp_alloc")
                .ok_or_else(|| export("salp_alloc"))?,
            call: typed(&instance, &mut store, "salp_call").ok_or_else(|| export("salp_call"))?,
            store,
        })
    }

    /// Calls a hook and lends its response to `receive`, straight from the
    /// guest's memory.
    pub(crate) fn call(
        &self,
        hook: u32,
        request: &[u8],
        cancelled: Option<&Arc<AtomicBool>>,
        inputs: Option<InputReads>,
        receive: &mut dyn FnMut(&[u8]),
    ) -> Result<(), ExtensionError> {
        // A request that never starts leaves the idle instance alone.
        if cancelled.is_some_and(|flag| flag.load(Ordering::Acquire)) {
            return Err(ExtensionError::Cancelled);
        }
        let (mut lease, idle) = Lease::start(&self.pool);
        let mut running = match idle {
            Some(running) => running,
            None => self.instantiate()?,
        };
        running.store.data_mut().inputs = inputs;
        let response = running.call(hook, request, cancelled)?;
        // Release the host's inputs before decoding builds the result.
        let state = running.store.data_mut();
        state.inputs = None;
        state.cancelled = None;
        receive(&running.memory.data(&running.store)[response]);
        // WebAssembly memory never shrinks. After an unusually large call,
        // starting again is cheaper than keeping that memory.
        if running.memory.data_size(&running.store) - running.initial_memory <= RETAINED_GROWTH {
            lease.returned = Some(running);
        }
        Ok(())
    }

    /// Idle instances and the bytes of memory they hold.
    #[cfg(test)]
    fn retained(&self) -> (usize, usize) {
        let pool = self.pool.lock().expect("guest pool");
        let bytes = |running: &Running| running.memory.data_size(&running.store);
        (pool.idle.len(), pool.idle.iter().map(bytes).sum())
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
    /// Runs a hook and returns where its response lies in the guest's memory.
    fn call(
        &mut self,
        hook: u32,
        request: &[u8],
        cancelled: Option<&Arc<AtomicBool>>,
    ) -> Result<Range<usize>, ExtensionError> {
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
            .and_then(|(start, len)| {
                let range = start..start.checked_add(len)?;
                memory.get(range.clone()).map(|_| range)
            })
            .ok_or_else(|| ExtensionError::failed("the extension returned an invalid response"))
    }
}

fn read_input(mut caller: Caller<'_, State>, index: u32, ptr: u32, capacity: u32) -> u32 {
    let Some(memory) = caller.data().memory else {
        return 0;
    };
    let (memory, state) = memory.data_and_store_mut(&mut caller);
    let Some(inputs) = state.inputs.as_mut() else {
        return 0;
    };
    let Some(bytes) = inputs.bytes(index) else {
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
        inputs.copied();
    }
    len
}

#[cfg(test)]
mod tests {
    use super::*;

    const PAGE: usize = 64 * 1024;

    /// Grows the memory by `hook` pages and returns 0.
    const GROW_MEMORY: [u8; 7] = [
        0x20, 0, 0x40, 0, 0x1a, 0x41, 0, // local.get 0, memory.grow, drop, i32.const 0
    ];
    /// Adds `hook` functions to the table and returns how many it had, or -1.
    const GROW_TABLE: [u8; 7] = [
        0xd0, 0x70, 0x20, 0, 0xfc, 15, 0, // ref.null func, local.get 0, table.grow
    ];

    /// A guest with one page of memory and an empty table, whose calls grow
    /// the memory and answer with the first four request bytes.
    fn growing_guest() -> Guest {
        guest(1, 1, GROW_MEMORY).unwrap()
    }

    /// A guest whose calls run `grow`. They answer with the first four request
    /// bytes if that returns 0, and fail if it returns -1.
    fn guest(memories: u8, tables: u8, grow: [u8; 7]) -> Result<Guest, ExtensionError> {
        let mut wasm = b"\0asm\x01\0\0\0".to_vec();
        let mut section = |id: u8, body: &[u8]| {
            wasm.extend([id, body.len() as u8]);
            wasm.extend(body);
        };
        // () -> i32, (i32) -> i32 and (i32, i32, i32) -> i32.
        section(
            1,
            &[
                3, 0x60, 0, 1, 0x7f, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 3, 0x7f, 0x7f, 0x7f, 1, 0x7f,
            ],
        );
        section(3, &[3, 0, 1, 2]);
        section(
            4,
            &[&[tables][..], &[0x70, 0, 0].repeat(tables.into())].concat(),
        );
        section(
            5,
            &[&[memories][..], &[0, 1].repeat(memories.into())].concat(),
        );
        let mut exports = vec![4];
        for (name, kind, index) in [
            ("memory", 2, 0),
            ("salp_abi_version", 0, 0),
            ("salp_alloc", 0, 1),
            ("salp_call", 0, 2),
        ] {
            exports.push(name.len() as u8);
            exports.extend(name.as_bytes());
            exports.extend([kind, index]);
        }
        section(7, &exports);
        let version = u8::try_from(salp_extension::wire::ABI_VERSION).unwrap();
        assert!(version < 64, "one signed LEB128 byte");
        let mut code = vec![
            3, // Each body: size, no locals, instructions, end.
            4, 0, 0x41, version, 0x0b, // i32.const version
            4, 0, 0x41, 16, 0x0b, // i32.const 16
            9, 0,
        ];
        code.extend(grow);
        code.push(0x0b);
        section(10, &code);
        // The response words at address 0: four bytes at address 16.
        section(11, &[1, 0, 0x41, 0, 0x0b, 8, 16, 0, 0, 0, 4, 0, 0, 0]);
        Guest::new(compile(&wasm).unwrap())
    }

    fn call(guest: &Guest, pages: usize) {
        let mut received = Vec::new();
        guest
            .call(pages as u32, b"echo", None, None, &mut |response| {
                received.extend_from_slice(response);
            })
            .unwrap();
        assert_eq!(received, b"echo");
    }

    #[test]
    fn a_guest_cannot_get_around_the_memory_limit() {
        let grow = |functions: usize| {
            guest(1, 1, GROW_TABLE).unwrap().call(
                functions as u32,
                b"echo",
                None,
                None,
                &mut |_| (),
            )
        };
        assert_eq!(grow(TABLE_LIMIT), Ok(()));
        assert!(grow(TABLE_LIMIT + 1).is_err());
        assert!(guest(2, 1, GROW_MEMORY).is_err());
        assert!(guest(1, 2, GROW_MEMORY).is_err());
    }

    #[test]
    fn an_instance_that_grew_far_is_not_retained() {
        let guest = growing_guest();
        assert_eq!(guest.retained(), (1, PAGE));
        call(&guest, 2);
        assert_eq!(guest.retained(), (1, 3 * PAGE), "small growth is reused");
        call(&guest, RETAINED_GROWTH / PAGE);
        assert_eq!(guest.retained(), (0, 0));
        call(&guest, 0);
        assert_eq!(guest.retained(), (1, PAGE), "the next call starts again");
    }

    #[test]
    fn one_instance_stays_after_overlapping_calls() {
        let guest = growing_guest();
        guest
            .call(0, b"echo", None, None, &mut |_| {
                call(&guest, 0);
                call(&guest, 0);
                assert_eq!(guest.retained().0, 1, "reused while a call runs");
                guest
                    .call(0, b"echo", None, None, &mut |_| call(&guest, 0))
                    .unwrap();
                assert_eq!(guest.retained().0, 2);
            })
            .unwrap();
        assert_eq!(guest.retained(), (1, PAGE));
    }

    #[test]
    fn a_request_cancelled_before_it_starts_keeps_the_idle_instance() {
        let guest = growing_guest();
        let cancelled = Arc::new(AtomicBool::new(true));
        let result = guest.call(0, b"echo", Some(&cancelled), None, &mut |_| {
            panic!("no response")
        });
        assert_eq!(result, Err(ExtensionError::Cancelled));
        assert_eq!(guest.retained(), (1, PAGE));
        // A failed call still drops its instance and its use of the pool.
        assert!(guest
            .call(0, &vec![0; 2 * PAGE], None, None, &mut |_| ())
            .is_err());
        assert_eq!(guest.retained(), (0, 0));
        call(&guest, 0);
        assert_eq!(guest.retained(), (1, PAGE));
    }
}
