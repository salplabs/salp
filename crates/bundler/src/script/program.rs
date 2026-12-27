//! A bounded projection of pure restricted-module work for one prepare batch.
//! Reads, resolution, graph admission and execution remain outside this owner.
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, Mutex};

use crate::{
    exports::Surface, link, BundleError, CompiledModule, Externals, ModuleAnalysis, ModuleInput,
};
use camino::Utf8Path;
use sha2::{Digest, Sha256};

const MAX_ENTRIES: usize = 256;
const MAX_PAYLOAD_BYTES: usize = 8 * 1024 * 1024;

/// Shares successful pure module stages within one loader preparation batch.
/// The build owner drops this projection before publication. It never retains
/// filesystem answers, executes modules, or owns authoritative project sources.
pub struct RestrictedScriptProgram {
    state: Mutex<State>,
}
struct State {
    values: HashMap<Key, Value>,
    payload_bytes: usize,
    max_entries: usize,
    max_payload_bytes: usize,
    #[cfg(test)]
    hits: [usize; 4],
}
#[derive(Clone, PartialEq, Eq, Hash)]
enum Key {
    Compile {
        path: String,
        /// SHA-256 of the module source; the map key never retains full text.
        source_hash: [u8; 32],
        external: BTreeSet<String>,
    },
    Normalize {
        module: ModuleInput,
        id: usize,
        prefix: String,
    },
    Analyze {
        module: ModuleInput,
        id: usize,
        prefix: String,
        external: Externals,
    },
    Link {
        module: ModuleInput,
        id: usize,
        prefix: String,
        surfaces: BTreeMap<usize, Arc<Surface>>,
        external: Externals,
    },
}
#[derive(Clone)]
enum Value {
    Compile(Arc<CompiledModule>),
    Normalize(link::Module),
    Analyze(ModuleAnalysis),
    Link(link::LinkedModule, BTreeMap<String, String>),
}
impl Default for RestrictedScriptProgram {
    fn default() -> Self {
        Self::with_limits(MAX_ENTRIES, MAX_PAYLOAD_BYTES)
    }
}
impl RestrictedScriptProgram {
    fn with_limits(max_entries: usize, max_payload_bytes: usize) -> Self {
        Self {
            state: Mutex::new(State {
                values: HashMap::new(),
                payload_bytes: 0,
                max_entries,
                max_payload_bytes,
                #[cfg(test)]
                hits: [0; 4],
            }),
        }
    }
    fn memo(
        &self,
        key: Key,
        compute: impl FnOnce() -> Result<Value, BundleError>,
    ) -> Result<Value, BundleError> {
        let cached = self
            .state
            .lock()
            .expect("restricted program poisoned")
            .values
            .get(&key)
            .cloned();
        if let Some(value) = cached {
            #[cfg(test)]
            {
                self.state.lock().unwrap().hits[key.stage()] += 1;
            }
            return Ok(value);
        }
        // Never hold a projection lock through compiler work or a filesystem await.
        // Failed stages are not retained, preserving ordinary diagnostic/retry order.
        let value = compute()?;
        let payload = key.payload_bytes().saturating_add(value.payload_bytes());
        let mut state = self.state.lock().expect("restricted program poisoned");
        if !state.values.contains_key(&key)
            && state.values.len() < state.max_entries
            && state.payload_bytes.saturating_add(payload) <= state.max_payload_bytes
        {
            state.payload_bytes += payload;
            state.values.insert(key, value.clone());
        }
        Ok(value)
    }
    pub(crate) fn compile(
        &self,
        path: &Utf8Path,
        source: &str,
        external: &BTreeSet<String>,
    ) -> Result<Arc<CompiledModule>, BundleError> {
        let key = Key::Compile {
            path: path.to_string(),
            source_hash: Sha256::digest(source.as_bytes()).into(),
            external: external.clone(),
        };
        match self.memo(key, || {
            // Compute always uses the live source; the hash is only for lookup.
            super::compile_restricted(path, source, external).map(|m| Value::Compile(Arc::new(m)))
        })? {
            Value::Compile(value) => Ok(value),
            _ => unreachable!("compile projection kind"),
        }
    }
    pub(crate) fn normalize(
        &self,
        module: &link::Module,
        id: usize,
        prefix: &str,
        compute: impl FnOnce() -> link::Module,
    ) -> Result<link::Module, BundleError> {
        let key = Key::Normalize {
            module: module.clone(),
            id,
            prefix: prefix.into(),
        };
        match self.memo(key, || Ok(Value::Normalize(compute())))? {
            Value::Normalize(value) => Ok(value),
            _ => unreachable!("normalize projection kind"),
        }
    }
    pub(crate) fn analyze(
        &self,
        module: &ModuleInput,
        id: usize,
        prefix: &str,
        external: &Externals,
    ) -> Result<ModuleAnalysis, BundleError> {
        let key = Key::Analyze {
            module: module.clone(),
            id,
            prefix: prefix.into(),
            external: external.clone(),
        };
        match self.memo(key, || {
            crate::LinkQueries::analyze(&crate::DirectLinkQueries, module, id, prefix, external)
                .map(Value::Analyze)
        })? {
            Value::Analyze(value) => Ok(value),
            _ => unreachable!("interface projection kind"),
        }
    }
    pub(crate) fn link(
        &self,
        module: &link::Module,
        id: usize,
        prefix: &str,
        surfaces: &[Arc<Surface>],
        external: &Externals,
    ) -> Result<(link::LinkedModule, BTreeMap<String, String>), BundleError> {
        // Peer bodies and unrelated entry exports cannot affect this module.
        // Exact consumed dependency surfaces retain namespace/ambiguity identity.
        let consumed = module
            .dependencies
            .values()
            .flatten()
            .map(|id| (*id, Arc::clone(&surfaces[*id])))
            .collect();
        let key = Key::Link {
            module: module.clone(),
            id,
            prefix: prefix.into(),
            surfaces: consumed,
            external: external.clone(),
        };
        match self.memo(key, || {
            link::link_isolated(module, id, prefix, |dep| surfaces[dep].as_ref(), external)
                .map(|(body, locals)| Value::Link(body, locals))
        })? {
            Value::Link(body, locals) => Ok((body, locals)),
            _ => unreachable!("body projection kind"),
        }
    }
    #[cfg(test)]
    pub(super) fn stats(&self) -> (usize, usize, [usize; 4]) {
        let state = self.state.lock().unwrap();
        (state.values.len(), state.payload_bytes, state.hits)
    }
}
fn total(values: impl IntoIterator<Item = usize>) -> usize {
    values.into_iter().fold(0usize, usize::saturating_add)
}
fn module_payload(module: &ModuleInput) -> usize {
    total([
        module.path.len(),
        module.code.len(),
        module.map.payload_bytes(),
        module
            .exports
            .as_ref()
            .map_or(0, |summary| summary.payload_bytes()),
        total(module.dependencies.keys().map(String::len)),
    ])
}
fn externals_payload(external: &Externals) -> usize {
    total(external.iter().map(|((source, name), value)| {
        total([
            source.len(),
            name.as_ref().map_or(0, String::len),
            value.len(),
        ])
    }))
}
fn surface_payload(surface: &Surface) -> usize {
    total([
        surface.namespace.len(),
        total(
            surface
                .exports
                .iter()
                .map(|(name, value)| name.len().saturating_add(value.len())),
        ),
        total(surface.ambiguous.iter().map(String::len)),
    ])
}
impl Key {
    #[cfg(test)]
    fn stage(&self) -> usize {
        match self {
            Self::Compile { .. } => 0,
            Self::Normalize { .. } => 1,
            Self::Analyze { .. } => 2,
            Self::Link { .. } => 3,
        }
    }
    fn payload_bytes(&self) -> usize {
        match self {
            Self::Compile {
                path,
                source_hash,
                external,
            } => total([
                path.len(),
                source_hash.len(),
                total(external.iter().map(String::len)),
            ]),
            Self::Normalize { module, prefix, .. } => {
                module_payload(module).saturating_add(prefix.len())
            }
            Self::Analyze {
                module,
                prefix,
                external,
                ..
            } => total([
                module_payload(module),
                prefix.len(),
                externals_payload(external),
            ]),
            Self::Link {
                module,
                prefix,
                surfaces,
                external,
                ..
            } => total([
                module_payload(module),
                prefix.len(),
                total(surfaces.values().map(|s| surface_payload(s))),
                externals_payload(external),
            ]),
        }
    }
}
impl Value {
    fn payload_bytes(&self) -> usize {
        match self {
            Self::Compile(module) => total([
                module.code.len(),
                module.map.payload_bytes(),
                module
                    .exports
                    .as_ref()
                    .map_or(0, |summary| summary.payload_bytes()),
                total(module.dependencies.iter().map(|s| s.len())),
                total(module.dynamic.iter().flatten().map(String::len)),
            ]),
            Self::Normalize(module) => module_payload(module),
            Self::Analyze(analysis) => total([
                analysis.interface.payload_bytes(),
                externals_payload(&analysis.externals),
            ]),
            Self::Link(body, locals) => total([
                body.code.len(),
                body.map.payload_bytes(),
                total(
                    locals
                        .iter()
                        .map(|(name, value)| name.len().saturating_add(value.len())),
                ),
            ]),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn projection_budget_falls_back_without_retaining_failed_or_oversized_stages() {
        let program = RestrictedScriptProgram::with_limits(1, 128);
        let key = || Key::Compile {
            path: "x.js".into(),
            source_hash: Sha256::digest(b"source").into(),
            external: BTreeSet::new(),
        };
        assert!(program
            .memo(key(), || Err(BundleError::Message("failure".into())))
            .is_err());
        assert_eq!(program.stats().0, 0);
        let value = || {
            Value::Compile(Arc::new(CompiledModule {
                code: Arc::from("x".repeat(256)),
                map: crate::maps::SharedSourceMap::default(),
                dependencies: Arc::from([]),
                dynamic: Arc::from([]),
                globs: Arc::from([]),
                glob_error: None,
                has_default_export: false,
                exports: None,
                link_template: None,
                native: false,
                computed: false,
            }))
        };
        assert!(program.memo(key(), || Ok(value())).is_ok());
        assert_eq!(program.stats().0, 0);
        let program = RestrictedScriptProgram::with_limits(1, 1024);
        program.memo(key(), || Ok(value())).unwrap();
        let other = Key::Compile {
            path: "other.js".into(),
            source_hash: Sha256::digest(b"source").into(),
            external: BTreeSet::new(),
        };
        program.memo(other, || Ok(value())).unwrap();
        assert_eq!(program.stats().0, 1);
        assert!(program.stats().1 <= 1024);
    }
}
