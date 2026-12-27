//! WebAssembly guests in the browser, run by the browser's own engine.
//!
//! Browser calls are synchronous and cannot be interrupted; cancellation takes
//! effect between calls.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::{cell::RefCell, rc::Rc};

use js_sys::{Function, Object, Reflect, Uint8Array, WebAssembly};
use wasm_bindgen::{closure::Closure, JsCast, JsValue};

use crate::{ExtensionError, InputReads};

static NEXT_ID: AtomicUsize = AtomicUsize::new(0);

thread_local! {
    /// JavaScript values stay on the thread that created them.
    static RUNNING: RefCell<HashMap<usize, Running>> = RefCell::new(HashMap::new());
}

pub(crate) struct Guest {
    id: usize,
    bytes: Arc<[u8]>,
}

struct Running {
    memory: WebAssembly::Memory,
    alloc: Function,
    call: Function,
    inputs: Rc<RefCell<Option<InputReads>>>,
    _read: Closure<dyn FnMut(u32, u32, u32) -> u32>,
}

fn js_error(error: JsValue) -> ExtensionError {
    ExtensionError::Failed(error.dyn_ref::<js_sys::Error>().map_or_else(
        || format!("{error:?}"),
        |error| String::from(error.message()),
    ))
}

impl Guest {
    pub(crate) fn new(bytes: &[u8]) -> Result<Self, ExtensionError> {
        let guest = Self {
            id: NEXT_ID.fetch_add(1, Ordering::Relaxed),
            bytes: Arc::from(bytes),
        };
        let running = guest.instantiate()?;
        RUNNING.with_borrow_mut(|running_guests| running_guests.insert(guest.id, running));
        Ok(guest)
    }

    fn instantiate(&self) -> Result<Running, ExtensionError> {
        let module = WebAssembly::Module::new(&Uint8Array::from(&*self.bytes)).map_err(js_error)?;
        for import in WebAssembly::Module::imports(&module).iter() {
            let field = |key: &str| {
                Reflect::get(&import, &key.into())
                    .ok()
                    .and_then(|value| value.as_string())
                    .unwrap_or_default()
            };
            let (module, name) = (field("module"), field("name"));
            if (module.as_str(), name.as_str()) != crate::HOST_IMPORT {
                return Err(crate::unknown_import(&module, &name));
            }
        }
        let imports = Object::new();
        let salp = Object::new();
        let inputs: Rc<RefCell<Option<InputReads>>> = Rc::default();
        let memory: Rc<RefCell<Option<WebAssembly::Memory>>> = Rc::default();
        let read = {
            let inputs = Rc::clone(&inputs);
            let memory = Rc::clone(&memory);
            Closure::wrap(Box::new(move |index: u32, ptr: u32, capacity: u32| -> u32 {
                let mut inputs = inputs.borrow_mut();
                let Some(bytes) = inputs.as_mut().and_then(|inputs| inputs.bytes(index)) else {
                    return 0;
                };
                let Ok(len) = u32::try_from(bytes.len() + 1) else {
                    return 0;
                };
                if capacity != 0 {
                    let memory = memory.borrow();
                    let Some(memory) = memory.as_ref() else {
                        return 0;
                    };
                    let target = Uint8Array::new(&memory.buffer());
                    let Some(end) = ptr.checked_add(len - 1) else {
                        return 0;
                    };
                    if capacity < len - 1 || end > target.length() {
                        return 0;
                    }
                    target.subarray(ptr, end).copy_from(bytes);
                }
                len
            }) as Box<dyn FnMut(u32, u32, u32) -> u32>)
        };
        Reflect::set(&salp, &"read_input".into(), read.as_ref()).map_err(js_error)?;
        Reflect::set(&imports, &"salp".into(), &salp).map_err(js_error)?;
        let instance = WebAssembly::Instance::new(&module, &imports).map_err(js_error)?;
        let exports = instance.exports();
        let export = |name: &str| {
            Reflect::get(&exports, &name.into())
                .ok()
                .filter(|value| !value.is_undefined())
                .ok_or_else(|| {
                    ExtensionError::Failed(format!("the extension does not export `{name}`"))
                })
        };
        let function = |name: &str| -> Result<Function, ExtensionError> {
            export(name)?
                .dyn_into()
                .map_err(|_| ExtensionError::Failed(format!("`{name}` is not a function")))
        };
        let version = function("salp_abi_version")?
            .call0(&JsValue::UNDEFINED)
            .map_err(js_error)?
            .as_f64()
            .unwrap_or_default() as u32;
        if version != salp_extension::wire::ABI_VERSION {
            return Err(ExtensionError::Failed(format!(
                "the extension uses ABI version {version}; this Salp supports {}",
                salp_extension::wire::ABI_VERSION
            )));
        }
        let guest_memory: WebAssembly::Memory = export("memory")?
            .dyn_into()
            .map_err(|_| ExtensionError::failed("`memory` is not a memory"))?;
        *memory.borrow_mut() = Some(guest_memory.clone());
        Ok(Running {
            inputs,
            _read: read,
            memory: guest_memory,
            alloc: function("salp_alloc")?,
            call: function("salp_call")?,
        })
    }

    pub(crate) fn call(
        &self,
        hook: u32,
        request: &[u8],
        cancelled: Option<&Arc<AtomicBool>>,
        inputs: Option<InputReads>,
    ) -> Result<Vec<u8>, ExtensionError> {
        if cancelled.is_some_and(|flag| flag.load(Ordering::Acquire)) {
            return Err(ExtensionError::Cancelled);
        }
        let running = match RUNNING.with_borrow_mut(|running| running.remove(&self.id)) {
            Some(running) => running,
            None => self.instantiate()?,
        };
        // A failed call drops its instance; the next call starts a new one.
        *running.inputs.borrow_mut() = inputs;
        let response = running.call(hook, request)?;
        *running.inputs.borrow_mut() = None;
        RUNNING.with_borrow_mut(|guests| guests.insert(self.id, running));
        Ok(response)
    }
}

impl Drop for Guest {
    fn drop(&mut self) {
        RUNNING.with_borrow_mut(|running| running.remove(&self.id));
    }
}

impl Running {
    fn call(&self, hook: u32, request: &[u8]) -> Result<Vec<u8>, ExtensionError> {
        let len = u32::try_from(request.len())
            .map_err(|_| ExtensionError::failed("the request is too large"))?;
        let ptr = self
            .alloc
            .call1(&JsValue::UNDEFINED, &len.into())
            .map_err(js_error)?;
        let ptr = wasm_address(ptr)?;
        // The memory's buffer is replaced when the guest grows it.
        let bytes = || Uint8Array::new(&self.memory.buffer());
        memory_range(&bytes(), ptr, len)
            .ok_or_else(|| {
                ExtensionError::failed("the extension returned an invalid request address")
            })?
            .copy_from(request);
        let location = self
            .call
            .call3(&JsValue::UNDEFINED, &hook.into(), &ptr.into(), &len.into())
            .map_err(js_error)?;
        let location = wasm_address(location)?;
        let memory = bytes();
        // A browser cannot stop a running guest, but it can refuse one that
        // grew past the native limit; the failed call drops the instance.
        if memory.length() as usize > crate::MEMORY_LIMIT {
            return Err(ExtensionError::failed(
                "the extension used more than 256 MiB of memory",
            ));
        }
        let invalid_response =
            || ExtensionError::failed("the extension returned an invalid response");
        let mut words = [0u8; 8];
        memory_range(&memory, location, 8)
            .ok_or_else(invalid_response)?
            .copy_to(&mut words);
        let word = |at: usize| u32::from_le_bytes(words[at..at + 4].try_into().unwrap());
        let (start, len) = (word(0), word(4));
        memory_range(&memory, start, len)
            .map(|response| response.to_vec())
            .ok_or_else(invalid_response)
    }
}

// JavaScript exposes Wasm i32 results as signed numbers, and a JS shim may
// already have made them unsigned. Either spelling names the same address.
fn wasm_address(value: JsValue) -> Result<u32, ExtensionError> {
    value
        .as_f64()
        .filter(|value| value.fract() == 0.0 && (-2_147_483_648.0..4_294_967_296.0).contains(value))
        .map(|value| value as i64 as u32)
        .ok_or_else(|| ExtensionError::failed("the extension returned an invalid address"))
}

fn memory_range(memory: &Uint8Array, start: u32, len: u32) -> Option<Uint8Array> {
    let end = start.checked_add(len)?;
    (end <= memory.length()).then(|| memory.subarray(start, end))
}
