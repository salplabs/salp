//! Single integration-test binary for Molang parity and behavior coverage.
//!
//! Keeping these cases in one crate avoids compiling and linking a separate
//! test binary per source file on every `cargo test -p salp_molang`.

#[path = "suite/context.rs"]
mod context;
#[path = "suite/custom_syntax.rs"]
mod custom_syntax;
#[path = "suite/diagnostics_parity.rs"]
mod diagnostics_parity;
#[path = "suite/diagnostics_ts_parity.rs"]
mod diagnostics_ts_parity;
#[path = "suite/embedded_offsets.rs"]
mod embedded_offsets;
#[path = "suite/engine_parity.rs"]
mod engine_parity;
#[path = "suite/evaluation_fixture_parity.rs"]
mod evaluation_fixture_parity;
#[path = "suite/evaluation_gaps.rs"]
mod evaluation_gaps;
#[path = "suite/evaluator_parity.rs"]
mod evaluator_parity;
#[path = "suite/json_host.rs"]
mod json_host;
#[path = "suite/math_behavior.rs"]
mod math_behavior;
#[path = "suite/minifier_parity.rs"]
mod minifier_parity;
#[path = "suite/minifier_ts_parity.rs"]
mod minifier_ts_parity;
#[path = "suite/performance_semantics.rs"]
mod performance_semantics;
#[path = "suite/semantic_tokens.rs"]
mod semantic_tokens;
#[path = "suite/tokenizer_parity.rs"]
mod tokenizer_parity;
#[path = "suite/version_gating.rs"]
mod version_gating;
#[path = "suite/walker_parity.rs"]
mod walker_parity;
