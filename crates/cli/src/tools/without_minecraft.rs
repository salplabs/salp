//! Where `salp dev` tests on a computer without Minecraft: asked once, then
//! remembered for the computer.

use std::io::{BufRead, IsTerminal, Write};

use miette::{IntoDiagnostic, Result};
use salp_project_config::target::FALLBACK_TARGET;
use salp_project_config::TargetName;
use salp_protocol::{BdsRuntimeKind, MachineTarget, WithoutMinecraft};

use super::{ui, ProjectRoot};

/// What the prompt or an earlier answer decided.
pub(crate) struct Choice {
    pub place: WithoutMinecraft,
    /// Just given, so not remembered yet.
    pub fresh: bool,
}

/// Where to test instead of Minecraft, or `None` when builds reach it, it was
/// turned off or pointed elsewhere, or nobody is there to ask. `again` asks
/// even when an answer is remembered.
pub(crate) fn choose(project: &ProjectRoot, again: bool, quiet: bool) -> Result<Option<Choice>> {
    let stdin = std::io::stdin();
    let interactive = stdin.is_terminal() && std::io::stdout().is_terminal();
    if again && !interactive {
        miette::bail!("--choose asks a question, so it needs a terminal");
    }
    let settings = salp_world::read_machine_settings();
    let found =
        salp_service::machine_target_resolver(project.path.as_str()).resolve(TargetName::Minecraft);
    if let Some(folder) = found {
        if again {
            println!(
                "{} Minecraft is on this computer, so builds go to {}",
                ui::label("Nothing to choose:"),
                ui::path(folder)
            );
        }
        return Ok(None);
    }
    // A wrong folder is worth fixing, which the fallback's warning says.
    if !interactive
        || settings.minecraft != MachineTarget::Auto
        || std::env::var_os("SALP_COM_MOJANG_PATH").is_some()
    {
        return Ok(None);
    }
    match settings.without_minecraft {
        Some(place) if !again => {
            if !quiet && place != WithoutMinecraft::Folder {
                println!(
                    "{} {} (change with `salp dev --choose`)",
                    ui::heading("Testing on:"),
                    name(place)
                );
            }
            Ok(Some(Choice {
                place,
                fresh: false,
            }))
        }
        _ if quiet && !again => Ok(None),
        _ => {
            let server = salp_bds::host_runtime().0 != BdsRuntimeKind::Unsupported;
            Ok(ask(server, &mut stdin.lock(), &mut std::io::stdout())?
                .map(|place| Choice { place, fresh: true }))
        }
    }
}

/// Use `place` from now on.
pub(crate) fn remember(place: WithoutMinecraft) {
    let mut settings = salp_world::read_machine_settings();
    settings.without_minecraft = Some(place);
    if let Err(error) = salp_world::write_machine_settings(&settings) {
        eprintln!(
            "{}",
            ui::warning(format!("Your choice was not saved: {error}"))
        );
    }
}

fn name(place: WithoutMinecraft) -> &'static str {
    match place {
        WithoutMinecraft::Server => "Dedicated Server",
        WithoutMinecraft::Device => "Send to Device",
        WithoutMinecraft::Folder => "Only build",
    }
}

/// `None` when the input ends without an answer. `server` is whether this
/// computer can run one.
fn ask(
    server: bool,
    input: &mut impl BufRead,
    output: &mut impl Write,
) -> Result<Option<WithoutMinecraft>> {
    let places = [
        (
            WithoutMinecraft::Server,
            "phones, tablets and consoles join over your network".to_owned(),
        ),
        (
            WithoutMinecraft::Device,
            "scan a QR code and install each build on a phone or tablet".to_owned(),
        ),
        (
            WithoutMinecraft::Folder,
            format!("packs go to {FALLBACK_TARGET}"),
        ),
    ];
    let places = &places[usize::from(!server)..];
    writeln!(
        output,
        "Minecraft wasn't found on this computer. Where do you want to test?"
    )
    .into_diagnostic()?;
    for (index, (place, about)) in places.iter().enumerate() {
        writeln!(output, "  {}  {:<16}  {about}", index + 1, name(*place)).into_diagnostic()?;
    }
    loop {
        write!(output, "Choose 1 to {} [1]: ", places.len()).into_diagnostic()?;
        output.flush().into_diagnostic()?;
        let mut answer = String::new();
        if input.read_line(&mut answer).into_diagnostic()? == 0 {
            writeln!(output).into_diagnostic()?;
            return Ok(None);
        }
        let chosen = match answer.trim() {
            "" => Some(1),
            answer => answer.parse::<usize>().ok(),
        };
        if let Some((place, _)) = chosen
            .and_then(|number| number.checked_sub(1))
            .and_then(|index| places.get(index))
        {
            return Ok(Some(*place));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn answer(server: bool, input: &str) -> (Option<WithoutMinecraft>, String) {
        let mut output = Vec::new();
        let place = ask(server, &mut input.as_bytes(), &mut output).unwrap();
        (place, String::from_utf8(output).unwrap())
    }

    #[test]
    fn asks_until_a_listed_place_is_chosen() {
        assert_eq!(answer(true, "\n").0, Some(WithoutMinecraft::Server));
        assert_eq!(answer(true, "2\n").0, Some(WithoutMinecraft::Device));
        assert_eq!(
            answer(true, "0\n4\nx\n3\n").0,
            Some(WithoutMinecraft::Folder)
        );
        assert_eq!(answer(true, "9\n").0, None);
    }

    #[test]
    fn leaves_the_server_out_where_none_can_run() {
        let (place, output) = answer(false, "1\n");
        assert_eq!(place, Some(WithoutMinecraft::Device));
        assert!(!output.contains("Dedicated Server"), "{output}");
    }
}
