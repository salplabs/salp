//! Linux (x86-64) and Windows: run the stock server binary in place.

use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::time::{Duration, Instant};

use super::{Launch, ServerProcess, Sink};
use crate::{BdsError, Instance, Result};

pub(super) fn launch(launch: Launch<'_>) -> Result<Box<dyn ServerProcess>> {
    let mut process = NativeServer {
        instance: launch.instance.clone(),
        output: launch.output,
        child: None,
        stdin: None,
    };
    process.spawn()?;
    Ok(Box::new(process))
}

struct NativeServer {
    instance: Instance,
    output: Sink,
    child: Option<Child>,
    stdin: Option<ChildStdin>,
}

impl NativeServer {
    fn spawn(&mut self) -> Result<()> {
        let executable = self
            .instance
            .root
            .join(crate::ServerPlatform::host().executable());
        let mut command = Command::new(&executable);
        command
            .current_dir(&self.instance.root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(target_os = "linux")]
        command.env("LD_LIBRARY_PATH", &self.instance.root);
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = command.spawn().map_err(BdsError::io(format!(
            "Could not start {}",
            executable.display()
        )))?;
        if let Some(stdout) = child.stdout.take() {
            forward(stdout, self.output.clone());
        }
        if let Some(stderr) = child.stderr.take() {
            forward(stderr, self.output.clone());
        }
        self.stdin = child.stdin.take();
        self.child = Some(child);
        Ok(())
    }

    fn wait_for_exit(&mut self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if self.exited().is_some() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        false
    }
}

/// Reads to the end whatever the server writes, as it dies of a closed pipe.
fn forward(stream: impl Read + Send + 'static, output: Sink) {
    std::thread::spawn(move || {
        let mut stream = BufReader::new(stream);
        let mut line = Vec::new();
        while stream
            .read_until(b'\n', &mut line)
            .is_ok_and(|read| read > 0)
        {
            let text = line.strip_suffix(b"\n").unwrap_or(&line);
            let text = text.strip_suffix(b"\r").unwrap_or(text);
            output(String::from_utf8_lossy(text).into_owned());
            line.clear();
        }
    });
}

impl ServerProcess for NativeServer {
    fn send_command(&mut self, command: &str) -> Result<()> {
        let stdin = self
            .stdin
            .as_mut()
            .ok_or_else(|| BdsError::Runtime("The server is not running".into()))?;
        writeln!(stdin, "{command}")
            .and_then(|()| stdin.flush())
            .map_err(BdsError::io("Could not send the server command"))
    }

    fn restart(&mut self) -> Result<()> {
        self.stop(Duration::from_secs(30))?;
        self.spawn()
    }

    fn stop(&mut self, timeout: Duration) -> Result<()> {
        if self.child.is_none() {
            return Ok(());
        }
        let _ = self.send_command("stop");
        if !self.wait_for_exit(timeout) {
            if let Some(child) = self.child.as_mut() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        self.child = None;
        self.stdin = None;
        Ok(())
    }

    fn origin(&self) -> Option<super::Origin> {
        self.child
            .as_ref()
            .map(|child| super::Origin::Process(child.id()))
    }

    fn exited(&mut self) -> Option<String> {
        let Some(child) = self.child.as_mut() else {
            return Some("stopped".into());
        };
        match child.try_wait() {
            Ok(Some(status)) => {
                self.child = None;
                self.stdin = None;
                Some(format!("exited with {status}"))
            }
            Ok(None) => None,
            Err(error) => Some(error.to_string()),
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn output_that_is_not_utf8_does_not_end_the_server() {
        let dir = tempfile::tempdir().unwrap();
        let executable = dir.path().join("bedrock_server");
        let script = "#!/bin/sh\nprintf 'one\\r\\n\\377two\\nthree\\n'\nread -r line\necho \"got $line\" || exit 9\nprintf last\nexit 3\n";
        std::fs::write(&executable, script).unwrap();
        crate::instance::make_executable(&executable).unwrap();

        let (sender, lines) = std::sync::mpsc::channel();
        let sender = std::sync::Mutex::new(sender);
        let mut server = NativeServer {
            instance: Instance::new(dir.path()),
            output: std::sync::Arc::new(move |line| sender.lock().unwrap().send(line).unwrap()),
            child: None,
            stdin: None,
        };
        server.spawn().unwrap();
        let next = || lines.recv_timeout(Duration::from_secs(10)).unwrap();
        assert_eq!([next(), next(), next()], ["one", "\u{fffd}two", "three"]);
        server.send_command("list").unwrap();
        assert_eq!([next(), next()], ["got list", "last"]);
        assert!(server.wait_for_exit(Duration::from_secs(10)));
    }
}
