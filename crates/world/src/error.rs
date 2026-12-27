use std::path::PathBuf;

use miette::Diagnostic;
use thiserror::Error;

#[derive(Debug, Error, Diagnostic)]
pub enum WorldError {
    #[error("no Minecraft world folder was detected")]
    #[diagnostic(
        code(salp::world::minecraft_not_found),
        help("install Minecraft or set SALP_COM_MOJANG_PATH to its com.mojang directory")
    )]
    MinecraftNotFound,

    #[error("multiple Minecraft world folders were detected")]
    #[diagnostic(
        code(salp::world::minecraft_ambiguous),
        help("set SALP_COM_MOJANG_PATH to the intended com.mojang directory")
    )]
    MinecraftAmbiguous,

    #[error("no project worlds are configured")]
    #[diagnostic(
        code(salp::world::project_worlds_missing),
        help("add a `worlds` entry such as `./worlds/*` to config.json")
    )]
    ProjectWorldsMissing,

    #[error("world `{name}` was not found in {location}")]
    #[diagnostic(
        code(salp::world::not_found),
        help("run `salp world list` to see available worlds")
    )]
    NotFound {
        name: String,
        location: &'static str,
    },

    #[error("refusing to overwrite existing world at `{path}` without confirmation")]
    #[diagnostic(
        code(salp::world::overwrite_confirmation_required),
        help("pass force=true (or `--force` on the CLI) once the replacement has been reviewed")
    )]
    OverwriteConfirmationRequired { path: PathBuf },

    #[error("the folders for `{world}` changed after the copy was confirmed; it would now go to `{destination}`")]
    #[diagnostic(
        code(salp::world::plan_changed),
        help("start the copy again and check the folders it names")
    )]
    PlanChanged { world: String, destination: PathBuf },

    #[error("project config is invalid: {message}")]
    #[diagnostic(code(salp::world::config_invalid))]
    ConfigInvalid { message: String },

    #[error("`{path}` is outside the allowed world directories")]
    #[diagnostic(
        code(salp::world::path_confinement),
        help("only project world roots and detected Minecraft world roots are allowed")
    )]
    PathConfinement { path: PathBuf },

    #[error(transparent)]
    #[diagnostic(code(salp::world::fs))]
    Fs(#[from] salp_fs::FsError),

    #[error("filesystem operation failed for `{path}`: {message}")]
    #[diagnostic(code(salp::world::io))]
    NativeIo {
        path: PathBuf,
        kind: std::io::ErrorKind,
        message: String,
    },

    #[error("filesystem operation failed for `{path}`: {message}")]
    #[diagnostic(code(salp::world::io))]
    Io { path: PathBuf, message: String },

    #[error("the world database is damaged: {message} (`{path}`)")]
    #[diagnostic(code(salp::world::damaged), help("restore a backup of the world"))]
    Damaged { path: PathBuf, message: String },

    #[error("this world is read only, as its database is damaged: {message}")]
    #[diagnostic(code(salp::world::read_only), help("restore a backup of the world"))]
    ReadOnly { message: String },
}

pub type Result<T> = std::result::Result<T, WorldError>;

impl WorldError {
    /// What is damaged, if this is about a damaged database.
    pub(crate) fn damage(&self) -> Option<String> {
        let Self::Damaged { path, message } = self else {
            return None;
        };
        // Otherwise the path is the one of the whole database.
        let file = path.file_name().filter(|_| path.extension().is_some());
        Some(match file {
            Some(file) => format!("{message} ({})", file.to_string_lossy()),
            None => message.clone(),
        })
    }

    pub fn from_io(path: impl Into<PathBuf>, error: std::io::Error) -> Self {
        Self::NativeIo {
            path: path.into(),
            kind: error.kind(),
            message: error.to_string(),
        }
    }
}

impl From<WorldError> for salp_protocol::HostError {
    fn from(value: WorldError) -> Self {
        let message = value.to_string();
        match value {
            WorldError::Fs(error) => salp_fs::host_error_from_fs(error),
            WorldError::MinecraftNotFound
            | WorldError::MinecraftAmbiguous
            | WorldError::ProjectWorldsMissing
            | WorldError::NotFound { .. } => {
                salp_protocol::HostError::new(salp_protocol::ErrorCode::NotFound, message)
            }
            WorldError::OverwriteConfirmationRequired { path }
            | WorldError::PlanChanged {
                destination: path, ..
            } => salp_protocol::HostError::new(salp_protocol::ErrorCode::InvalidInput, message)
                .with_paths([path.display().to_string()]),
            WorldError::ConfigInvalid { message: cause } => {
                salp_protocol::HostError::new(salp_protocol::ErrorCode::InvalidInput, message)
                    .with_causes([cause])
            }
            WorldError::PathConfinement { path } => {
                salp_protocol::HostError::new(salp_protocol::ErrorCode::PermissionDenied, message)
                    .with_paths([path.display().to_string()])
            }
            WorldError::NativeIo {
                path,
                kind,
                message: cause,
            } => salp_protocol::HostError::new(salp_fs::io_error_code(kind), message)
                .with_paths([path.display().to_string()])
                .with_causes([cause]),
            WorldError::ReadOnly { .. } => {
                salp_protocol::HostError::new(salp_protocol::ErrorCode::PermissionDenied, message)
            }
            WorldError::Damaged { path, .. } => {
                salp_protocol::HostError::new(salp_protocol::ErrorCode::Internal, message)
                    .with_paths([path.display().to_string()])
            }
            WorldError::Io {
                path,
                message: cause,
            } => salp_protocol::HostError::new(salp_protocol::ErrorCode::Internal, message)
                .with_paths([path.display().to_string()])
                .with_causes([cause]),
        }
    }
}

#[cfg(test)]
mod host_error_tests {

    #[test]
    fn native_io_projection_uses_kind_instead_of_message_text() {
        use salp_protocol::{ErrorCode, HostError};
        use std::io::ErrorKind;
        for (kind, code) in [
            (ErrorKind::NotFound, ErrorCode::NotFound),
            (ErrorKind::PermissionDenied, ErrorCode::PermissionDenied),
            (ErrorKind::NotADirectory, ErrorCode::InvalidInput),
            (ErrorKind::Interrupted, ErrorCode::Cancelled),
            (ErrorKind::Other, ErrorCode::Internal),
        ] {
            let source = std::io::Error::new(kind, "opaque localized detail");
            let error: HostError = super::WorldError::from_io("world/db", source).into();
            assert_eq!(error.code, code);
            assert_eq!(error.paths, ["world/db"]);
            assert_eq!(error.causes, ["opaque localized detail"]);
        }
    }
    #[test]
    fn filesystem_kinds_paths_and_causes_reach_the_shared_projection() {
        use salp_fs::FsError;
        use salp_protocol::{ErrorCode, HostError};
        for (source, code) in [
            (
                FsError::NotFound {
                    path: "world/db".into(),
                },
                ErrorCode::NotFound,
            ),
            (
                FsError::TypeMismatch {
                    path: "world/db".into(),
                },
                ErrorCode::InvalidInput,
            ),
            (
                FsError::PermissionDenied {
                    path: "world/db".into(),
                    message: "opaque localized detail".into(),
                },
                ErrorCode::PermissionDenied,
            ),
        ] {
            let error: HostError = super::WorldError::from(source).into();
            assert_eq!(error.code, code);
            assert_eq!(error.paths, ["world/db"]);
            if code == ErrorCode::PermissionDenied {
                assert_eq!(error.causes, ["opaque localized detail"]);
            }
        }
    }
}
