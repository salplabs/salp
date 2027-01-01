use camino::Utf8Path;
use salp_analysis::{capture, file_uri, CapturePolicy, ProjectDiagnostics};
use salp_fs::NativeFs;
use salp_text::LineIndex;
use salp_workspace::WorkspaceSources;
use serde_json::json;

#[tokio::main]
async fn main() {
    let root = std::path::PathBuf::from(
        std::env::args_os()
            .nth(1)
            .expect("usage: project_diagnostics <project-root>"),
    )
    .canonicalize()
    .expect("project root");
    let snapshot = capture(
        &WorkspaceSources::default(),
        &NativeFs::new(&root),
        &file_uri(&root),
        CapturePolicy::packs(Utf8Path::new("config.json"), false),
        &|_, _| {},
    )
    .await
    .expect("capture project");
    let analysis = ProjectDiagnostics::new(snapshot).expect("install project");
    let paths = analysis
        .files()
        .into_iter()
        .filter(|path| !path.starts_with(".bridge/") && !path.starts_with(".vscode/"))
        .filter(|path| {
            [".json", ".jsonc", ".mcfunction", ".lang", ".molang"]
                .iter()
                .any(|extension| path.ends_with(extension))
        })
        .collect::<Vec<_>>();
    for file in analysis.analyze(&paths) {
        let index = LineIndex::new(&file.source);
        let lines = file.source.lines().collect::<Vec<_>>();
        let findings = file
            .findings
            .into_iter()
            .map(|finding| {
                let start = finding.range.start.min(file.source.len());
                let line = index.position(&file.source, start).line as usize;
                json!({
                    "rule": finding.rule, "code": finding.code,
                    "severity": format!("{:?}", finding.severity),
                    "message": finding.message, "help": finding.help,
                    "start": finding.range.start, "end": finding.range.end,
                    "line": line + 1,
                    "source_line": lines.get(line),
                    "pointer": finding.context.pointer,
                    "definition": finding.context.definition,
                    "subcode": finding.context.subcode,
                })
            })
            .collect::<Vec<_>>();
        println!("{}", json!({"path": file.path, "findings": findings}));
    }
}
