use clap::{Command, CommandFactory};
use clap_complete::{generate, Shell};
use miette::Result;

use crate::cli::{Cli, CompletionShell};

pub fn run(shell: CompletionShell) -> Result<()> {
    let mut cmd = completion_command();
    let bin_name = "salp";
    let mut script = Vec::new();
    match shell {
        CompletionShell::Bash => generate(Shell::Bash, &mut cmd, bin_name, &mut script),
        CompletionShell::Zsh => generate(Shell::Zsh, &mut cmd, bin_name, &mut script),
        CompletionShell::Fish => generate(Shell::Fish, &mut cmd, bin_name, &mut script),
        CompletionShell::PowerShell => generate(Shell::PowerShell, &mut cmd, bin_name, &mut script),
    }
    crate::output::write(&script)
}

/// Static completion generators include hidden subcommands. Keep compatibility
/// and installer entry points out of the advertised command tree.
pub(crate) fn completion_command() -> Command {
    let definition = Cli::command();
    Command::new("salp")
        .version(env!("CARGO_PKG_VERSION"))
        .args(definition.get_arguments().cloned())
        .subcommands(
            definition
                .get_subcommands()
                .filter(|command| !command.is_hide_set())
                .cloned(),
        )
}
