#[macro_use]
mod output;

mod cli;
mod native_host;
mod tools;

use clap::Parser;
use miette::Result;
use salp_protocol::ExportChannel;

use cli::{Cli, Commands};

fn main() -> std::process::ExitCode {
    // Help, version and argument errors need no worker threads.
    let cli = Cli::parse();
    let runtime = tokio::runtime::Runtime::new().expect("failed to start the CLI runtime");
    let json_command = cli.json_command();
    // Later steps read the files that `salp ci` writes, not its output.
    let finishes = matches!(&cli.command, Commands::Ci(args) if args.action.is_none());
    // The language server reports compiles as LSP progress instead.
    if !matches!(cli.command, Commands::Lsp) {
        salp_extension_host::observe_compilation(|extension| {
            eprintln!(
                "{} extension `{extension}` (first use of this version)",
                tools::ui::label("Compiling")
            );
        });
    }
    // Keep the command on this stack. Passing it by value through the
    // output watcher would make Tokio box the entire command future.
    let result = runtime.block_on(output::until_closed(std::pin::pin!(run(cli)), finishes));
    if let Err(err) = result {
        runtime.block_on(tools::server::stop_started());
        if let Some(command) = json_command.filter(|_| {
            err.downcast_ref::<tools::report::ReportedFailure>()
                .is_none()
        }) {
            let _ = tools::report::failure(command, &err);
        }
        // miette's fancy, source-spanned diagnostics render via Debug, not Display.
        eprintln!("{err:?}");
        return std::process::ExitCode::FAILURE;
    }
    std::process::ExitCode::SUCCESS
}

async fn run(cli: Cli) -> Result<()> {
    // Project utilities only use local config/files. Avoid loading the full
    // Bedrock resource for them, and keep them usable while it is unavailable.
    if !matches!(
        &cli.command,
        Commands::Fmt { .. }
            | Commands::Clean { .. }
            | Commands::Extension { .. }
            | Commands::Completions { .. }
            | Commands::Upgrade { .. }
            | Commands::Server { .. }
            | Commands::Data { .. }
    ) {
        use miette::IntoDiagnostic;
        salp_bedrock_data::BedrockDataHandle::current().into_diagnostic()?;
    }
    let check_command = if matches!(&cli.command, Commands::Lint(_)) {
        "lint"
    } else {
        "check"
    };
    match cli.command {
        Commands::CheckData => {
            use miette::IntoDiagnostic;
            // Installers and `salp upgrade` trust this exit code, so it reads
            // everything hosts decode lazily on first use: every compiled
            // artifact, every lightning declaration, the catalog and the
            // resources that requests parse.
            let data = salp_bedrock_data::BedrockDataHandle::current().into_diagnostic()?;
            salp_bedrock_catalog::compiled::check(&data).map_err(|error| miette::miette!(error))?;
            salp_bedrock::compiled::check(&data).map_err(|error| miette::miette!(error))?;
            salp_bedrock::LightningResources::new(data.arc())
                .validate_lightning_caches()
                .into_diagnostic()?;
            salp_bedrock_catalog::BedrockCatalog::bundled().into_diagnostic()?;
            salp_mcfunction::CommandCatalog::bundled().into_diagnostic()?;
            data.read_block_models().into_diagnostic()?;
            salp_bedrock_data::pack_definitions().into_diagnostic()?;
            salp_bedrock_data::experimental_gameplay_definitions().into_diagnostic()?;
            salp_bedrock_data::format_versions().into_diagnostic()?;
            Ok(())
        }
        Commands::Create(args) => {
            let cli::CreateArgs {
                name,
                force,
                project_types,
                behavior_depends_on_resource,
                resource_depends_on_behavior,
                description,
                author,
                namespace,
                target_version,
                experimental_gameplay,
                individual_files,
                individual_file_values,
                icon,
                add_manifest_metadata,
                bds_project,
                non_interactive,
            } = *args;
            tools::create(
                name,
                force,
                project_types,
                behavior_depends_on_resource,
                resource_depends_on_behavior,
                description,
                author,
                namespace,
                target_version,
                experimental_gameplay,
                individual_files,
                individual_file_values,
                icon,
                add_manifest_metadata,
                bds_project,
                non_interactive,
            )
            .await
        }
        Commands::Build {
            profile,
            mode,
            config,
            draft,
            targets,
            strict,
            timings,
            no_cache,
            overwrite,
            quiet,
            json,
        } => {
            tools::build(
                tools::BuildFlags {
                    profile,
                    mode: mode.map(Into::into),
                    config,
                    draft,
                    targets,
                    strict,
                    timings,
                    no_cache,
                    overwrite,
                    memory_outputs: false,
                    json_command: json.then_some("build"),
                },
                quiet,
            )
            .await
        }
        Commands::Dev {
            profile,
            mode,
            config,
            draft,
            targets,
            strict,
            watch: _,
            once,
            timings,
            no_cache,
            overwrite,
            quiet,
            json,
            server,
            choose,
            accept_eula,
            reload,
        } => {
            tools::dev(
                tools::BuildFlags {
                    profile,
                    mode: mode.map(Into::into),
                    config,
                    draft,
                    targets,
                    strict,
                    timings,
                    no_cache,
                    overwrite,
                    memory_outputs: true,
                    json_command: json.then_some("dev"),
                },
                !once,
                quiet,
                server.then_some(tools::DevServer { accept_eula }),
                choose,
                accept_eula,
                reload,
            )
            .await
        }
        Commands::Export {
            profile,
            mode,
            config,
            format,
            packs,
            world,
            output,
            channel,
            no_channel,
            min_version,
            state,
            build_number,
            build_scope,
            label,
            strict,
            no_cache,
            watch,
            quiet,
            json,
        } => {
            let history = match (build_number, build_scope) {
                (Some(number), Some(scope)) => tools::Versions::Build { scope, number },
                _ => tools::Versions::History {
                    named: state.is_some(),
                    path: match state {
                        Some(path) => path.into(),
                        None => salp_export::native_state_path()?,
                    },
                },
            };
            tools::export(tools::ExportArgs {
                no_cache,
                folder: None,
                label,
                profile,
                mode: mode.map(Into::into),
                config,
                format,
                world,
                packs,
                output,
                channel: match no_channel {
                    true => Some(ExportChannel::Off),
                    false => channel.map(ExportChannel::Named),
                },
                min_version,
                versions: history,
                strict,
                watch,
                quiet,
                json,
            })
            .await
        }
        Commands::Version {
            change,
            config,
            json,
        } => tools::version(change, &config, json).await,
        Commands::Ci(cli::CiArgs {
            action: Some(cli::CiAction::Init { config, json }),
            ..
        }) => tools::ci_init(&config, json).await,
        Commands::Ci(args) => {
            tools::ci(tools::CiArgs {
                profile: args.profile,
                config: args.config,
                output: args.output,
                no_check: args.no_check,
                no_exports: args.no_exports,
                deny_warnings: args.deny_warnings,
                channel: args.channel,
                build_number: args.build_number,
                build_scope: args.build_scope,
                label: args.label,
                base: args.base,
                no_cache: args.no_cache,
                json: args.json,
            })
            .await
        }
        Commands::Check(args) | Commands::Lint(args) => {
            let cli::CheckArgs {
                config,
                paths,
                fix,
                unsafe_fixes,
                categories,
                format,
                json,
                deny_warnings,
                timings,
                no_cache,
                quiet,
                watch,
            } = args;
            tools::lint(tools::LintArgs {
                command: check_command,
                config,
                paths,
                fix: if unsafe_fixes {
                    salp_protocol::LintFixMode::All
                } else if fix {
                    salp_protocol::LintFixMode::Safe
                } else {
                    salp_protocol::LintFixMode::None
                },
                categories: categories.into_iter().map(Into::into).collect(),
                format: if json {
                    cli::CliLintFormat::Json
                } else {
                    format
                },
                deny_warnings,
                timings,
                no_cache,
                quiet,
                watch,
            })
            .await
        }
        Commands::Draft {
            action,
            config,
            json,
        } => tools::draft(action, &config, json).await,
        // stdout is reserved for JSON-RPC, as for `lsp`.
        Commands::Mcp { draft, config } => tools::mcp(draft, &config).await,
        Commands::Clean { config, cache } => tools::clean(&config, cache).await,
        Commands::Lsp => {
            use miette::IntoDiagnostic;
            // stdout is reserved for JSON-RPC; do not write normal CLI output here.
            salp_lsp::run_stdio().await.into_diagnostic()
        }
        Commands::Fmt {
            config,
            paths,
            check,
            json,
        } => {
            tools::fmt(tools::FormatArgs {
                config,
                paths,
                check,
                json,
            })
            .await
        }
        Commands::World {
            action,
            config,
            json,
        } => tools::world(action, &config, json).await,
        Commands::Server {
            action,
            config,
            accept_eula,
        } => tools::server(action, &config, accept_eula).await,
        Commands::Extension { action, config } => match action {
            cli::ExtensionAction::Create { name } => tools::create_extension(&name, &config).await,
            cli::ExtensionAction::List => tools::extension_status(&config).await,
        },
        Commands::Data { action } => tools::data(action).await,
        Commands::Completions { shell } => tools::completions(shell),
        Commands::Upgrade {
            check,
            stable,
            beta,
            nightly,
            downgrade,
        } => tools::upgrade(
            check,
            cli::UpgradeChannel::from_flags(stable, beta, nightly),
            downgrade,
        ),
    }
}
