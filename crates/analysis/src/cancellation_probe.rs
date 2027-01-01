//! Controlled phase-boundary cancellation, using the real diagnostic pipeline.
use super::*;
use crate::live_database::tests::cancelled_at_check;
use std::hash::{Hash, Hasher};
use std::time::Instant;

fn digest(value: &str) -> String {
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    value.hash(&mut hash);
    format!("{:016x}", hash.finish())
}

#[test]
#[ignore = "manual performance probe; no timing assertions"]
fn measure() {
    let mut components = serde_json::Map::new();
    for index in 0..128 {
        components.insert(
            format!("state_{index}"),
            serde_json::json!({"minecraft:physics":{"has_collision":[]}}),
        );
    }
    let source = serde_json::to_string(&serde_json::json!({
        "format_version":"1.21.0",
        "minecraft:entity":{"description":{"identifier":"demo:cancel"},"component_groups":components,"components":{}}
    })).unwrap();
    let fixture_hash = digest(&source);
    let uri = "file:///BP/entities/cancel.json";
    let mut analysis = Analysis::try_new().unwrap();
    let mut runs = Vec::new();
    let mut control_hash = None;
    for iteration in 0..8 {
        for cancelled in [false, true] {
            let version = iteration * 2 + i32::from(cancelled);
            analysis.open_document(uri.into(), "json".into(), version, source.clone(), true);
            let job = analysis.prepare_document_diagnostics(uri).unwrap();
            let start = Instant::now();
            // The first check comes before the preparation, the second after it.
            let checks = if cancelled { 1 } else { usize::MAX };
            let result = cancelled_at_check(checks, || run_diagnostics(job));
            let elapsed_ns = start.elapsed().as_nanos() as u64;
            assert_eq!(result.findings.is_none(), cancelled);
            if !cancelled {
                let hash = digest(&format!("{:?}", result.findings));
                if let Some(previous) = &control_hash {
                    assert_eq!(previous, &hash);
                }
                control_hash = Some(hash);
                assert!(!result.findings.as_ref().unwrap().is_empty());
            }
            if iteration >= 2 {
                runs.push(serde_json::json!({"cancelled_after_preparation":cancelled,"elapsed_ns":elapsed_ns,"iterations":1,"computed_findings":result.findings.as_ref().map(Vec::len)}));
            }
        }
    }
    println!(
        "SALP_PERF_JSON={}",
        serde_json::json!({"workload":"diagnostic_cancel_after_preparation","fixture_hash":fixture_hash,"control_output_hash":control_hash,"runs":runs})
    );
}

#[test]
fn stopped_diagnostics_have_no_findings_wherever_they_stop() {
    let mut analysis = Analysis::try_new().unwrap();
    let uri = "file:///cancelled.molang";
    analysis.open_document(uri.into(), "molang".into(), 1, "???".into(), true);
    let run = |checks| {
        let job = analysis.prepare_document_diagnostics(uri).unwrap();
        let stop = job.stop().clone();
        let findings = cancelled_at_check(checks, || run_diagnostics(job)).findings;
        assert_eq!(findings.is_none(), stop.is_cancelled(), "check {checks}");
        findings
    };
    let checks = (0..).find(|&checks| run(checks).is_some()).unwrap();
    assert!(checks > 1, "it stops between its stages");
    assert!(!run(checks).unwrap().is_empty());
}
