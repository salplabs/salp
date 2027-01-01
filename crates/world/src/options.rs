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
/// What [`set_up_minecraft`] changes: that, and the client's own performance
/// numbers. Worlds connect without those, so nobody is asked again for them.
fn set_up() -> Vec<(&'static str, String)> {
    let mut settings = wanted().to_vec();
    settings.push(("serverbound_client_diagnostics_enabled", "1".into()));
    settings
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
    if setup_of(&files) == MinecraftSetup::Unknown {
        return Ok(MinecraftSetup::Unknown);
    }
    set_up_files(&files, minecraft_runs)
}

fn set_up_files(files: &[PathBuf], runs: impl FnOnce() -> Result<bool>) -> Result<MinecraftSetup> {
    let settings = set_up();
    let change = |file: &PathBuf| Ok::<_, Error>(updated(&std::fs::read(file)?, &settings));
    let mut needed = false;
    for file in files {
        needed |= change(file)?.is_some();
    }
    if needed && runs()? {
        return Ok(MinecraftSetup::Running);
    }
    if needed {
        // Read again: Minecraft may have saved its settings and quit just now.
        for file in files {
            if let Some(changed) = change(file)? {
                replace(file, &changed)?;
            }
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
        // Blockintosh runs the game in Wine, which only the arguments tell.
        Ok(lists("ps", &["-A", "-o", "comm="], "mcpelauncher")?
            || lists("ps", &["-A", "-ww", "-o", "args="], "Minecraft.Windows.exe")?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_setup_adds_client_diagnostics_but_never_asks_for_them() {
        let connects = connected(b"other:1\n").unwrap();
        let all = updated(&connects, &set_up()).unwrap();
        assert_eq!(
            all.strip_prefix(connects.as_slice()),
            Some(b"serverbound_client_diagnostics_enabled:1\n".as_slice())
        );
        assert_eq!(connected(&connects), None);
        assert_eq!(updated(&all, &set_up()), None);
    }

    #[test]
    fn keeps_what_minecraft_saves_as_it_quits() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("options.txt");
        std::fs::write(&file, "volume:1\n").unwrap();
        let files = [file.clone()];
        assert_eq!(
            set_up_files(&files, || Ok(true)).unwrap(),
            MinecraftSetup::Running
        );
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "volume:1\n");
        let quits = || {
            std::fs::write(&file, "volume:2\n")?;
            Ok(false)
        };
        assert_eq!(set_up_files(&files, quits).unwrap(), MinecraftSetup::Done);
        let saved = std::fs::read(&file).unwrap();
        assert!(saved.starts_with(b"volume:2\n"));
        assert_eq!(updated(&saved, &set_up()), None);
    }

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
                profile: None,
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
