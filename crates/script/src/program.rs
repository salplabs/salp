//! A long-running asynchronous program and the host it runs against.
//!
//! Build hooks are synchronous and small, and run in [`crate::JavaScriptHost`].
//! A program is one async function that asks its host for whatever it needs.
//! Natively it runs in a QuickJS realm of its own; in the browser it runs in
//! the worker's realm, which registers it under [`Program::name`].

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

/// An async function `(request, host) => Promise<string>`.
#[derive(Debug)]
pub struct Program {
    /// The key in `globalThis.__salpPrograms` a browser worker registers it at.
    pub(crate) name: &'static str,
    #[cfg(feature = "native-quickjs")]
    pub(crate) module: ProgramModule,
}

#[cfg(feature = "native-quickjs")]
type Declare = for<'js> fn(rquickjs::Ctx<'js>) -> rquickjs::Result<rquickjs::Module<'js>>;

#[cfg(feature = "native-quickjs")]
#[derive(Debug)]
pub(crate) enum ProgramModule {
    Source {
        source: String,
        bytecode: std::sync::OnceLock<Vec<u8>>,
    },
    Embedded(Declare),
}

impl Program {
    /// Keep it for the next run, which then does not parse `source` again.
    #[cfg_attr(not(feature = "native-quickjs"), allow(unused_variables))]
    pub fn new(name: &'static str, source: String) -> Self {
        Self {
            name,
            #[cfg(feature = "native-quickjs")]
            module: ProgramModule::Source {
                source,
                bytecode: std::sync::OnceLock::new(),
            },
        }
    }

    /// Declare an embedded module in each fresh realm. Take a module loader
    /// so the program API never accepts untrusted QuickJS bytecode.
    #[cfg(feature = "native-quickjs")]
    pub fn with_module(name: &'static str, declare: Declare) -> Self {
        Self {
            name,
            module: ProgramModule::Embedded(declare),
        }
    }
}

/// Text or bytes crossing between a program and its host.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProgramValue {
    Text(Arc<str>),
    Bytes(Arc<[u8]>),
}

/// What [`ProgramHost::load`] answers: a value, or `None` where there is none,
/// for each thing asked for.
pub type Loaded = Pin<Box<dyn Future<Output = Result<Vec<Option<ProgramValue>>, String>>>>;

/// What a program can reach. It has no other access to files or services.
pub trait ProgramHost {
    /// `host.load(what, argument)`: a promise for an array of values.
    fn load(&self, what: &str, argument: &str) -> Loaded;

    /// `host.call(what, first, second)`: a pure function of its arguments.
    fn call(&self, what: &str, first: &str, second: &str) -> Result<String, String>;
}

/// What a finished program returned.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct ProgramOutput {
    /// The string its promise resolved to.
    pub result: String,
    /// Every value it passed to `host.emit`, at the index that returned.
    pub emitted: Vec<ProgramValue>,
}
