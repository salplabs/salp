// Windows opens a console for every program that is not marked as a windowed app.
// Debug builds keep it for their log.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::Write;

fn main() {
    salp_desktop_lib::record_process_launch();
    let arguments: Vec<_> = std::env::args_os().collect();
    if arguments.len() == 2 && arguments[1] == "--print-bundled-notices" {
        match salp_desktop_lib::bundled_notices() {
            Ok(bytes) => {
                if let Err(error) = std::io::stdout().lock().write_all(&bytes) {
                    eprintln!("Could not print bundled notices: {error}");
                    std::process::exit(1);
                }
            }
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(1);
            }
        }
        return;
    }
    salp_desktop_lib::run()
}
