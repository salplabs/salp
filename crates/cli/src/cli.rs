//! Clap command definitions for the `salp` binary.

use std::path::PathBuf;

use clap::{Parser, Subcommand, ValueEnum};
use salp_project_config::BuildMode;

#[derive(Parser, Debug)]
#[command(
    name = "salp",
    version,
    about = "Salp — Minecraft Bedrock Add-On build pipeline"
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Commands,
}

#[derive(Subcommand, Debug)]
pub enum Commands {
    /// Validate the installed Bedrock resource (used by installers).
    #[command(hide = true)]
    CheckData,
    /// Create a new Salp project in a child directory, or in this one with `.`
    Create(Box<CreateArgs>),
    /// Compile the project
    Build {
        /// Build profile from `salp.profiles`, or a built-in (`dev`, `server`, `device`, `release`, `ci`)
        #[arg(long, default_value = salp_project_config::RELEASE_PROFILE)]
        profile: String,
        /// Override the profile's compile mode
        #[arg(long, value_enum)]
        mode: Option<CliBuildMode>,
        #[arg(long, default_value = "config.json")]
        config: String,
        /// Build this draft, see `salp draft`
        #[arg(long, value_name = "NAME")]
        draft: Option<String>,
        /// Replace the profile's targets: `minecraft`, `minecraftPreview`, `server`, `device` or a folder
        #[arg(long = "target")]
        targets: Vec<String>,
        /// Fail on recoverable build warnings
        #[arg(long)]
        strict: bool,
        /// Print per-phase timings and cache effectiveness
        #[arg(long)]
        timings: bool,
        /// Ignore persisted build-cache entries and rebuild all outputs
        #[arg(long)]
        no_cache: bool,
        /// Replace a pack Salp didn't write: `<pack>`, `<pack>@<target>`, or `*`
        #[arg(long = "overwrite", value_name = "PACK[@TARGET]")]
        overwrite: Vec<String>,
        /// Suppress non-diagnostic stdout
        #[arg(long, short = 'q')]
        quiet: bool,
        /// Emit a machine-readable command report
        #[arg(long)]
        json: bool,
    },
    /// Watch project files and rebuild in debug mode
    Dev {
        /// Build profile from `salp.profiles`, or a built-in (`dev`, `server`, `device`, `release`)
        #[arg(long, default_value = salp_project_config::DEV_PROFILE)]
        profile: String,
        /// Override the profile's compile mode
        #[arg(long, value_enum)]
        mode: Option<CliBuildMode>,
        #[arg(long, default_value = "config.json")]
        config: String,
        /// Build this draft, see `salp draft`
        #[arg(long, value_name = "NAME")]
        draft: Option<String>,
        /// Replace the profile's targets: `minecraft`, `minecraftPreview`, `server`, `device` or a folder
        #[arg(long = "target")]
        targets: Vec<String>,
        #[arg(long)]
        strict: bool,
        #[arg(long, hide = true, conflicts_with = "once")]
        watch: bool,
        /// Build once without watching project files
        #[arg(long)]
        once: bool,
        /// Print per-phase timings and cache effectiveness
        #[arg(long)]
        timings: bool,
        /// Ignore persisted build-cache entries and rebuild all outputs
        #[arg(long)]
        no_cache: bool,
        /// Replace a pack Salp didn't write: `<pack>`, `<pack>@<target>`, or `*`
        #[arg(long = "overwrite", value_name = "PACK[@TARGET]")]
        overwrite: Vec<String>,
        /// Suppress non-diagnostic stdout
        #[arg(long, short = 'q')]
        quiet: bool,
        /// Emit one JSON report per build
        #[arg(long)]
        json: bool,
        /// Also run a Bedrock Dedicated Server that reloads after every build
        #[arg(long, conflicts_with_all = ["targets", "once", "json"])]
        server: bool,
        /// Ask again where to test when Minecraft isn't on this computer
        #[arg(long, conflicts_with_all = ["targets", "server", "once", "json"])]
        choose: bool,
        /// Accept the Minecraft EULA (https://www.minecraft.net/eula) for any server this command runs
        #[arg(long)]
        accept_eula: bool,
        /// What builds do in connected Minecraft, and on the server: smart, ask (like smart; the app asks first), reload, restart (always reopen the world or restart) or manual (off). Defaults to the choices in the Salp app, else smart
        #[arg(long, value_name = "POLICY", conflicts_with = "once", num_args = 0..=1, default_missing_value = "smart", value_parser = wire::<salp_bds::ReloadPolicy>)]
        reload: Option<salp_bds::ReloadPolicy>,
    },
    /// Build and package packs into `.mcaddon`, `.mcpack`, `.mcworld` or `.mctemplate` archives
    #[command(alias = "bundle")]
    Export {
        /// Build profile from `salp.profiles`, or a built-in (`dev`, `server`, `device`, `release`)
        #[arg(long, default_value = salp_project_config::RELEASE_PROFILE)]
        profile: String,
        /// Override the profile's compile mode
        #[arg(long, value_enum)]
        mode: Option<CliBuildMode>,
        #[arg(long, default_value = "config.json")]
        config: String,
        /// Archive format (default: the profile's, else mcaddon). `mcpack` writes one
        /// archive per pack; `mcworld` and `mctemplate` package a project world with built packs.
        #[arg(long, value_enum)]
        format: Option<ArchiveFormat>,
        /// Pack ids from `config.json` `packs` to export (default: the profile's, else all)
        #[arg(long, value_delimiter = ',')]
        packs: Option<Vec<String>>,
        /// Project world directory name. Used by `--format mcworld` and `mctemplate`.
        /// Required when the project has more than one world.
        #[arg(long)]
        world: Option<String>,
        /// Output archive path (default `target/<name>-v<version>.<format>`); for `mcpack`, a folder
        /// (default `target`) or one `.mcpack` file
        #[arg(long)]
        output: Option<String>,
        /// Export channel, instead of the profile's: its builds have their own UUIDs and
        /// a version that rises with every change
        #[arg(long, alias = "export-channel")]
        channel: Option<String>,
        /// Export without a channel: packs keep the UUIDs and versions of their manifests
        #[arg(long, conflicts_with = "channel")]
        no_channel: bool,
        /// Use at least this version on the channel, A.B.C; versions still always advance
        #[arg(long, alias = "export-version")]
        min_version: Option<String>,
        /// Shared version history file (default: your user profile, outside caches)
        #[arg(long, alias = "export-state")]
        state: Option<String>,
        /// Version by this number instead of a history file: a CI run number, which
        /// must grow with every build of `--build-scope`
        #[arg(long, value_name = "N", requires = "build_scope", conflicts_with_all = ["state"])]
        build_number: Option<u64>,
        /// What `--build-number` counts builds of, such as a repository and its pipeline
        #[arg(long, value_name = "NAME", requires = "build_number")]
        build_scope: Option<String>,
        /// Label on pack names and icons, such as `dev` (default: the profile's; `""` for none)
        #[arg(long)]
        label: Option<String>,
        #[arg(long)]
        strict: bool,
        /// Build again instead of keeping archives whose sources didn't change. With `--watch`,
        /// this is about the first export only
        #[arg(long)]
        no_cache: bool,
        /// Export again when project files change
        #[arg(long)]
        watch: bool,
        /// Suppress non-diagnostic stdout
        #[arg(long, short = 'q')]
        quiet: bool,
        /// Emit a machine-readable command report
        #[arg(long)]
        json: bool,
    },
    /// Show the version in the manifests of the project's packs, or change it.
    /// `salp export` gives releases this version, and so does `salp ci` for tags.
    Version {
        /// `patch`, `minor`, `major`, or the version A.B.C to set (default: only show it)
        change: Option<crate::tools::VersionChange>,
        #[arg(long, default_value = "config.json")]
        config: String,
        /// Emit a machine-readable command report
        #[arg(long)]
        json: bool,
    },
    /// Format JSON, JSONC, material, mcfunction, JavaScript and TypeScript files
    Fmt {
        #[arg(long, default_value = "config.json")]
        config: String,
        /// Files or directories to format (default: project sources)
        paths: Vec<String>,
        /// Report formatting differences without writing files
        #[arg(long)]
        check: bool,
        #[arg(long)]
        json: bool,
    },
    /// Check project setup, Bedrock files, JavaScript/TypeScript types and plugin rules
    Check(CheckArgs),
    // Keep the spelling for JSON error reports, including in watch mode.
    #[command(hide = true)]
    Lint(CheckArgs),
    /// Check the project and make the exports of a build profile, for CI services.
    /// On GitHub Actions, pull requests and branches get their own export channel,
    /// and tags keep the UUIDs and versions of the manifests.
    Ci(CiArgs),
    /// Work on changes beside the project, and keep or reject them as a whole.
    /// Agents in the Salp app and `salp mcp` work in drafts too.
    Draft {
        #[command(subcommand)]
        action: DraftAction,
        #[arg(long, default_value = "config.json", global = true)]
        config: String,
        /// Emit a machine-readable command report
        #[arg(long, global = true)]
        json: bool,
    },
    /// Remove Salp build outputs and caches
    Clean {
        #[arg(long, default_value = "config.json")]
        config: String,
        /// Also remove `salp/.local/cache/`, except the pack ownership in `build/`
        #[arg(long)]
        cache: bool,
    },
    /// Start the Salp Language Server Protocol service over stdio
    Lsp,
    /// Give coding agents such as Codex and Claude Code Salp's tools, over MCP on stdio.
    /// Their changes go to a draft: see `salp draft`.
    Mcp {
        /// Draft to work in (default: a new one for this session)
        #[arg(long, value_name = "NAME")]
        draft: Option<String>,
        #[arg(long, default_value = "config.json")]
        config: String,
    },
    /// Inspect or sync Minecraft worlds
    World {
        #[command(subcommand)]
        action: WorldAction,
        #[arg(long, default_value = "config.json", global = true)]
        config: String,
        /// Emit machine-readable command reports
        #[arg(long, global = true)]
        json: bool,
    },
    /// Run a Bedrock Dedicated Server for testing on devices in this network.
    /// Without a subcommand, starts the server with the latest development build.
    Server {
        #[command(subcommand)]
        action: Option<ServerAction>,
        #[arg(long, default_value = "config.json", global = true)]
        config: String,
        /// Accept the Minecraft EULA (https://www.minecraft.net/eula) without prompting
        #[arg(long, global = true)]
        accept_eula: bool,
    },
    /// Inspect or scaffold Salp extensions under `salp/extensions/`
    Extension {
        #[command(subcommand)]
        action: ExtensionAction,
        #[arg(long, default_value = "config.json", global = true)]
        config: String,
    },
    /// Try out and check a checkout of Salp's data
    Data {
        #[command(subcommand)]
        action: DataAction,
    },
    /// Generate shell completion scripts
    Completions { shell: CompletionShell },
    /// Install the newest Salp release from GitHub
    Upgrade {
        /// Report whether a newer release exists without installing it
        #[arg(long)]
        check: bool,
        /// Switch to stable releases, the default channel
        #[arg(long, conflicts_with_all = ["beta", "nightly"])]
        stable: bool,
        /// Switch to beta releases: release candidates before each stable release
        #[arg(long, conflicts_with = "nightly")]
        beta: bool,
        /// Switch to nightly builds of the latest changes, which may break
        #[arg(long)]
        nightly: bool,
        /// Install an older release to leave a beta or nightly build
        #[arg(long)]
        downgrade: bool,
    },
}

impl Cli {
    pub(crate) fn json_command(&self) -> Option<&'static str> {
        match &self.command {
            Commands::Build { json: true, .. } => Some("build"),
            Commands::Dev { json: true, .. } => Some("dev"),
            Commands::Export { json: true, .. } => Some("export"),
            Commands::Version { json: true, .. } => Some("version"),
            Commands::Fmt { json: true, .. } => Some("fmt"),
            Commands::Check(args) if args.json || args.format == CliLintFormat::Json => {
                Some("check")
            }
            Commands::Lint(args) if args.json || args.format == CliLintFormat::Json => Some("lint"),
            Commands::Ci(CiArgs {
                action: Some(CiAction::Init { json: true, .. }),
                ..
            }) => Some("ci init"),
            Commands::Ci(args) if args.json => Some("ci"),
            Commands::Draft { json: true, .. } => Some("draft"),
            Commands::World { json: true, .. } => Some("world"),
            _ => None,
        }
    }
}

#[derive(Subcommand, Debug)]
pub enum DraftAction {
    /// Start a draft of the project as it is now
    New { name: String },
    /// List the project's drafts
    List,
    /// Show what a draft changes
    Show {
        name: String,
        /// Print the changed lines
        #[arg(long)]
        diff: bool,
        /// Also report the problems the draft adds; fails on errors
        #[arg(long)]
        check: bool,
    },
    /// Print a folder with the draft's files for scripts and other editors.
    /// Changes made there become part of the draft.
    Path { name: String },
    /// Merge a draft, or some of its files, into the project
    Keep {
        name: String,
        paths: Vec<String>,
        /// Side to take where both changed the same lines
        #[arg(long, value_enum)]
        prefer: Option<CliDraftSide>,
    },
    /// Drop a draft, or its changes to some files
    #[command(alias = "discard")]
    Reject { name: String, paths: Vec<String> },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum CliDraftSide {
    Draft,
    Project,
}

#[derive(Subcommand, Debug)]
pub enum CiAction {
    /// Add or update the GitHub workflows that build and post previews.
    /// Files you changed stay as they are.
    Init {
        #[arg(long, default_value = "config.json")]
        config: String,
        /// Emit a machine-readable command report
        #[arg(long)]
        json: bool,
    },
}

#[derive(clap::Args, Debug)]
#[command(args_conflicts_with_subcommands = true)]
pub struct CiArgs {
    #[command(subcommand)]
    pub action: Option<CiAction>,
    /// Build profile whose exports to make
    #[arg(long, default_value = salp_project_config::CI_PROFILE)]
    pub profile: String,
    #[arg(long, default_value = "config.json")]
    pub config: String,
    /// Folder for the exports, `salp-ci.json` and `summary.md`, replaced by every run
    #[arg(long, default_value = "target/ci")]
    pub output: camino::Utf8PathBuf,
    /// Only make the exports
    #[arg(long, conflicts_with = "no_exports")]
    pub no_check: bool,
    /// Only check
    #[arg(long)]
    pub no_exports: bool,
    /// Fail when the check finds warnings
    #[arg(long)]
    pub deny_warnings: bool,
    /// Export channel (default on GitHub Actions: `pr-<number>` or the branch)
    #[arg(long)]
    pub channel: Option<String>,
    /// A number that grows with every run (default on GitHub Actions: the run number)
    #[arg(long, value_name = "N")]
    pub build_number: Option<u64>,
    /// What the build number counts runs of, such as `gitlab:<project id>`
    /// (default on GitHub Actions: the repository and workflow)
    #[arg(long, value_name = "NAME")]
    pub build_scope: Option<String>,
    /// Label on pack names and icons (default: `PR <number>`, the branch or
    /// the channel; `""` for none)
    #[arg(long)]
    pub label: Option<String>,
    /// Compare files and sizes with where this branch left a branch, tag or commit
    /// (default on GitHub Actions: the pull request's base)
    #[arg(long, value_name = "REVISION")]
    pub base: Option<String>,
    /// Ignore persisted check and build results
    #[arg(long)]
    pub no_cache: bool,
    /// Emit a machine-readable command report
    #[arg(long)]
    pub json: bool,
}

/// Both command names use one argument contract and the same validation engine.
#[derive(clap::Args, Debug)]
pub struct CheckArgs {
    #[arg(long, default_value = "config.json")]
    pub config: String,
    /// Files or directories to check (default: the whole project)
    pub paths: Vec<String>,
    /// Apply the safe fixes that rules offer
    #[arg(long)]
    pub fix: bool,
    /// Also apply suggested fixes that may change meaning (implies --fix)
    #[arg(long)]
    pub unsafe_fixes: bool,
    /// Only run these rule families
    #[arg(long = "category", value_enum)]
    pub categories: Vec<CliLintCategory>,
    /// Output format
    #[arg(long, value_enum, default_value_t = CliLintFormat::Pretty)]
    pub format: CliLintFormat,
    /// Shorthand for `--format json`
    #[arg(long, conflicts_with = "format")]
    pub json: bool,
    /// Exit with an error when warnings remain
    #[arg(long)]
    pub deny_warnings: bool,
    /// Print detailed phase timings and cache statistics
    #[arg(long)]
    pub timings: bool,
    /// Ignore cached results
    #[arg(long)]
    pub no_cache: bool,
    /// Suppress non-diagnostic stdout
    #[arg(long, short = 'q')]
    pub quiet: bool,
    /// Rerun checks when source files change; keep watching after errors
    #[arg(long)]
    pub watch: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum CliLintFormat {
    /// Annotated source snippets grouped by rule family
    Pretty,
    /// The full report as JSON
    Json,
    /// GitHub Actions workflow annotations
    Github,
}

#[derive(Clone, Copy, Debug, ValueEnum)]
pub enum CliLintCategory {
    Project,
    Language,
    Plugin,
}

impl From<CliLintCategory> for salp_protocol::LintCategory {
    fn from(value: CliLintCategory) -> Self {
        match value {
            CliLintCategory::Project => Self::Project,
            CliLintCategory::Language => Self::Language,
            CliLintCategory::Plugin => Self::Plugin,
        }
    }
}

/// CLI compile mode. Matches [`BuildMode`] without accepting free-form aliases.
#[derive(Clone, Copy, Debug, ValueEnum)]
pub enum CliBuildMode {
    Debug,
    Production,
}

impl From<CliBuildMode> for BuildMode {
    fn from(value: CliBuildMode) -> Self {
        match value {
            CliBuildMode::Debug => Self::Debug,
            CliBuildMode::Production => Self::Production,
        }
    }
}

/// Archive written by `salp export`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum ArchiveFormat {
    /// Zip of the built packs.
    Mcaddon,
    /// One archive per built pack.
    Mcpack,
    /// Playable world containing one project world and the built packs.
    Mcworld,
    /// World template containing one project world and the built packs.
    Mctemplate,
}

impl ArchiveFormat {
    pub fn extension(self) -> &'static str {
        match self {
            Self::Mcaddon => "mcaddon",
            Self::Mcpack => "mcpack",
            Self::Mcworld => "mcworld",
            Self::Mctemplate => "mctemplate",
        }
    }

    pub fn is_world(self) -> bool {
        matches!(self, Self::Mcworld | Self::Mctemplate)
    }
}

impl From<salp_protocol::ExportFormat> for ArchiveFormat {
    fn from(format: salp_protocol::ExportFormat) -> Self {
        match format {
            salp_protocol::ExportFormat::Mcaddon => Self::Mcaddon,
            salp_protocol::ExportFormat::Mcpack => Self::Mcpack,
            salp_protocol::ExportFormat::Mcworld => Self::Mcworld,
            salp_protocol::ExportFormat::Mctemplate => Self::Mctemplate,
        }
    }
}

impl From<ArchiveFormat> for salp_protocol::ExportFormat {
    fn from(format: ArchiveFormat) -> Self {
        match format {
            ArchiveFormat::Mcaddon => Self::Mcaddon,
            ArchiveFormat::Mcpack => Self::Mcpack,
            ArchiveFormat::Mcworld => Self::Mcworld,
            ArchiveFormat::Mctemplate => Self::Mctemplate,
        }
    }
}

#[derive(Subcommand, Debug)]
pub enum WorldAction {
    /// List project worlds and detected com.mojang paths
    List,
    /// Push a project world into the Minecraft worlds folder
    Push {
        #[arg(long)]
        world: Option<String>,
        /// Replace an existing destination without prompting
        #[arg(long)]
        force: bool,
        /// Show the planned synchronization without changing either world
        #[arg(long)]
        dry_run: bool,
        /// Preserve an existing destination beside the world before replacing it
        #[arg(long)]
        backup: bool,
    },
    /// Pull a Minecraft world into the project
    Pull {
        #[arg(long)]
        world: Option<String>,
        /// Replace an existing destination without prompting
        #[arg(long)]
        force: bool,
        /// Show the planned synchronization without changing either world
        #[arg(long)]
        dry_run: bool,
        /// Preserve an existing destination beside the world before replacing it
        #[arg(long)]
        backup: bool,
    },
}

#[derive(Subcommand, Debug)]
pub enum ServerAction {
    /// Start the server and attach its console (the default)
    Launch,
    /// Save the world and stop the server, also when another Salp process runs it
    Stop,
    /// Show the server state, version, world and join address
    Status,
    /// List the newest and downloaded server versions
    Versions {
        #[arg(long, value_parser = wire::<salp_bds::MinecraftEdition>)]
        edition: Option<salp_bds::MinecraftEdition>,
    },
    /// Show or change server options
    Config(ServerConfigArgs),
    /// List, push, create or select server worlds
    World {
        #[command(subcommand)]
        action: Option<ServerWorldAction>,
    },
}

#[derive(clap::Args, Debug)]
pub struct ServerConfigArgs {
    /// Minecraft edition: stable or preview
    #[arg(long, value_parser = wire::<salp_bds::MinecraftEdition>)]
    pub edition: Option<salp_bds::MinecraftEdition>,
    /// Exact server version such as 1.21.120.4, or `latest`
    #[arg(long = "server-version")]
    pub server_version: Option<String>,
    #[arg(long)]
    pub port: Option<u16>,
    /// survival, creative or adventure
    #[arg(long, value_parser = wire::<salp_bds::BdsGameMode>)]
    pub gamemode: Option<salp_bds::BdsGameMode>,
    /// peaceful, easy, normal or hard
    #[arg(long, value_parser = wire::<salp_bds::BdsDifficulty>)]
    pub difficulty: Option<salp_bds::BdsDifficulty>,
    /// After builds: project (as in Minecraft), or only for the server: smart, reload, restart or manual
    #[arg(long, value_parser = server_reload)]
    pub reload: Option<ServerReload>,
    #[arg(long)]
    pub cheats: Option<bool>,
    /// Make every joining player an operator
    #[arg(long)]
    pub operator: Option<bool>,
    /// Virtual machine memory in GiB (macOS)
    #[arg(long)]
    pub memory: Option<u32>,
    /// Virtual machine CPU count (macOS)
    #[arg(long)]
    pub cpus: Option<u32>,
}

#[derive(Subcommand, Debug)]
pub enum ServerWorldAction {
    /// List server worlds and worlds that can be pushed
    List,
    /// Copy a project or Minecraft world (name or folder path) to the server
    Push {
        source: String,
        /// Server world name (defaults to the source folder name)
        #[arg(long)]
        name: Option<String>,
        /// Replace a server world with the same name
        #[arg(long)]
        replace: bool,
    },
    /// Create a new normal, flat or void test world
    Create {
        name: String,
        #[arg(long, value_parser = wire::<salp_bds::BdsWorldKind>)]
        kind: Option<salp_bds::BdsWorldKind>,
    },
    /// Make a world the server world (restarts a running server onto it)
    Use { name: String },
}

/// The server's own reload policy; `None` follows the project's.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ServerReload(pub Option<salp_bds::ReloadPolicy>);

fn server_reload(value: &str) -> Result<ServerReload, String> {
    if value.eq_ignore_ascii_case("project") {
        return Ok(ServerReload(None));
    }
    wire(value).map(|policy| ServerReload(Some(policy)))
}

/// Parse a lowercase wire enum value, e.g. `preview` or `flat`.
fn wire<T: serde::de::DeserializeOwned>(value: &str) -> Result<T, String> {
    salp_json::from_value(serde_json::Value::String(value.to_ascii_lowercase()))
        .map_err(|_| format!("`{value}` is not a valid value"))
}

#[derive(Subcommand, Debug)]
pub enum DataAction {
    /// Rebuild the data on every save, and show it in a running Salp
    Dev {
        /// The checkout of https://github.com/salplabs/data
        #[arg(default_value = ".")]
        dir: PathBuf,
    },
    /// Check the data, and what Salp says about its example files
    Test {
        /// The checkout of https://github.com/salplabs/data
        #[arg(default_value = ".")]
        dir: PathBuf,
        /// Write the `.expected` files instead of comparing them
        #[arg(long)]
        update: bool,
    },
    /// Write the file Salp loads
    #[command(hide = true)]
    Build {
        #[arg(default_value = ".")]
        dir: PathBuf,
        #[arg(long, value_name = "FILE")]
        out: PathBuf,
    },
}

#[derive(Subcommand, Debug)]
pub enum ExtensionAction {
    /// Create `salp/extensions/<name>/` with a hello loader stub
    Create {
        /// Extension directory and id
        name: String,
    },
    /// List the extensions installed in the project
    List,
}

/// Each channel also receives newer releases of the more stable channels.
/// An installation remembers the last channel chosen with `--stable`,
/// `--beta` or `--nightly`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum UpgradeChannel {
    Stable,
    Beta,
    Nightly,
}

impl UpgradeChannel {
    /// The channel selected by the mutually exclusive upgrade flags.
    pub(crate) fn from_flags(stable: bool, beta: bool, nightly: bool) -> Option<Self> {
        match (stable, beta, nightly) {
            (true, _, _) => Some(Self::Stable),
            (_, true, _) => Some(Self::Beta),
            (_, _, true) => Some(Self::Nightly),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, ValueEnum)]
pub enum CompletionShell {
    Bash,
    Zsh,
    Fish,
    PowerShell,
}
#[derive(clap::Args, Debug)]
pub struct CreateArgs {
    /// New project directory name, or `.` for the current directory
    pub name: Option<String>,
    /// Replace an existing project directory
    #[arg(long)]
    pub force: bool,
    /// Project type to create; repeat or comma-separate to combine their packs.
    /// Without one, a terminal asks and otherwise the first type is created.
    #[arg(
        long = "type",
        value_name = "ID",
        value_delimiter = ',',
        action = clap::ArgAction::Append,
        value_parser = crate::tools::create_type_parser(),
    )]
    pub project_types: Vec<String>,
    /// Make the Behavior Pack depend on the Resource Pack.
    #[arg(long)]
    pub behavior_depends_on_resource: bool,
    /// Make the Resource Pack depend on the Behavior Pack.
    #[arg(long)]
    pub resource_depends_on_behavior: bool,
    /// Project description.
    #[arg(long)]
    pub description: Option<String>,
    /// Project author.
    #[arg(long)]
    pub author: Option<String>,
    /// Explicit lowercase project namespace.
    #[arg(long)]
    pub namespace: Option<String>,
    /// Bedrock target version.
    #[arg(long)]
    pub target_version: Option<String>,
    /// Experimental gameplay flag to enable. Repeat for multiple flags.
    #[arg(long = "experimental-gameplay", action = clap::ArgAction::Append)]
    pub experimental_gameplay: Vec<String>,
    /// Singleton individual-file preset to generate. Repeat for multiple presets.
    #[arg(long = "individual-file", action = clap::ArgAction::Append)]
    pub individual_files: Vec<String>,
    /// Configurable preset value in PRESET.KEY=VALUE form, when supported.
    #[arg(long = "individual-file-value", action = clap::ArgAction::Append)]
    pub individual_file_values: Vec<String>,
    /// PNG copied to every selected pack as pack_icon.png.
    #[arg(long)]
    pub icon: Option<String>,
    /// Put literal name and description values in generated manifests.
    #[arg(long)]
    pub add_manifest_metadata: bool,
    /// Mark the project as a BDS project.
    #[arg(long)]
    pub bds_project: bool,
    /// Disable interactive prompts.
    #[arg(long)]
    pub non_interactive: bool,
}

#[cfg(test)]
mod tests {
    use clap::Parser;

    use super::{
        server_reload, ArchiveFormat, Cli, CliBuildMode, CliDraftSide, CliLintCategory,
        CliLintFormat, Commands, DraftAction, ServerAction, ServerReload, ServerWorldAction,
        UpgradeChannel, WorldAction,
    };

    #[test]
    fn upgrade_channel_flags_are_exclusive() {
        let channel = |args: &[&str]| match Cli::try_parse_from(args).map(|cli| cli.command) {
            Ok(Commands::Upgrade {
                stable,
                beta,
                nightly,
                ..
            }) => Ok(UpgradeChannel::from_flags(stable, beta, nightly)),
            Ok(_) => panic!("expected upgrade"),
            Err(error) => Err(error.kind()),
        };
        assert_eq!(channel(&["salp", "upgrade"]), Ok(None));
        assert_eq!(
            channel(&["salp", "upgrade", "--beta"]),
            Ok(Some(UpgradeChannel::Beta))
        );
        assert_eq!(
            channel(&["salp", "upgrade", "--stable", "--downgrade"]),
            Ok(Some(UpgradeChannel::Stable))
        );
        for flags in [["--beta", "--nightly"], ["--stable", "--nightly"]] {
            assert_eq!(
                channel(&["salp", "upgrade", flags[0], flags[1]]),
                Err(clap::error::ErrorKind::ArgumentConflict)
            );
        }
    }

    #[test]
    fn draft_commands_take_files_and_options_in_any_place() {
        let parse = |args: &[&str]| Cli::try_parse_from(args).unwrap();
        assert!(matches!(
            parse(&["salp", "draft", "discard", "moth"]).command,
            Commands::Draft {
                action: DraftAction::Reject { .. },
                ..
            }
        ));
        let cli = parse(&[
            "salp",
            "draft",
            "keep",
            "moth",
            "BP/a.json",
            "--prefer",
            "draft",
            "--json",
        ]);
        assert_eq!(cli.json_command(), Some("draft"));
        assert!(matches!(
            cli.command,
            Commands::Draft {
                action: DraftAction::Keep {
                    prefer: Some(CliDraftSide::Draft),
                    ref paths,
                    ..
                },
                ..
            } if paths == &["BP/a.json"]
        ));
        assert!(matches!(
            parse(&["salp", "dev", "--draft", "moth"]).command,
            Commands::Dev { draft: Some(draft), .. } if draft == "moth"
        ));
    }

    #[test]
    fn parses_lsp_command() {
        let cli = Cli::try_parse_from(["salp", "lsp"]).expect("lsp command should parse");
        assert!(matches!(cli.command, Commands::Lsp));
    }

    #[test]
    fn check_and_legacy_lint_accept_the_same_validation_options() {
        for command in ["check", "lint"] {
            let cli = Cli::try_parse_from([
                "salp",
                command,
                "BP/entities",
                "--config",
                "custom.json",
                "--fix",
                "--unsafe-fixes",
                "--category",
                "language",
                "--category",
                "plugin",
                "--format",
                "github",
                "--deny-warnings",
                "--timings",
                "--no-cache",
                "-q",
                "--watch",
            ])
            .unwrap();
            let (Commands::Check(args) | Commands::Lint(args)) = cli.command else {
                panic!("expected a project validation command");
            };
            assert_eq!(args.config, "custom.json");
            assert_eq!(args.paths, ["BP/entities"]);
            assert!(args.fix && args.unsafe_fixes && args.deny_warnings && args.timings);
            assert!(args.no_cache && args.quiet && args.watch);
            assert!(matches!(
                args.categories.as_slice(),
                [CliLintCategory::Language, CliLintCategory::Plugin]
            ));
            assert_eq!(args.format, CliLintFormat::Github);
            for json_flag in [vec!["--json"], vec!["--format", "json"]] {
                let cli =
                    Cli::try_parse_from(["salp", command].into_iter().chain(json_flag)).unwrap();
                assert_eq!(cli.json_command(), Some(command));
            }
            assert!(Cli::try_parse_from(["salp", command, "--json", "--format", "json"]).is_err());
        }
    }

    #[test]
    fn help_and_completions_advertise_check() {
        use clap::CommandFactory;
        let mut command = Cli::command();
        let help = command.render_help().to_string();
        assert!(
            help.lines()
                .any(|line| line.trim_start().starts_with("check ")),
            "{help}"
        );
        assert!(
            !help
                .lines()
                .any(|line| line.trim_start().starts_with("lint ")),
            "{help}"
        );
        assert!(command.find_subcommand("lint").unwrap().is_hide_set());
        let completion = crate::tools::completions::completion_command();
        assert!(completion.find_subcommand("check").is_some());
        assert!(completion.find_subcommand("check-data").is_none());
        assert!(completion.find_subcommand("lint").is_none());
        for shell in [
            clap_complete::Shell::Bash,
            clap_complete::Shell::Zsh,
            clap_complete::Shell::Fish,
            clap_complete::Shell::PowerShell,
        ] {
            let mut output = Vec::new();
            clap_complete::generate(shell, &mut completion.clone(), "salp", &mut output);
            let output = String::from_utf8(output).unwrap();
            assert!(output.contains("check"), "{shell}: {output}");
        }
    }

    #[test]
    fn dev_watches_unless_once_is_requested() {
        for args in [vec!["salp", "dev"], vec!["salp", "dev", "--watch"]] {
            let cli = Cli::try_parse_from(args).unwrap();
            assert!(matches!(cli.command, Commands::Dev { once: false, .. }));
        }
        let cli = Cli::try_parse_from(["salp", "dev", "--once"]).unwrap();
        assert!(matches!(cli.command, Commands::Dev { once: true, .. }));
        assert!(Cli::try_parse_from(["salp", "dev", "--once", "--watch"]).is_err());
    }

    #[test]
    fn parses_export_formats_packs_and_the_bundle_alias() {
        for (format, name) in [
            (ArchiveFormat::Mcworld, "mcworld"),
            (ArchiveFormat::Mctemplate, "mctemplate"),
        ] {
            let output = format!("out.{name}");
            let cli = Cli::try_parse_from([
                "salp", "export", "--format", name, "--world", "demo", "--output", &output,
                "--watch",
            ])
            .expect("world export should parse");
            assert!(matches!(
                cli.command,
                Commands::Export {
                    format: Some(parsed),
                    world: Some(world),
                    output: Some(path),
                    watch: true,
                    ..
                } if parsed == format && world == "demo" && path == output
            ));
        }

        let cli = Cli::try_parse_from(["salp", "bundle"]).expect("bundle stays an alias");
        assert!(matches!(
            cli.command,
            Commands::Export {
                format: None,
                packs: None,
                world: None,
                ..
            }
        ));

        let cli = Cli::try_parse_from([
            "salp",
            "export",
            "--format",
            "mcpack",
            "--packs",
            "behaviorPack,resourcePack",
            "--export-channel",
            "pr-1",
            "--export-version",
            "1.2.3",
            "--export-state",
            "state.json",
        ])
        .unwrap();
        let Commands::Export {
            format,
            packs,
            channel,
            min_version,
            state,
            ..
        } = cli.command
        else {
            panic!("expected export");
        };
        assert_eq!(format, Some(ArchiveFormat::Mcpack));
        assert_eq!(packs.unwrap(), ["behaviorPack", "resourcePack"]);
        assert_eq!(channel.as_deref(), Some("pr-1"));
        assert_eq!(min_version.as_deref(), Some("1.2.3"));
        assert_eq!(state.as_deref(), Some("state.json"));

        let export = |args: &[&str]| Cli::try_parse_from([&["salp", "export"], args].concat());
        assert!(matches!(
            export(&["--no-channel"]).unwrap().command,
            Commands::Export {
                channel: None,
                no_channel: true,
                ..
            }
        ));
        assert!(export(&["--no-channel", "--channel", "beta"]).is_err());
    }

    #[test]
    fn parses_version_changes() {
        use crate::tools::VersionChange;
        let parse = |change: &str| {
            Cli::try_parse_from(["salp", "version", change]).map(|cli| match cli.command {
                Commands::Version { change, .. } => change,
                _ => panic!("expected version"),
            })
        };
        assert_eq!(parse("minor").unwrap(), Some(VersionChange::Minor));
        assert_eq!(
            parse("1.2.3").unwrap(),
            Some(VersionChange::Exact([1, 2, 3]))
        );
        let error = parse("1.2").unwrap_err().to_string();
        assert!(error.contains("patch, minor, major"), "{error}");
    }

    #[test]
    fn create_type_is_checked_against_the_catalog() {
        let cli = Cli::try_parse_from(["salp", "create", "demo", "--type", "behavior,skins"])
            .expect("catalog types should parse");
        let Commands::Create(args) = cli.command else {
            panic!("expected create");
        };
        assert_eq!(args.project_types, ["behavior", "skins"]);

        let error = Cli::try_parse_from(["salp", "create", "demo", "--type", "adon"]).unwrap_err();
        assert_eq!(error.kind(), clap::error::ErrorKind::InvalidValue);
        let message = error.to_string();
        assert!(
            message.contains("a similar value exists: 'addon'"),
            "{message}"
        );
        for id in ["addon", "resources", "behavior", "skins", "world"] {
            assert!(message.contains(id), "{message}");
        }
    }

    #[test]
    fn parses_typed_build_mode() {
        let cli = Cli::try_parse_from(["salp", "build", "--mode", "debug"])
            .expect("typed mode should parse");
        assert!(matches!(
            cli.command,
            Commands::Build {
                mode: Some(CliBuildMode::Debug),
                ..
            }
        ));
        assert!(Cli::try_parse_from(["salp", "build", "--mode", "dev"]).is_err());
    }

    #[test]
    fn each_command_defaults_its_profile_and_targets_repeat() {
        let cli = Cli::try_parse_from(["salp", "build"]).unwrap();
        assert!(
            matches!(&cli.command, Commands::Build { profile, mode: None, .. } if profile == "release")
        );
        let cli = Cli::try_parse_from([
            "salp",
            "dev",
            "--profile",
            "server",
            "--target",
            "minecraft",
            "--target",
            "dist",
        ])
        .unwrap();
        assert!(matches!(
            &cli.command,
            Commands::Dev { profile, targets, .. }
                if profile == "server" && targets == &["minecraft", "dist"]
        ));
        let cli = Cli::try_parse_from(["salp", "dev", "--timings"]).unwrap();
        assert!(
            matches!(&cli.command, Commands::Dev { profile, timings: true, .. } if profile == "dev")
        );
        let cli = Cli::try_parse_from(["salp", "ci"]).unwrap();
        assert!(matches!(&cli.command, Commands::Ci(args) if args.profile == "ci"));
        let cli = Cli::try_parse_from(["salp", "ci", "init", "--json"]).unwrap();
        assert_eq!(cli.json_command(), Some("ci init"));
        assert!(Cli::try_parse_from(["salp", "ci", "--no-check", "init"]).is_err());
    }

    #[test]
    fn exports_take_versions_from_one_place() {
        let export = |flags: &[&str]| {
            Cli::try_parse_from([&["salp", "export"], flags].concat()).map(|cli| cli.command)
        };
        assert!(export(&["--build-number", "7", "--build-scope", "gitlab:1"]).is_ok());
        for flags in [
            &["--build-number", "7"][..],
            &["--build-number", "7", "--build-scope", "a", "--state", "b"],
        ] {
            assert!(export(flags).is_err(), "{flags:?}");
        }
    }

    #[test]
    fn server_launches_without_a_subcommand() {
        let cli = Cli::try_parse_from(["salp", "server"]).unwrap();
        assert!(matches!(cli.command, Commands::Server { action: None, .. }));
        let cli = Cli::try_parse_from(["salp", "dev", "--server", "--accept-eula"]).unwrap();
        assert!(matches!(
            cli.command,
            Commands::Dev {
                server: true,
                accept_eula: true,
                ..
            }
        ));
        assert!(Cli::try_parse_from(["salp", "dev", "--server", "--once"]).is_err());
        // A profile that targets `server` runs the server without `--server`.
        assert!(
            Cli::try_parse_from(["salp", "dev", "--profile", "server", "--accept-eula"]).is_ok()
        );
    }

    #[test]
    fn parses_server_world_and_config_values() {
        let cli =
            Cli::try_parse_from(["salp", "server", "world", "create", "Sky", "--kind", "void"])
                .unwrap();
        assert!(matches!(
            cli.command,
            Commands::Server {
                action: Some(ServerAction::World {
                    action: Some(ServerWorldAction::Create {
                        kind: Some(salp_bds::BdsWorldKind::Void),
                        ..
                    })
                }),
                ..
            }
        ));
        let cli = Cli::try_parse_from([
            "salp",
            "server",
            "config",
            "--edition",
            "preview",
            "--server-version",
            "latest",
        ])
        .unwrap();
        let Commands::Server {
            action: Some(ServerAction::Config(args)),
            ..
        } = cli.command
        else {
            panic!("config should parse");
        };
        assert_eq!(args.edition, Some(salp_bds::MinecraftEdition::Preview));
        assert!(Cli::try_parse_from(["salp", "server", "config", "--edition", "nightly"]).is_err());
        assert_eq!(server_reload("project"), Ok(ServerReload(None)));
        assert_eq!(
            server_reload("manual"),
            Ok(ServerReload(Some(salp_bds::ReloadPolicy::Manual)))
        );
        assert!(server_reload("off").is_err());
    }

    #[test]
    fn doctor_is_not_a_subcommand() {
        assert!(Cli::try_parse_from(["salp", "doctor"]).is_err());
    }

    #[test]
    fn parses_force_for_world_push_and_pull() {
        let push = Cli::try_parse_from(["salp", "world", "push", "--force", "--dry-run"])
            .expect("world push flags should parse");
        assert!(matches!(
            push.command,
            Commands::World {
                action: WorldAction::Push {
                    force: true,
                    dry_run: true,
                    ..
                },
                ..
            }
        ));

        let pull = Cli::try_parse_from(["salp", "world", "pull", "--force", "--backup"])
            .expect("world pull flags should parse");
        assert!(matches!(
            pull.command,
            Commands::World {
                action: WorldAction::Pull {
                    force: true,
                    backup: true,
                    ..
                },
                ..
            }
        ));
    }
}
