use std::cell::RefCell;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use js_sys::{Array, Error, Function, Object, Promise, Reflect, Uint8Array};
use wasm_bindgen::closure::Closure;
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_futures::{future_to_promise, JsFuture};

use crate::program::{Program, ProgramHost, ProgramOutput, ProgramValue};

/// Where a worker registers the programs it can run.
const REGISTRY: &str = "__salpPrograms";

fn message(error: JsValue) -> String {
    match error.dyn_into::<Error>() {
        Ok(error) => String::from(error.message()),
        Err(error) => error.as_string().unwrap_or_else(|| format!("{error:?}")),
    }
}

fn to_js(value: ProgramValue) -> JsValue {
    match value {
        ProgramValue::Text(text) => JsValue::from_str(&text),
        ProgramValue::Bytes(bytes) => Uint8Array::from(&*bytes).into(),
    }
}

/// Run the program the worker registered under `program.name`.
pub async fn run_program(
    program: &Program,
    request: &str,
    host: Rc<dyn ProgramHost>,
    cancelled: &Arc<AtomicBool>,
) -> Result<ProgramOutput, String> {
    let run = Reflect::get(&js_sys::global(), &REGISTRY.into())
        .and_then(|registry| Reflect::get(&registry, &program.name.into()))
        .ok()
        .and_then(|run| run.dyn_into::<Function>().ok())
        .ok_or_else(|| format!("this browser host does not provide `{}`", program.name))?;
    let emitted = Rc::new(RefCell::new(Vec::new()));

    let loader = Rc::clone(&host);
    let load =
        Closure::<dyn Fn(String, String) -> Promise>::new(move |what: String, argument: String| {
            let loaded = loader.load(&what, &argument);
            future_to_promise(async move {
                let values = loaded.await.map_err(|error| Error::new(&error))?;
                Ok(values
                    .into_iter()
                    .map(|value| value.map_or(JsValue::UNDEFINED, to_js))
                    .collect::<Array>()
                    .into())
            })
        });
    let call = Closure::<dyn Fn(String, String, String) -> Result<String, JsValue>>::new(
        move |what: String, first: String, second: String| {
            host.call(&what, &first, &second)
                .map_err(|error| Error::new(&error).into())
        },
    );
    let sink = Rc::clone(&emitted);
    let emit = Closure::<dyn Fn(JsValue) -> usize>::new(move |value: JsValue| {
        let value = match value.as_string() {
            Some(text) => ProgramValue::Text(text.into()),
            None => ProgramValue::Bytes(Uint8Array::new(&value).to_vec().into()),
        };
        let mut sink = sink.borrow_mut();
        sink.push(value);
        sink.len() - 1
    });
    let object = Object::new();
    for (name, function) in [
        ("load", load.as_ref()),
        ("call", call.as_ref()),
        ("emit", emit.as_ref()),
    ] {
        Reflect::set(&object, &name.into(), function).map_err(message)?;
    }
    let promise = run
        .call2(&JsValue::UNDEFINED, &request.into(), &object)
        .map_err(message)?;
    let result = JsFuture::from(Promise::resolve(&promise))
        .await
        .map_err(message)?;
    if cancelled.load(Ordering::Acquire) {
        return Err("cancelled".to_owned());
    }
    let emitted = std::mem::take(&mut *emitted.borrow_mut());
    Ok(ProgramOutput {
        result: result
            .as_string()
            .ok_or_else(|| format!("`{}` returned no text", program.name))?,
        emitted,
    })
}
