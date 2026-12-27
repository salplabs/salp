use std::cell::RefCell;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use rquickjs::{
    Array, CatchResultExt, CaughtError, Context, Ctx, Exception, Function, IntoJs, Module, Object,
    Persistent, Promise, Runtime, TypedArray, Value, WriteOptions,
};

use crate::program::{Loaded, Program, ProgramHost, ProgramModule, ProgramOutput, ProgramValue};

const MAX_STACK_SIZE: usize = 512 * 1024;
/// Every parsed document of a project is alive at once.
const MAX_MEMORY: usize = 1024 * 1024 * 1024;
/// The Web Crypto limit for one request.
const MAX_RANDOM_BYTES: usize = 65_536;

struct PendingLoad {
    loaded: Loaded,
    resolve: Persistent<Function<'static>>,
    reject: Persistent<Function<'static>>,
}

#[derive(Default)]
struct State {
    pending: Vec<PendingLoad>,
    emitted: Vec<ProgramValue>,
}

/// Run `program` to completion in a new realm. Its host also has
/// `randomBytes(length)` and `decodeText(bytes)`, which browsers have as globals.
pub async fn run_program(
    program: &Program,
    request: &str,
    host: Rc<dyn ProgramHost>,
    cancelled: &Arc<AtomicBool>,
) -> Result<ProgramOutput, String> {
    let runtime = Runtime::new().map_err(|error| error.to_string())?;
    runtime.set_max_stack_size(MAX_STACK_SIZE);
    runtime.set_memory_limit(MAX_MEMORY);
    let flag = Arc::clone(cancelled);
    runtime.set_interrupt_handler(Some(Box::new(move || flag.load(Ordering::Acquire))));
    let context = Context::full(&runtime).map_err(|error| error.to_string())?;
    let state = Rc::new(RefCell::new(State::default()));
    let promise = context.with(|ctx| {
        start(&ctx, program, request, host, &state)
            .catch(&ctx)
            .map_err(|error| describe(&error))
    })?;
    loop {
        let finished = context.with(|ctx| {
            let result = promise
                .clone()
                .restore(&ctx)
                .and_then(|promise| promise.finish::<String>());
            match result.catch(&ctx) {
                Ok(result) => Ok(Some(result)),
                Err(CaughtError::Error(rquickjs::Error::WouldBlock)) => Ok(None),
                Err(error) => Err(describe(&error)),
            }
        })?;
        if let Some(result) = finished {
            let emitted = std::mem::take(&mut state.borrow_mut().emitted);
            return Ok(ProgramOutput { result, emitted });
        }
        let pending = std::mem::take(&mut state.borrow_mut().pending);
        if pending.is_empty() {
            return Err("the program waits for something that never happens".to_owned());
        }
        for load in pending {
            let loaded = load.loaded.await;
            context
                .with(|ctx| match loaded {
                    Ok(values) => {
                        let array = Array::new(ctx.clone())?;
                        for (index, value) in values.into_iter().enumerate() {
                            array.set(index, value)?;
                        }
                        load.resolve.restore(&ctx)?.call::<_, ()>((array,))
                    }
                    Err(message) => load
                        .reject
                        .restore(&ctx)?
                        .call::<_, ()>((Exception::from_message(ctx.clone(), &message)?,)),
                })
                .map_err(|error| error.to_string())?;
        }
    }
}

fn describe(error: &CaughtError<'_>) -> String {
    match error {
        CaughtError::Exception(exception) => {
            exception.message().unwrap_or_else(|| exception.to_string())
        }
        error => crate::javascript_quickjs::caught_message(error),
    }
}

impl<'js> IntoJs<'js> for ProgramValue {
    fn into_js(self, ctx: &Ctx<'js>) -> rquickjs::Result<Value<'js>> {
        match self {
            Self::Text(text) => text.as_ref().into_js(ctx),
            Self::Bytes(bytes) => Ok(TypedArray::new_copy(ctx.clone(), &*bytes)?.into_value()),
        }
    }
}

fn bytes_of<'a>(ctx: &Ctx<'_>, bytes: &'a TypedArray<'_, u8>) -> rquickjs::Result<&'a [u8]> {
    // SAFETY: callers copy out of the view before QuickJS runs again.
    unsafe { bytes.as_bytes() }.ok_or_else(|| Exception::throw_type(ctx, "the buffer is detached"))
}

fn declare<'js>(ctx: &Ctx<'js>, program: &Program) -> rquickjs::Result<Module<'js>> {
    let (source, compiled) = match &program.module {
        ProgramModule::Embedded(load) => return load(ctx.clone()),
        ProgramModule::Source { source, bytecode } => (source, bytecode),
    };
    if let Some(bytecode) = compiled.get() {
        // SAFETY: this process wrote it below, with the same QuickJS.
        return unsafe { Module::load(ctx.clone(), bytecode) };
    }
    let module = Module::declare(ctx.clone(), program.name, source.as_str())?;
    // Keeps names and positions, so that stacks stay the same.
    let bytecode = module.write(WriteOptions::default())?;
    // Another thread may have been faster, with the same result.
    let _ = compiled.set(bytecode);
    Ok(module)
}

fn start<'js>(
    ctx: &Ctx<'js>,
    program: &Program,
    request: &str,
    host: Rc<dyn ProgramHost>,
    state: &Rc<RefCell<State>>,
) -> rquickjs::Result<Persistent<Promise<'static>>> {
    let (module, evaluated) = declare(ctx, program)?.eval()?;
    evaluated.finish::<()>()?;
    let run = module.get::<_, Function>("default")?;

    // The realm owns these closures and `state` owns values of the realm, so
    // they only hold `state` weakly.
    let object = Object::new(ctx.clone())?;
    let loads = Rc::downgrade(state);
    let loader = Rc::clone(&host);
    object.set(
        "load",
        Function::new(
            ctx.clone(),
            move |ctx: Ctx<'js>, what: String, argument: String| {
                let (promise, resolve, reject) = ctx.promise()?;
                if let Some(state) = loads.upgrade() {
                    state.borrow_mut().pending.push(PendingLoad {
                        loaded: loader.load(&what, &argument),
                        resolve: Persistent::save(&ctx, resolve),
                        reject: Persistent::save(&ctx, reject),
                    });
                }
                Ok::<_, rquickjs::Error>(promise)
            },
        )?,
    )?;
    object.set(
        "call",
        Function::new(
            ctx.clone(),
            move |ctx: Ctx<'js>, what: String, first: String, second: String| {
                host.call(&what, &first, &second)
                    .map_err(|message| Exception::throw_message(&ctx, &message))
            },
        )?,
    )?;
    let emits = Rc::downgrade(state);
    object.set(
        "emit",
        Function::new(ctx.clone(), move |ctx: Ctx<'js>, value: Value<'js>| {
            let value = match value.as_string() {
                Some(text) => ProgramValue::Text(text.to_string()?.into()),
                None => {
                    let bytes = value.get::<TypedArray<'js, u8>>()?;
                    ProgramValue::Bytes(bytes_of(&ctx, &bytes)?.into())
                }
            };
            Ok::<_, rquickjs::Error>(emits.upgrade().map_or(0, |state| {
                let emitted = &mut state.borrow_mut().emitted;
                emitted.push(value);
                emitted.len() - 1
            }))
        })?,
    )?;
    object.set(
        "randomBytes",
        Function::new(ctx.clone(), |ctx: Ctx<'js>, length: usize| {
            if length > MAX_RANDOM_BYTES {
                return Err(Exception::throw_range(
                    &ctx,
                    "at most 65,536 random bytes are available at once",
                ));
            }
            let mut bytes = vec![0_u8; length];
            getrandom::fill(&mut bytes)
                .map_err(|error| Exception::throw_message(&ctx, &error.to_string()))?;
            TypedArray::new(ctx, bytes)
        })?,
    )?;
    object.set(
        "decodeText",
        Function::new(ctx.clone(), |ctx: Ctx<'js>, bytes: TypedArray<'js, u8>| {
            Ok::<_, rquickjs::Error>(String::from_utf8_lossy(bytes_of(&ctx, &bytes)?).into_owned())
        })?,
    )?;
    let promise: Promise = run.call((request, object))?;
    Ok(Persistent::save(ctx, promise))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Files;

    impl ProgramHost for Files {
        fn load(&self, what: &str, argument: &str) -> Loaded {
            let (what, argument) = (what.to_owned(), argument.to_owned());
            Box::pin(async move {
                tokio::task::yield_now().await;
                match what.as_str() {
                    "read" => Ok(argument
                        .split(',')
                        .map(|path| match path {
                            "text" => Some(ProgramValue::Text("grüße".into())),
                            "bytes" => Some(ProgramValue::Bytes([1, 2, 255].into())),
                            _ => None,
                        })
                        .collect()),
                    _ => Err(format!("cannot load {what}")),
                }
            })
        }

        fn call(&self, what: &str, first: &str, second: &str) -> Result<String, String> {
            match what {
                "join" => Ok(format!("{first}{second}")),
                _ => Err(format!("cannot call {what}")),
            }
        }
    }

    async fn run(body: &str) -> Result<ProgramOutput, String> {
        run_with(body, false).await
    }

    async fn run_with(body: &str, cancelled: bool) -> Result<ProgramOutput, String> {
        let source = format!("export default async (request, host) => {{ {body} }}");
        let program = Program::new("test", source);
        let cancelled = Arc::new(AtomicBool::new(cancelled));
        let first = run_program(&program, "request", Rc::new(Files), &cancelled).await;
        assert!(
            matches!(&program.module, ProgramModule::Source {bytecode, ..} if bytecode.get().is_some())
        );
        let second = run_program(&program, "request", Rc::new(Files), &cancelled).await;
        assert_eq!(first, second, "bytecode does the same as source");
        first
    }

    #[tokio::test]
    async fn bytecode_keeps_names_and_positions_in_stacks() {
        let output = run("function thrower() {\n throw new Error('no') }\n try { thrower() } catch (error) { return error.stack }")
            .await
            .unwrap();
        assert!(
            output.result.contains("thrower (test:2:"),
            "{}",
            output.result
        );
    }

    #[test]
    fn threads_that_run_a_new_program_at_once_agree() {
        let source = "export default async request => [1, 2].map(n => `${request}${n}`).join()";
        for _ in 0..20 {
            let program = Program::new("test", source.to_owned());
            let start = std::sync::Barrier::new(8);
            let run = || {
                let runtime = tokio::runtime::Builder::new_current_thread().build();
                start.wait();
                (0..3)
                    .map(|_| {
                        runtime.as_ref().unwrap().block_on(run_program(
                            &program,
                            "a",
                            Rc::new(Files),
                            &Arc::default(),
                        ))
                    })
                    .collect::<Vec<_>>()
            };
            std::thread::scope(|scope| {
                let threads: Vec<_> = (0..8).map(|_| scope.spawn(run)).collect();
                for output in threads.into_iter().flat_map(|one| one.join().unwrap()) {
                    assert_eq!(output.unwrap().result, "a1,a2");
                }
            });
        }
    }

    #[tokio::test]
    async fn programs_await_the_host_and_emit_values() {
        let output = run(
            "const [text, bytes, missing] = await host.load('read', 'text,bytes,none');
             host.emit(text);
             const index = host.emit(bytes);
             return host.call('join', request, [index, bytes[2], missing, host.decodeText(new Uint8Array([111, 107]))].join())",
        )
        .await
        .unwrap();
        assert_eq!(output.result, "request1,255,,ok");
        assert_eq!(
            output.emitted,
            [
                ProgramValue::Text("grüße".into()),
                ProgramValue::Bytes([1, 2, 255].into())
            ]
        );
    }

    #[tokio::test]
    async fn host_errors_are_catchable_and_others_end_the_program() {
        let caught = run("const errors = [];
             try { host.call('no', '', '') } catch (error) { errors.push(error.message) }
             await host.load('no', '').catch(error => errors.push(error.message));
             return errors.join()")
        .await
        .unwrap();
        assert_eq!(caught.result, "cannot call no,cannot load no");
        assert_eq!(
            run("throw new Error('broken')").await.unwrap_err(),
            "broken"
        );
        assert!(run("await new Promise(() => {})")
            .await
            .unwrap_err()
            .contains("never happens"));
    }

    #[tokio::test]
    async fn cancelling_stops_a_program_that_never_yields() {
        assert!(run_with("while (true) {}", true).await.is_err());
    }

    #[test]
    fn thrown_values_have_the_same_message_in_every_run() {
        let context = Context::full(&rquickjs::Runtime::new().unwrap()).unwrap();
        for (source, message) in [
            ("throw 'plain'", "plain"),
            ("throw 5", "script threw 5"),
            ("throw undefined", "script threw undefined"),
            ("throw {code: 5}", "script threw {\"code\":5}"),
            ("throw () => 1", "script threw function"),
            ("throw Symbol('x')", "script threw symbol"),
            ("throw {toJSON() { throw 1 }}", "script threw object"),
            ("throw [1]", "script threw [1]"),
        ] {
            context.with(|ctx| {
                let error = ctx.eval::<(), _>(source).catch(&ctx).unwrap_err();
                assert_eq!(describe(&error), message, "{source}");
            });
        }
    }
}
