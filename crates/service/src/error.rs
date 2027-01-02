//! Conversions from engine errors into [`HostError`].

use salp_protocol::{Domain, ErrorCode, HostError};

pub(crate) fn host(error: impl Into<HostError>) -> HostError {
    error.into()
}

pub(crate) fn internal(error: impl std::fmt::Display) -> HostError {
    HostError::new(ErrorCode::Internal, error.to_string())
}

pub(crate) fn invalid(error: impl std::fmt::Display) -> HostError {
    HostError::new(ErrorCode::InvalidInput, error.to_string())
}

/// Stateless parser routes retain native metadata before crossing the wire.
pub(crate) fn syntax(error: impl miette::Diagnostic) -> HostError {
    syntax_failure(error.to_string(), &error)
}

pub(crate) fn catalog(error: salp_bedrock_catalog::BedrockSchemaError) -> HostError {
    match &error {
        salp_bedrock_catalog::BedrockSchemaError::Json(source) => {
            syntax_failure(error.to_string(), source.as_ref())
        }
        _ => invalid(error),
    }
}

fn syntax_failure(message: String, syntax: &dyn miette::Diagnostic) -> HostError {
    use salp_protocol::{DiagnosticLabel, DiagnosticReport, DiagnosticSource};

    let mut result = HostError::new(ErrorCode::InvalidInput, message);
    {
        let source = syntax.source_code().and_then(|source| {
            let contents = source.read_span(&(0, 0).into(), 0, usize::MAX).ok()?;
            Some(DiagnosticSource {
                name: contents.name().map(str::to_owned),
                text: std::str::from_utf8(contents.data()).ok()?.to_owned(),
            })
        });
        result.diagnostic = Some(Box::new(DiagnosticReport {
            message: result.message.clone(),
            code: syntax.code().map(|code| code.to_string()),
            help: syntax.help().map(|help| help.to_string()),
            source,
            labels: syntax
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
            ..Default::default()
        }));
    }
    result
}

pub(crate) fn closed(message: impl Into<String>) -> HostError {
    HostError::new(ErrorCode::Closed, message)
}

pub(crate) fn fs(error: salp_fs::FsError) -> HostError {
    host(salp_fs::host_error_from_fs(error))
}

#[cfg(feature = "build")]
pub(crate) fn build(error: salp_project::BuildError) -> HostError {
    host(salp_project::host_error_from_build(error))
}

/// The answer to a request of a domain outside [`crate::CompiledDomains`].
pub fn unserved(domain: Domain) -> HostError {
    match domain {
        Domain::ContentLog => HostError::unsupported("Live content logs require the desktop host"),
        Domain::Debugger if cfg!(feature = "debugger") => {
            HostError::unsupported("Script debugging requires the desktop host")
        }
        Domain::Bds => {
            HostError::unsupported("Bedrock Dedicated Server testing requires the desktop host")
        }
        Domain::Git => HostError::unsupported("git is not available on this host"),
        Domain::Debugger => not_compiled("debugger"),
        Domain::Build => not_compiled("build"),
        Domain::Extension => not_compiled("extension"),
        Domain::World => not_compiled("world"),
        Domain::Lint => not_compiled("lint"),
        Domain::Vanilla => not_compiled("vanilla"),
        Domain::Language => not_compiled("language"),
        Domain::Project
        | Domain::Fs
        | Domain::Search
        | Domain::Hub
        | Domain::Knowledge
        | Domain::Storage
        | Domain::Draft => HostError::unsupported("this host does not serve the request's domain"),
    }
}

pub(crate) fn not_compiled(domain: &str) -> HostError {
    HostError::unsupported(format!(
        "the {domain} domain is not compiled into this artifact"
    ))
}

#[cfg(any(feature = "language", feature = "world", feature = "vanilla"))]
pub(crate) fn json(error: serde_json::Error) -> HostError {
    invalid(error)
}

#[cfg(feature = "language")]
pub(crate) fn lsp(error: salp_analysis::AnalysisError) -> HostError {
    let code = match error {
        salp_analysis::AnalysisError::Config(_) => ErrorCode::InvalidInput,
        _ => ErrorCode::Internal,
    };
    HostError::new(code, error.to_string())
}

#[cfg(feature = "language")]
pub(crate) fn workspace(error: salp_lsp::WorkspaceError) -> HostError {
    use salp_lsp::WorkspaceError;
    match error {
        WorkspaceError::Fs(message) => HostError::new(ErrorCode::Internal, message),
        WorkspaceError::Config(message) => HostError::new(ErrorCode::InvalidInput, message),
        WorkspaceError::Discover(message) => HostError::new(ErrorCode::InvalidInput, message),
        WorkspaceError::File { path, message } => host(
            HostError::new(
                ErrorCode::Internal,
                format!("failed to read workspace file `{path}`: {message}"),
            )
            .with_paths([path])
            .with_causes([message]),
        ),
    }
}

#[cfg(feature = "world")]
pub(crate) fn world(error: salp_world::WorldError) -> HostError {
    host(error)
}

#[cfg(feature = "world")]
pub(crate) fn structure(error: salp_bedrock_formats::StructureError) -> HostError {
    HostError::new(ErrorCode::InvalidInput, error.to_string())
}

#[cfg(all(feature = "world", not(target_arch = "wasm32")))]
pub(crate) fn world_save(error: salp_world::WorldSaveError) -> HostError {
    use salp_world::WorldSaveError;
    let message = error.to_string();
    match error {
        WorldSaveError::Source(error) => world(error),
        WorldSaveError::StaleRevision { path } => host(
            HostError::new(ErrorCode::StaleRevision, message)
                .with_paths([path.display().to_string()]),
        ),
        WorldSaveError::Commit { path, cause } => host(
            HostError::new(ErrorCode::CommitFailed, message)
                .with_paths([path.display().to_string()])
                .with_causes([cause.to_string()]),
        ),
        WorldSaveError::PreviewBaseline { path, cause } => host(
            HostError::new(ErrorCode::CommitFailed, message)
                .with_paths([path.display().to_string()])
                .with_causes([cause]),
        ),
    }
}
