//! Script request benchmark entry point for the input invalidation comparison.

#[path = "script_request_performance.rs"]
mod script_request_performance;

fn main() {
    script_request_performance::main();
}
