use std::path::PathBuf;

pub type Result<T> = std::result::Result<T, BdsError>;

#[derive(Debug, thiserror::Error)]
pub enum BdsError {
    #[error("{context}: {source}")]
    Io {
        context: String,
        #[source]
        source: std::io::Error,
    },
    #[error("Could not download {what}: {message}")]
    Download { what: String, message: String },
    #[error("Bedrock Dedicated Server archive is invalid: {0}")]
    Archive(String),
    #[error("Running Bedrock Dedicated Server requires accepting the Minecraft EULA ({url})")]
    EulaRequired { url: &'static str },
    #[error("{0}")]
    Unsupported(String),
    #[error("{0}")]
    InvalidInput(String),
    #[error("Project configuration is invalid: {0}")]
    Config(String),
    #[error("A server world named `{0}` already exists")]
    WorldExists(String),
    #[error("No server world named `{0}` exists")]
    WorldMissing(String),
    #[error("The server is already running for {0}")]
    Busy(PathBuf),
    #[error("Another Salp process ({0}) is running this project's server; stop it first")]
    OwnedElsewhere(u32),
    #[error("{0}")]
    Runtime(String),
}

impl BdsError {
    pub(crate) fn io(context: impl Into<String>) -> impl FnOnce(std::io::Error) -> Self {
        let context = context.into();
        move |source| Self::Io { context, source }
    }
}
