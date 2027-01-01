//! Bedrock Dedicated Server test runtime.
//!
//! Every project owns one server instance directory with the stock BDS layout
//! (`worlds/`, `development_*_packs/`, `server.properties`). The same layout is
//! used on every host: Linux and Windows execute the server binary in place,
//! while macOS shares the directory into a Linux virtual machine. Development
//! builds publish into the instance as the `server` target, like a `com.mojang` one.

mod deploy;
mod error;
mod http;
mod install;
mod instance;
mod level;
mod manager;
mod paths;
mod properties;
mod runtime;
mod settings;
mod targets;
mod worlds;

pub use deploy::{DeployOutcome, PackOutput};
pub use error::{BdsError, Result};
pub use install::{downloads, parse_download_id, ServerDownload, ServerPlatform};
pub use instance::Instance;
pub use manager::{BdsManager, LogSink};
pub use paths::data_root;
pub use runtime::host_runtime;
pub use salp_protocol::{
    BdsDeployAction, BdsDeployResult, BdsDifficulty, BdsGameMode, BdsLogLine, BdsLogs,
    BdsRuntimeKind, BdsServerState, BdsSettings, BdsStatus, BdsVersions, BdsWorld, BdsWorldKind,
    BdsWorldOrigin, BdsWorldSource, BdsWorlds, MinecraftEdition, ReloadPolicy,
};
pub use settings::{eula_accepted, EULA_URL};
pub use targets::server_targets;
