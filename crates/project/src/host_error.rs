//! Map domain failures onto the shared [`salp_protocol::HostError`] wire shape.

use miette::Diagnostic;
#[cfg(all(test, feature = "build"))]
use salp_fs::FsError;
use salp_protocol::{
    DiagnosticLabel, DiagnosticReport, DiagnosticSeverity, DiagnosticSource, ErrorCode, HostError,
};

#[cfg(feature = "build")]
use crate::BuildError;

#[cfg(feature = "build")]
impl From<BuildError> for HostError {
    fn from(error: BuildError) -> Self {
        host_error_from_build(error)
    }
}

/// Convert a build failure into the transport error contract.
#[cfg(feature = "build")]
pub fn host_error_from_build(error: BuildError) -> HostError {
    let mut diagnostic = diagnostic_report(&error);
    if let BuildError::Strict { warnings } = &error {
        diagnostic
            .related
            .extend(warnings.iter().map(|message| DiagnosticReport {
                message: message.clone(),
                severity: DiagnosticSeverity::Warning,
                ..Default::default()
            }));
    }
    let mut projected = match error {
        BuildError::Cancelled => HostError::new(ErrorCode::Cancelled, "Salp build cancelled"),
        BuildError::StaleRevision { session, revision } => HostError::new(
            ErrorCode::StaleRevision,
            format!("stale commit permit for session `{session}` revision {revision}"),
        ),
        BuildError::PermitConsumed { session, revision } => HostError::new(
            ErrorCode::CommitFailed,
            format!(
                "commit permit for session `{session}` revision {revision} was already consumed"
            ),
        ),
        BuildError::OutputRollback { cause, failures } => {
            let paths = failures
                .iter()
                .map(|(path, _)| path.to_string())
                .collect::<Vec<_>>();
            let mut causes = vec![cause.to_string()];
            causes.extend(
                failures
                    .iter()
                    .map(|(path, failure)| format!("{path}: {failure}")),
            );
            let detail = failures
                .iter()
                .map(|(path, failure)| format!("{path}: {failure}"))
                .collect::<Vec<_>>()
                .join("; ");
            HostError::new(
                ErrorCode::RollbackFailed,
                format!("{cause}; output rollback failed: {detail}"),
            )
            .with_paths(paths)
            .with_causes(causes)
        }
        BuildError::Fs(error) => host_error_from_fs(error),
        BuildError::OutputMutation {
            path,
            operation,
            source,
        } => {
            let message = format!("output {operation} failed for {path}: {source}");
            let detail = source.to_string();
            let mut projected = host_error_from_fs(source);
            projected.message = message;
            projected.paths = vec![path.to_string()];
            if projected.causes.is_empty() {
                projected.causes.push(detail);
            }
            projected
        }
        BuildError::Query(crate::queries::BuildQueryError::Load { path, .. }) => {
            HostError::new(ErrorCode::InvalidInput, diagnostic.message.clone()).with_paths([path])
        }
        BuildError::Query(crate::queries::BuildQueryError::Message(message)) => {
            HostError::new(ErrorCode::Internal, message)
        }
        BuildError::Other(message) => HostError::new(ErrorCode::Internal, message),
        BuildError::UnmanagedOutputPack {
            manifest,
            pack,
            destination,
        } => {
            let mut error = HostError::new(ErrorCode::UnmanagedPack, diagnostic.message.clone())
                .with_paths([manifest.to_string()]);
            error.overwrite = BuildError::overwrite_selector(&pack, &destination);
            error
        }
        BuildError::OutputCollision { output, sources } => {
            let mut paths = vec![output.to_string()];
            paths.extend(sources.iter().map(ToString::to_string));
            HostError::new(
                ErrorCode::InvalidInput,
                format!(
                    "multiple source files resolve to output `{output}`: {}",
                    sources
                        .iter()
                        .map(ToString::to_string)
                        .collect::<Vec<_>>()
                        .join(", ")
                ),
            )
            .with_paths(paths)
        }
        BuildError::Config(_)
        | BuildError::Discover(_)
        | BuildError::Cycle(_)
        | BuildError::Diagnostic(_)
        | BuildError::Strict { .. } => HostError::new(ErrorCode::InvalidInput, error.to_string()),
    };
    diagnostic.message = projected.message.clone();
    projected.diagnostic = Some(Box::new(diagnostic));
    projected
}

/// Preserve configuration diagnostics without requiring build execution.
pub fn host_error_from_config(error: salp_project_config::ProjectConfigError) -> HostError {
    let diagnostic = diagnostic_report(&error);
    let mut projected = HostError::new(ErrorCode::InvalidInput, error.to_string());
    projected.diagnostic = Some(Box::new(diagnostic));
    projected
}

/// Capture diagnostics while their owned source and span metadata are available.
fn diagnostic_report(error: &dyn Diagnostic) -> DiagnosticReport {
    let source = error.source_code().and_then(|source| {
        // Ask for the complete source so byte offsets remain valid, including
        // labels at EOF, CRLF input, and labels after multibyte characters.
        let contents = source.read_span(&(0, 0).into(), 0, usize::MAX).ok()?;
        Some(DiagnosticSource {
            name: contents.name().map(str::to_owned),
            text: std::str::from_utf8(contents.data()).ok()?.to_owned(),
        })
    });
    let mut causes = Vec::new();
    let mut cause = error.source();
    while let Some(current) = cause {
        causes.push(current.to_string());
        cause = current.source();
    }
    DiagnosticReport {
        message: error.to_string(),
        code: error.code().map(|value| value.to_string()),
        severity: match error.severity().unwrap_or(miette::Severity::Error) {
            miette::Severity::Error => DiagnosticSeverity::Error,
            miette::Severity::Warning => DiagnosticSeverity::Warning,
            miette::Severity::Advice => DiagnosticSeverity::Advice,
        },
        help: error.help().map(|value| value.to_string()),
        url: error.url().map(|value| value.to_string()),
        source,
        labels: error
            .labels()
            .into_iter()
            .flatten()
            .map(|label| DiagnosticLabel {
                offset: label.offset(),
                length: label.len(),
                label: label.label().map(str::to_owned),
                primary: label.primary(),
            })
            .collect(),
        related: error
            .related()
            .into_iter()
            .flatten()
            .map(diagnostic_report)
            .collect(),
        cause: error
            .diagnostic_source()
            .map(|cause| Box::new(diagnostic_report(cause))),
        causes,
    }
}

#[cfg(feature = "build")]
pub use salp_fs::host_error_from_fs;

/// Convert engine build stats into the shared wire DTO.
#[cfg(feature = "build")]
pub fn build_stats_wire(stats: &crate::BuildStats) -> salp_protocol::BuildStats {
    stats.into()
}

#[cfg(all(test, feature = "build"))]
mod tests {
    use super::*;
    use camino::Utf8PathBuf;

    #[test]
    fn unmanaged_pack_offers_only_a_usable_overwrite_rule() {
        let error = |pack: &str| BuildError::UnmanagedOutputPack {
            manifest: "out/BP/manifest.json".into(),
            pack: pack.into(),
            destination: "project".into(),
        };
        for pack in ["", "  ", "*", "bp@other"] {
            let conflict = error(pack);
            assert!(!conflict.to_string().contains("--overwrite"));
            let projected = host_error_from_build(conflict);
            assert!(projected.overwrite.is_none());
            assert!(projected.message.contains("pack ID"));
        }

        let named = error("bp");
        assert!(named.to_string().contains("--overwrite bp@project"));
        assert_eq!(
            host_error_from_build(named).overwrite.as_deref(),
            Some("bp@project")
        );
    }

    #[test]
    fn maps_cancel_and_rollback_codes() {
        let cancelled = host_error_from_build(BuildError::Cancelled);
        assert_eq!(cancelled.code, ErrorCode::Cancelled);

        let stale = host_error_from_build(BuildError::StaleRevision {
            session: "s1".into(),
            revision: 3,
        });
        assert_eq!(stale.code, ErrorCode::StaleRevision);

        let rollback = host_error_from_build(BuildError::OutputRollback {
            cause: Box::new(BuildError::Other("encode failed".into())),
            failures: vec![(
                Utf8PathBuf::from("out.json"),
                FsError::Write {
                    path: Utf8PathBuf::from("out.json"),
                    message: "disk full".into(),
                },
            )],
        });
        assert_eq!(rollback.code, ErrorCode::RollbackFailed);
        assert_eq!(rollback.paths, vec!["out.json".to_string()]);
        assert!(!rollback.causes.is_empty());
    }

    #[test]
    fn maps_fs_not_found_and_permission() {
        let missing = host_error_from_fs(FsError::NotFound {
            path: Utf8PathBuf::from("a.json"),
        });
        assert_eq!(missing.code, ErrorCode::NotFound);
        assert_eq!(missing.paths, vec!["a.json".to_string()]);

        let denied = host_error_from_fs(FsError::PermissionDenied {
            path: Utf8PathBuf::from("b.json"),
            message: "nope".into(),
        });
        assert_eq!(denied.code, ErrorCode::PermissionDenied);
        assert_eq!(denied.causes, vec!["nope".to_string()]);
    }

    #[test]
    fn maps_other_build_and_fs_without_string_classify() {
        let other = host_error_from_build(BuildError::Other("unexpected plugin panic".into()));
        assert_eq!(other.code, ErrorCode::Internal);
        assert_eq!(other.message, "unexpected plugin panic");

        let fs_other = host_error_from_fs(FsError::Other("backend hiccup".into()));
        assert_eq!(fs_other.code, ErrorCode::Internal);
        assert_eq!(fs_other.message, "backend hiccup");
    }

    #[test]
    fn from_impls_match_helpers() {
        let build = BuildError::Cancelled;
        assert_eq!(HostError::from(build).code, ErrorCode::Cancelled);
    }
}

#[cfg(all(test, feature = "build"))]
mod diagnostic_tests {
    use super::*;
    use miette::{LabeledSpan, NamedSource};
    use thiserror::Error;

    #[derive(Debug, Error, Diagnostic)]
    #[error("fix this input")]
    #[diagnostic(
        code(salp::test::input),
        help("repair the highlighted value"),
        url("https://example.com/help")
    )]
    struct Example {
        #[source_code]
        src: NamedSource<String>,
        #[label(collection)]
        labels: Vec<LabeledSpan>,
    }

    #[test]
    fn captures_unicode_crlf_eof_labels_and_metadata_through_the_service_wire() {
        let text = "{\r\n  \"é\": 1,\r\n}";
        let offset = text.find(',').unwrap();
        let failure = Example {
            src: NamedSource::new("BP/example.json", text.into()),
            labels: vec![
                LabeledSpan::new_primary_with_span(Some("comma".into()), (offset, 1)),
                LabeledSpan::at_offset(text.len(), "EOF"),
            ],
        };
        let wire = host_error_from_build(BuildError::Diagnostic(Box::new(failure)));
        let decoded: HostError =
            serde_json::from_slice(&serde_json::to_vec(&wire).unwrap()).unwrap();
        let report = decoded.diagnostic.unwrap();
        assert_eq!(report.code.as_deref(), Some("salp::test::input"));
        assert_eq!(report.help.as_deref(), Some("repair the highlighted value"));
        assert_eq!(report.url.as_deref(), Some("https://example.com/help"));
        assert_eq!(
            report.source.as_ref().unwrap().name.as_deref(),
            Some("BP/example.json")
        );
        assert_eq!(report.source.unwrap().text, text);
        assert_eq!(report.labels[0].offset, offset);
        assert!(report.labels[0].primary);
        assert_eq!(report.labels[1].offset, text.len());
        assert_eq!(report.labels[1].length, 0);
    }

    #[test]
    fn strict_errors_keep_each_warning_as_a_related_diagnostic() {
        let error = host_error_from_build(BuildError::Strict {
            warnings: vec![
                "BP/a.json: ambiguous loaders".into(),
                "BP/b.json: unused option".into(),
            ],
        });
        let report = error.diagnostic.unwrap();
        assert_eq!(report.related.len(), 2);
        assert_eq!(report.related[0].severity, DiagnosticSeverity::Warning);
        assert_eq!(report.related[0].message, "BP/a.json: ambiguous loaders");
        assert_eq!(report.related[1].message, "BP/b.json: unused option");
        assert!(report.help.unwrap().contains("--strict"));
    }
}

#[cfg(test)]
mod config_tests {
    use super::*;

    #[test]
    fn config_diagnostics_retain_source_and_labels_without_build_execution() {
        let source = "{\n  \"name\": ";
        let error = salp_project_config::parse_ide_project_config(source).unwrap_err();
        let projected = host_error_from_config(error);
        assert_eq!(projected.code, ErrorCode::InvalidInput);
        let report = projected.diagnostic.unwrap();
        assert_eq!(report.source.as_ref().unwrap().text, source);
        assert_eq!(
            report.source.as_ref().unwrap().name.as_deref(),
            Some("config.json")
        );
        assert!(!report.labels.is_empty());
        assert!(report
            .help
            .as_ref()
            .unwrap()
            .contains("salp.app/docs/configuration/config-json"));
        #[cfg(feature = "build")]
        assert_eq!(
            host_error_from_build(BuildError::Config(
                salp_project_config::parse_ide_project_config(source).unwrap_err()
            ))
            .diagnostic,
            Some(report)
        );
    }
}
