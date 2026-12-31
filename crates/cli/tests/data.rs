//! `salp data` on the data this checkout uses, and on a small broken copy.

use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::Path;
use std::process::{Child, Command, Output, Stdio};
use std::sync::mpsc;
use std::time::Duration;

fn salp(folder: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_salp"));
    command.current_dir(folder).env("NO_COLOR", "1");
    command
}

fn test_data(folder: &Path, options: &[&str]) -> Output {
    let mut command = salp(folder);
    command.args(["data", "test", "."]).args(options);
    command.output().unwrap()
}

fn copy(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let name = entry.file_name();
        let target = to.join(&name);
        if [".git", "target"].iter().any(|skipped| name == *skipped) {
            continue;
        }
        if entry.path().is_dir() {
            copy(&entry.path(), &target);
        } else {
            // Written anew, because a download is read-only.
            fs::write(target, fs::read(entry.path()).unwrap()).unwrap();
        }
    }
}

/// A copy of the data in use that a test may change.
fn data() -> tempfile::TempDir {
    let folder = tempfile::tempdir().unwrap();
    let source = salp_bedrock_data::checkout::source_directory().unwrap();
    copy(&source, folder.path());
    folder
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8(bytes.to_vec()).unwrap()
}

#[test]
fn the_data_passes_its_own_tests_and_update_writes_what_is_expected() {
    let data = data();
    let output = test_data(data.path(), &[]);
    assert!(output.status.success(), "{}", text(&output.stderr));

    let tests = data.path().join("bedrock/tests/entity");
    fs::create_dir_all(tests.join("invalid")).unwrap();
    let entity = r#"{"format_version": "1.21.0", "minecraft:entity": {"description": {"identifier": 1}, "components": {}}}"#;
    fs::write(tests.join("invalid/number.json"), entity).unwrap();
    let output = test_data(data.path(), &[]);
    assert!(!output.status.success());
    let problems = text(&output.stderr);
    assert!(
        problems.contains("bedrock/tests/entity/invalid/number.json"),
        "{problems}"
    );

    assert!(test_data(data.path(), &["--update"]).status.success());
    let expected = fs::read_to_string(tests.join("invalid/number.expected")).unwrap();
    assert!(expected.starts_with("1:"), "{expected}");
    assert!(test_data(data.path(), &[]).status.success());

    fs::write(tests.join("valid/number.json"), entity).unwrap();
    let output = test_data(data.path(), &["--update"]);
    assert!(!output.status.success(), "a valid example has no problems");
}

#[test]
fn data_without_examples_fails() {
    let data = data();
    for folder in ["salp", "bedrock"] {
        let tests = data.path().join(folder).join("tests");
        if tests.exists() {
            fs::remove_dir_all(tests).unwrap();
        }
    }
    let output = test_data(data.path(), &[]);
    assert!(!output.status.success());
    let problem = text(&output.stderr);
    assert!(problem.contains("No examples to test"), "{problem}");
}

struct Running(Child);

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// The headers and the body that `port` answers with.
fn ask(port: u16, method: &str, path: &str, origin: Option<&str>) -> (String, Vec<u8>) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(60)))
        .unwrap();
    let origin = origin.map_or(String::new(), |origin| format!("Origin: {origin}\r\n"));
    write!(
        stream,
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n{origin}\r\n"
    )
    .unwrap();
    let mut answer = Vec::new();
    stream.read_to_end(&mut answer).unwrap();
    let end = answer
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .unwrap();
    let body = answer.split_off(end + 4);
    (text(&answer), body)
}

fn get(port: u16, path: &str) -> Vec<u8> {
    let (head, body) = ask(port, "GET", path, None);
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
    body
}

#[test]
fn dev_serves_each_good_save_and_keeps_it_through_a_bad_one() {
    let data = data();
    let mut child = salp(data.path())
        .args(["data", "dev", "."])
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let (sender, lines) = mpsc::channel();
    let output = BufReader::new(child.stderr.take().unwrap());
    let _running = Running(child);
    std::thread::spawn(move || {
        for line in output.lines().map_while(Result::ok) {
            let _ = sender.send(line);
        }
    });
    let wait_for = |wanted: &str| {
        let mut seen = Vec::new();
        loop {
            match lines.recv_timeout(Duration::from_secs(90)) {
                Ok(line) if line.contains(wanted) => return line,
                Ok(line) => seen.push(line),
                Err(_) => panic!("no `{wanted}` in:\n{}", seen.join("\n")),
            }
        }
    };
    let address = wait_for("?data=http://127.0.0.1:");
    let port = address.rsplit(':').next().unwrap().trim().parse().unwrap();
    wait_for("SALP_BEDROCK_DATA=");
    let bundle = data.path().join("target/bedrock.bin");
    let first = get(port, "/data.bin");
    assert!(first == fs::read(&bundle).unwrap());
    let revision = text(&get(port, "/revision"));
    for origin in ["https://edit.salp.app", "http://localhost:3000"] {
        let allowed = format!("Access-Control-Allow-Origin: {origin}\r\n");
        for (method, status) in [("OPTIONS", "204"), ("GET", "200")] {
            let (head, _) = ask(port, method, "/data.bin", Some(origin));
            assert!(head.starts_with(&format!("HTTP/1.1 {status}")), "{head}");
            assert!(head.contains(&allowed), "{head}");
        }
    }
    let (head, _) = ask(port, "GET", "/data.bin", Some("https://example.com"));
    assert!(head.starts_with("HTTP/1.1 403"), "{head}");
    assert!(!head.contains("Access-Control"), "{head}");

    let file = data.path().join("bedrock/minecraftVersions.json");
    let versions = fs::read_to_string(&file).unwrap();
    fs::write(&file, "{\n\t\"stable\": oops\n}\n").unwrap();
    wait_for("bedrock/minecraftVersions.json:2:");
    wait_for("the last working data stays in use");
    assert!(get(port, "/data.bin") == first);
    assert_eq!(text(&get(port, "/revision")), revision);

    fs::write(&file, versions).unwrap();
    wait_for("Nothing changed in the data");
    let schema = data.path().join("bedrock/schema/entity/main.json");
    let changed =
        fs::read_to_string(&schema)
            .unwrap()
            .replacen('{', "{\"title\": \"Changed by a test\",", 1);
    // Asked before the save, answered once the data is built.
    let asked = {
        let path = format!("/revision?after={revision}");
        std::thread::spawn(move || text(&get(port, &path)))
    };
    fs::write(&schema, changed).unwrap();
    wait_for("Built in");
    assert_ne!(asked.join().unwrap(), revision);
    assert!(get(port, "/data.bin") != first);
}
