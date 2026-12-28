//! Minecraft's own settings, `minecraftpe/options.txt`: one `name:value` per
//! line. Salp changes only those that connect worlds to it as they open.

use std::io::{Error, Result};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use salp_protocol::{
    MachineSettings, MachineTarget, MinecraftEdition, MinecraftInstall, MinecraftLauncher,
    MinecraftSetup, MINECRAFT_LINK_PORT,
};

use crate::installs::{detect_minecraft_installs, MinecraftTargets};

/// **Attach Debugger on Load** with `connect`, `localhost` and Salp's port.
fn wanted() -> [(&'static str, String); 4] {
    [
        (AUTO_ATTACH, "1".into()),
        // 0 is off, which Minecraft turns back into 1, and 2 is `listen`.
        ("script_debugger_attach_mode", "1".into()),
        ("script_debugger_host", "localhost".into()),
        (PORT, MINECRAFT_LINK_PORT.to_string()),
    ]
}
const AUTO_ATTACH: &str = "script_debugger_auto_attach";
const PORT: &str = "script_debugger_port";

/// Whether every Minecraft that builds may go to here connects its worlds to Salp.
pub fn minecraft_setup() -> MinecraftSetup {
    setup_of(&current_options_files())
}

/// Make it so. Minecraft writes its settings when it quits, so this changes
/// nothing while it runs.
pub fn set_up_minecraft() -> Result<MinecraftSetup> {
    let files = current_options_files();
    let setup = setup_of(&files);
    if !matches!(
        setup,
        MinecraftSetup::Needed | MinecraftSetup::OtherDebugger
    ) {
        return Ok(setup);
    }
    apply_options(&files, &wanted())
}

/// Opt in independently of auto-attach, even when another debugger owns the port.
pub fn enable_client_diagnostics() -> Result<MinecraftSetup> {
    apply_options(
        &current_options_files(),
        &[("serverbound_client_diagnostics_enabled", "1".into())],
    )
}

fn apply_options(files: &[PathBuf], settings: &[(&str, String)]) -> Result<MinecraftSetup> {
    if files.is_empty() {
        return Ok(MinecraftSetup::Unknown);
    }
    if minecraft_runs()? {
        return Ok(MinecraftSetup::Running);
    }
    for file in files {
        let options = std::fs::read(file)?;
        if let Some(changed) = updated(&options, settings) {
            replace(file, &changed)?;
        }
    }
    Ok(MinecraftSetup::Done)
}

fn setup_of(files: &[PathBuf]) -> MinecraftSetup {
    let options: Vec<_> = files
        .iter()
        .filter_map(|file| std::fs::read(file).ok())
        .collect();
    if options.is_empty() {
        return MinecraftSetup::Unknown;
    }
    let mut setup = MinecraftSetup::Done;
    for options in options {
        if connected(&options).is_none() {
            continue;
        }
        if serves_another(&options) {
            return MinecraftSetup::OtherDebugger;
        }
        setup = MinecraftSetup::Needed;
    }
    setup
}

/// Whether worlds reach some other debugger as they open. One that uses Salp's
/// port is only set up halfway, such as to listen there instead of connecting.
fn serves_another(options: &[u8]) -> bool {
    let has = |name: &str, wanted: &str| {
        options.split(|byte| *byte == b'\n').any(|line| {
            line.strip_prefix(name.as_bytes())
                .and_then(|rest| rest.strip_prefix(b":"))
                .is_some_and(|value| value.trim_ascii() == wanted.as_bytes())
        })
    };
    has(AUTO_ATTACH, "1") && !has(PORT, &MINECRAFT_LINK_PORT.to_string())
}

fn current_options_files() -> Vec<PathBuf> {
    options_files(
        &crate::machine::read_machine_settings(),
        &detect_minecraft_installs(),
    )
}

/// The settings of every install, and on Windows of every account, except of
/// an edition the user turned off.
fn options_files(settings: &MachineSettings, installs: &[MinecraftInstall]) -> Vec<PathBuf> {
    use salp_project_config::{TargetName, TargetResolver};

    let chosen = MinecraftTargets::resolve(settings, installs);
    let mut files: Vec<_> = installs
        .iter()
        .filter(|install| {
            let target = match install.edition {
                MinecraftEdition::Stable => &settings.minecraft,
                MinecraftEdition::Preview => &settings.minecraft_preview,
            };
            // Builds go to the folder of `SALP_COM_MOJANG_PATH` even then.
            *target != MachineTarget::Off || install.launcher == MinecraftLauncher::Environment
        })
        .map(|install| install.com_mojang.clone())
        .chain(
            [TargetName::Minecraft, TargetName::MinecraftPreview]
                .into_iter()
                .filter_map(|name| chosen.resolve(name))
                .map(PathBuf::from),
        )
        .flat_map(|com_mojang| options_in(&com_mojang))
        .collect();
    files.sort();
    files.dedup();
    files
}

fn options_in(com_mojang: &Path) -> Vec<PathBuf> {
    let mut folders = vec![com_mojang.to_path_buf()];
    // Packs live in `Users/Shared`, settings with each account.
    let shared = com_mojang
        .ancestors()
        .nth(2)
        .filter(|user| user.ends_with("Users/Shared"));
    if let Some(users) = shared.and_then(Path::parent) {
        folders.extend(
            std::fs::read_dir(users)
                .into_iter()
                .flatten()
                .flatten()
                .map(|user| user.path().join("games/com.mojang")),
        );
    }
    folders
        .into_iter()
        .map(|folder| folder.join("minecraftpe/options.txt"))
        .filter(|file| file.is_file())
        .collect()
}

/// `options` with the settings Salp needs, or `None` if it has them. Everything
/// else stays byte for byte.
fn connected(options: &[u8]) -> Option<Vec<u8>> {
    updated(options, &wanted())
}
fn updated(options: &[u8], wanted: &[(&str, String)]) -> Option<Vec<u8>> {
    let newline: &[u8] = if options.windows(2).any(|pair| pair == b"\r\n") {
        b"\r\n"
    } else {
        b"\n"
    };
    let mut missing: Vec<_> = wanted.iter().collect();
    let mut changed = false;
    let mut out = Vec::with_capacity(options.len() + 128);
    for line in options.split_inclusive(|byte| *byte == b'\n') {
        let text = line.trim_ascii_end();
        let known = wanted.iter().find(|(name, _)| {
            text.strip_prefix(name.as_bytes())
                .is_some_and(|rest| rest.starts_with(b":"))
        });
        let Some((name, value)) = known else {
            out.extend_from_slice(line);
            continue;
        };
        missing.retain(|(missing, _)| missing != name);
        if text[name.len() + 1..].trim_ascii() == value.as_bytes() {
            out.extend_from_slice(line);
        } else {
            changed = true;
            out.extend_from_slice(format!("{name}:{value}").as_bytes());
            out.extend_from_slice(&line[text.len()..]);
        }
    }
    for (name, value) in missing {
        changed = true;
        if !out.is_empty() && !out.ends_with(b"\n") {
            out.extend_from_slice(newline);
        }
        out.extend_from_slice(format!("{name}:{value}").as_bytes());
        out.extend_from_slice(newline);
    }
    changed.then_some(out)
}

/// Replace `file` in one step, also behind a link.
fn replace(file: &Path, bytes: &[u8]) -> Result<()> {
    let file = file.canonicalize()?;
    let temporary = file.with_extension("salp-tmp");
    std::fs::write(&temporary, bytes)?;
    std::fs::set_permissions(&temporary, std::fs::metadata(&file)?.permissions())?;
    std::fs::rename(&temporary, &file).inspect_err(|_| {
        let _ = std::fs::remove_file(&temporary);
    })?;
    Ok(())
}

/// Fails where that can't be found out: Minecraft would undo a change made
/// while it runs.
fn minecraft_runs() -> Result<bool> {
    let lists = |program: &str, arguments: &[&str], name: &str| {
        let mut command = Command::new(program);
        command.args(arguments).stdin(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let output = command
            .output()
            .ok()
            .filter(|output| output.status.success())
            .ok_or_else(|| Error::other("Can't tell whether Minecraft is running"))?;
        Ok(String::from_utf8_lossy(&output.stdout).contains(name))
    };
    if cfg!(windows) {
        let name = "Minecraft.Windows.exe";
        let filter = format!("IMAGENAME eq {name}");
        lists("tasklist", &["/NH", "/FO", "CSV", "/FI", &filter], name)
    } else {
        lists("ps", &["-A", "-o", "comm="], "mcpelauncher")
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn client_diagnostics_preserves_debugger_and_other_options() {
        let settings = [("serverbound_client_diagnostics_enabled", "1".into())];
        let result = super::updated(
            b"script_debugger_port:1234\r\nserverbound_client_diagnostics_enabled:0\r\n",
            &settings,
        )
        .unwrap();
        assert_eq!(
            result,
            b"script_debugger_port:1234\r\nserverbound_client_diagnostics_enabled:1\r\n"
        );
        assert!(super::updated(&result, &settings).is_none());
    }
    use super::*;

    #[test]
    fn changes_only_the_settings_that_connect_minecraft() {
        let options = b"mp_username:Al\xffex\r\nscript_debugger_auto_attach:0\r\nscript_debugger_auto_attach_timeout:0\r\nscript_debugger_attach_mode:2\r\nscript_debugger_port:19144\r\nlast";
        let changed = connected(options).unwrap();
        assert_eq!(
            changed,
            b"mp_username:Al\xffex\r\nscript_debugger_auto_attach:1\r\nscript_debugger_auto_attach_timeout:0\r\nscript_debugger_attach_mode:1\r\nscript_debugger_port:19155\r\nlast\r\nscript_debugger_host:localhost\r\n"
        );
        assert_eq!(connected(&changed), None);
        assert!(!serves_another(options) && !serves_another(&changed));
    }

    #[test]
    fn leaves_an_edition_alone_that_is_turned_off() {
        let temp = tempfile::tempdir().unwrap();
        let install = |edition, launcher, folder: &str| {
            let com_mojang = temp.path().join(folder);
            std::fs::create_dir_all(com_mojang.join("minecraftpe")).unwrap();
            std::fs::write(com_mojang.join("minecraftpe/options.txt"), "a:1\n").unwrap();
            MinecraftInstall {
                edition,
                launcher,
                com_mojang,
            }
        };
        let stable = install(MinecraftEdition::Stable, MinecraftLauncher::Uwp, "stable");
        let preview = install(MinecraftEdition::Preview, MinecraftLauncher::Uwp, "preview");
        let file = |install: &MinecraftInstall| install.com_mojang.join("minecraftpe/options.txt");
        let installs = [stable.clone(), preview.clone()];
        let mut settings = MachineSettings::default();
        let mut both = vec![file(&stable), file(&preview)];
        both.sort();
        assert_eq!(options_files(&settings, &installs), both);

        settings.minecraft_preview = MachineTarget::Off;
        assert_eq!(options_files(&settings, &installs), [file(&stable)]);

        settings.minecraft = MachineTarget::Off;
        assert!(options_files(&settings, &installs).is_empty());
        let environment = MinecraftInstall {
            launcher: MinecraftLauncher::Environment,
            ..stable.clone()
        };
        assert_eq!(options_files(&settings, &[environment]), [file(&stable)]);
    }

    #[test]
    fn finds_the_settings_of_every_account() {
        let temp = tempfile::tempdir().unwrap();
        let users = temp.path().join("Minecraft Bedrock/Users");
        let options = |user: &str| {
            let folder = users.join(user).join("games/com.mojang/minecraftpe");
            std::fs::create_dir_all(&folder).unwrap();
            folder.join("options.txt")
        };
        let shared = options("Shared");
        let files = [options("1"), options("2")];
        for file in &files {
            std::fs::write(file, "a:1\n").unwrap();
        }
        assert!(!shared.exists());
        let mut found = options_in(&users.join("Shared/games/com.mojang"));
        found.sort();
        assert_eq!(found, files);
        assert_eq!(setup_of(&[]), MinecraftSetup::Unknown);
        assert_eq!(setup_of(&found), MinecraftSetup::Needed);
        std::fs::write(
            &files[1],
            "script_debugger_auto_attach:1\nscript_debugger_attach_mode:1\nscript_debugger_port:19144\n",
        )
        .unwrap();
        assert_eq!(setup_of(&found), MinecraftSetup::OtherDebugger);
        // It listens on Salp's port, so there is no other debugger to replace.
        std::fs::write(
            &files[1],
            "script_debugger_auto_attach:1\r\nscript_debugger_attach_mode:2\r\nscript_debugger_host:localhost\r\nscript_debugger_port:19155\r\n",
        )
        .unwrap();
        assert_eq!(setup_of(&found), MinecraftSetup::Needed);
        // As Minecraft writes it once it is set up.
        let options = b"script_debugger_auto_attach:1\r\nscript_debugger_auto_attach_timeout:0\r\nscript_debugger_attach_mode:1\r\nscript_debugger_host:localhost\r\nscript_debugger_port:19155\r\nscript_debugger_passcode:\r\nscript_debugger_passcode_required:0\r\n";
        assert_eq!(connected(options), None);
        for file in &files {
            replace(file, &connected(b"a:1\n").unwrap()).unwrap();
        }
        assert_eq!(setup_of(&found), MinecraftSetup::Done);
    }
}
