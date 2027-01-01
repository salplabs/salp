//! Send to Device from the terminal: serve each build of `salp dev` on a page
//! phones and tablets open by QR code.

use std::io::IsTerminal;

use miette::{IntoDiagnostic, Result};
use salp_project::BuildStats;
use salp_protocol::DeviceQr;
use salp_service::{DeviceOptions, DeviceServer, DeviceUpload};

use super::session::BuildSession;
use super::{ui, BuildFlags, ProjectRoot};

pub(crate) struct DevicePage {
    server: DeviceServer,
    /// The page offers an export.
    offers: bool,
    /// A build changed something since that export.
    changed: bool,
}

impl DevicePage {
    pub(crate) async fn start() -> Result<Self> {
        Ok(Self {
            server: DeviceServer::start(DeviceOptions::default())
                .await
                .into_diagnostic()?,
            offers: false,
            changed: true,
        })
    }

    /// Offer the build `session` just made. A build that changed nothing keeps
    /// its version, so devices aren't told to install it again.
    pub(crate) async fn publish(
        &mut self,
        session: &BuildSession<'_>,
        project: &ProjectRoot,
        flags: &BuildFlags,
        stats: &BuildStats,
        quiet: bool,
    ) -> Result<()> {
        // Every export takes a new version, so only changes get one.
        self.changed |= stats.files_written > 0 || stats.files_pruned > 0;
        if !self.changed {
            return Ok(());
        }
        let result = session.export(project, flags).await?;
        let Some(first) = result.exports.first() else {
            return Ok(());
        };
        let version = first.version.map(super::export::dotted).unwrap_or_default();
        let label = match &first.label {
            Some(name) => format!("{name} {version}"),
            None => version.clone(),
        };
        self.server.publish(DeviceUpload {
            label: label.clone(),
            version: Some(version),
            build: None,
            files: result
                .exports
                .into_iter()
                .flat_map(|export| export.archives)
                .map(|archive| (archive.name, archive.bytes.into_vec().into()))
                .collect(),
        });
        self.changed = false;
        if !std::mem::replace(&mut self.offers, true) {
            self.introduce(quiet);
        } else if !quiet {
            println!("  Devices  {label} is ready to download");
        }
        Ok(())
    }

    fn introduce(&self, quiet: bool) {
        let status = self.server.status();
        let Some(url) = status.url else {
            eprintln!(
                "{}",
                ui::warning(
                    "This computer isn't on a network, so devices can't download builds. Connect it, then start `salp dev` again."
                )
            );
            return;
        };
        if quiet {
            eprintln!("{url}");
            return;
        }
        // Plain output has no colors to draw a code with that scans on dark
        // terminals.
        let plain = !std::io::stdout().is_terminal() || std::env::var_os("NO_COLOR").is_some();
        if let Some(code) = status.qr.filter(|_| !plain) {
            print!("{}", draw(&code));
        }
        println!(
            "{} open {} on a device in this network, then open the download with Minecraft",
            ui::heading("Phones and tablets:"),
            ui::path(url)
        );
    }
}

/// The code in half blocks, two modules per character, dark on light whatever
/// the terminal's theme.
fn draw(code: &DeviceQr) -> String {
    const MARGIN: i64 = 2;
    let size = i64::from(code.size);
    let modules = code.modules.as_bytes();
    let dark = |x: i64, y: i64| {
        (0..size).contains(&x)
            && (0..size).contains(&y)
            && modules.get((y * size + x) as usize) == Some(&b'1')
    };
    let mut out = String::new();
    for y in (-MARGIN..size + MARGIN).step_by(2) {
        out.push_str("\x1b[38;5;16;48;5;231m");
        for x in -MARGIN..size + MARGIN {
            out.push(match (dark(x, y), dark(x, y + 1)) {
                (true, true) => '█',
                (true, false) => '▀',
                (false, true) => '▄',
                (false, false) => ' ',
            });
        }
        out.push_str("\x1b[0m\n");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn draws_two_rows_of_modules_per_line_with_a_margin() {
        let drawn = draw(&DeviceQr {
            size: 3,
            modules: "101011110".into(),
        });
        let rows = drawn
            .lines()
            .map(|line| {
                line.trim_start_matches("\x1b[38;5;16;48;5;231m")
                    .trim_end_matches("\x1b[0m")
            })
            .collect::<Vec<_>>();
        assert_eq!(rows, ["       ", "  ▀▄█  ", "  ▀▀   ", "       "]);
    }
}
