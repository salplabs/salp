//! `salp check`: renders the shared lint engine's report.

use std::collections::{BTreeMap, BTreeSet};
use std::io::{BufWriter, Write};
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

use camino::Utf8Path;
use miette::{
    Diagnostic, IntoDiagnostic, LabeledSpan, MietteError, MietteHandler, MietteSpanContents,
    ReportHandler, Result, Severity, SourceCode, SourceSpan, SpanContents,
};
use salp_fs::ProjectFsExt;
use salp_protocol::{
    LintCategory, LintDiagnostic, LintFixMode, LintReport, LintRunRequest, LintSeverity,
};
use thiserror::Error;

use super::{format_duration, project_root, ui, ProjectRoot};
use crate::cli::CliLintFormat;
use crate::native_host::CliHost;

pub struct LintArgs {
    pub config: String,
    pub paths: Vec<String>,
    pub fix: LintFixMode,
    pub categories: Vec<LintCategory>,
    pub format: CliLintFormat,
    pub deny_warnings: bool,
    pub timings: bool,
    pub no_cache: bool,
    pub quiet: bool,
    pub watch: bool,
}

pub async fn run(args: LintArgs) -> Result<()> {
    // A watch owns one project even while its configuration is missing. Never
    // rediscover an ancestor project between iterations (especially with --fix).
    let project = project_root(&args.config)?;
    super::extension::install_missing(&project).await?;
    if !args.watch {
        return run_once(&args, &project).await;
    }
    let watcher = super::watch::ProjectWatcher::new(&project)?;
    loop {
        let excluded = super::watch::source_exclusions(&project).await;
        if let Err(error) = run_once(&args, &project).await {
            if args.format == CliLintFormat::Json
                && error
                    .downcast_ref::<super::report::ReportedFailure>()
                    .is_none()
            {
                super::report::failure("check", &error)?;
            }
            eprintln!("{error:?}");
        }
        eprintln!("{} for changes (Ctrl+C to stop)", ui::heading("Watching"));
        watcher.next_paths(&excluded).await?;
    }
}

async fn run_once(args: &LintArgs, project: &ProjectRoot) -> Result<()> {
    let start = Instant::now();
    let paths = args
        .paths
        .iter()
        .map(|path| project_relative(project, path))
        .collect::<Result<_>>()?;
    let report = check_project(
        project,
        paths,
        args.categories.clone(),
        args.fix,
        args.no_cache,
    )
    .await?;
    render(args, project, report, start).await
}

/// Run the shared lint engine once and map paths back to the selected config.
pub(super) async fn check_project(
    project: &ProjectRoot,
    paths: Vec<String>,
    categories: Vec<LintCategory>,
    fix: LintFixMode,
    no_cache: bool,
) -> Result<LintReport> {
    let mut request = LintRunRequest::new(project.path.as_str());
    request.paths = paths;
    request.categories = categories;
    request.fix = fix;
    request.no_cache = no_cache;
    // Lint's shared config slot is project-relative. Preserve the CLI's
    // selected Salp configuration without writing an alias into the project.
    if project.config_file.as_str() != "config.json" {
        request.overlays.push(salp_protocol::LintOverlay {
            path: "config.json".into(),
            text: project
                .fs
                .read_to_string(&project.config_file)
                .await
                .into_diagnostic()?,
        });
    }

    let service = CliHost::service();
    let mut report = service
        .lint_saved(request)
        .await
        .map_err(super::diagnostics::host_error_report)?;
    if project.config_file.as_str() != "config.json" {
        for diagnostic in &mut report.diagnostics {
            if diagnostic.path.as_deref() == Some("config.json") {
                diagnostic.path = Some(project.config_file.to_string());
            }
            for edit in diagnostic.fixes.iter_mut().flat_map(|fix| &mut fix.edits) {
                if edit.path == "config.json" {
                    edit.path = project.config_file.to_string();
                }
            }
        }
    }
    Ok(report)
}

async fn render(
    args: &LintArgs,
    project: &ProjectRoot,
    report: LintReport,
    start: Instant,
) -> Result<()> {
    match args.format {
        CliLintFormat::Json => {
            if args.watch {
                super::report::write(serde_json::to_value(&report).into_diagnostic()?)?;
            } else {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&report).into_diagnostic()?
                );
            }
        }
        CliLintFormat::Github => print_github(project, &report),
        CliLintFormat::Pretty => {
            print_pretty(project, &report).await;
            if !args.quiet {
                print_summary(project, &report, args, start.elapsed()).await?;
            }
        }
    }

    if report.errors > 0 {
        if args.format == CliLintFormat::Json {
            return Err(super::report::ReportedFailure(format!(
                "check found {} error(s)",
                report.errors
            ))
            .into());
        }
        miette::bail!("check found {} error(s)", report.errors);
    }
    if args.deny_warnings && report.warnings > 0 {
        if args.format == CliLintFormat::Json {
            return Err(super::report::ReportedFailure(format!(
                "check found {} warning(s) and --deny-warnings is set",
                report.warnings
            ))
            .into());
        }
        miette::bail!(
            "check found {} warning(s) and --deny-warnings is set",
            report.warnings
        );
    }
    Ok(())
}

/// Accept paths relative to the working directory or the project root.
fn project_relative(project: &ProjectRoot, path: &str) -> Result<String> {
    let cwd = std::env::current_dir().into_diagnostic()?;
    let candidate = cwd.join(path);
    if let (Ok(absolute), Ok(root)) = (
        candidate.canonicalize(),
        project.path.as_std_path().canonicalize(),
    ) {
        if let Ok(relative) = absolute.strip_prefix(&root) {
            return Ok(salp_fs::normalize_slashes(&relative.to_string_lossy()));
        }
        miette::bail!("`{path}` is outside the project at `{}`", project.path);
    }
    Ok(salp_fs::normalize_slashes(path))
}

/// Shared, line-indexed source for pretty miette rendering.
///
/// Avoids cloning the full file per diagnostic and replaces miette's linear
/// byte-0 scan inside `<[u8] as SourceCode>::read_span` with binary search over
/// precomputed line starts.
#[derive(Debug, Clone)]
struct IndexedSource {
    name: Arc<str>,
    text: Arc<str>,
    line_starts: Arc<[usize]>,
}

impl IndexedSource {
    fn new(name: impl Into<Arc<str>>, text: impl Into<Arc<str>>) -> Self {
        let text: Arc<str> = text.into();
        let bytes = text.as_bytes();
        let mut line_starts = Vec::with_capacity((bytes.len() / 32).max(1) + 1);
        line_starts.push(0);
        for (index, &byte) in bytes.iter().enumerate() {
            if byte == b'\n' {
                line_starts.push(index + 1);
            }
        }
        Self {
            name: name.into(),
            text,
            line_starts: line_starts.into(),
        }
    }

    fn line_of(&self, offset: usize) -> usize {
        self.line_starts
            .partition_point(|&start| start <= offset)
            .saturating_sub(1)
    }

    fn line_end(&self, line: usize) -> usize {
        if line + 1 < self.line_starts.len() {
            self.line_starts[line + 1]
        } else {
            self.text.len()
        }
    }
}

impl SourceCode for IndexedSource {
    fn read_span<'a>(
        &'a self,
        span: &SourceSpan,
        context_lines_before: usize,
        context_lines_after: usize,
    ) -> std::result::Result<Box<dyn SpanContents<'a> + 'a>, MietteError> {
        let bytes = self.text.as_bytes();
        let offset = span.offset();
        let len = span.len();
        if offset > bytes.len() {
            return Err(MietteError::OutOfBounds);
        }
        let end = offset.saturating_add(len).min(bytes.len());
        let start_line = self.line_of(offset);
        // Like miette's slice reader: when the span's last byte (the byte before
        // a zero-length span) is a line break, the span ends on the next line.
        let last = offset.saturating_add(len).saturating_sub(1);
        let ends_with_break = match bytes.get(last) {
            Some(b'\n') => true,
            Some(b'\r') => bytes.get(last + 1) == Some(&b'\n'),
            _ => false,
        };
        let end_line = if ends_with_break {
            self.line_of(last) + 1
        } else {
            self.line_of(last.min(bytes.len()))
        }
        .max(start_line);
        let context_start_line = start_line.saturating_sub(context_lines_before);
        let max_line = self.line_starts.len().saturating_sub(1);
        let context_end_line = end_line.saturating_add(context_lines_after).min(max_line);
        let slice_start = self.line_starts[context_start_line];
        // Keep the last context line's break: the renderer drops an empty final
        // line that is not terminated.
        let slice_end = self.line_end(context_end_line);
        let data = &bytes[slice_start..slice_end.max(end)];
        let line_count = context_end_line - context_start_line + 1;
        let column = offset - self.line_starts[start_line];
        Ok(Box::new(MietteSpanContents::new_named(
            self.name.to_string(),
            data,
            (slice_start..slice_start + data.len()).into(),
            context_start_line,
            column,
            line_count,
        )))
    }
}

#[derive(Debug, Error)]
#[error("{message}")]
struct RenderedDiagnostic {
    message: String,
    severity: Severity,
    help: Option<String>,
    snippet: Option<IndexedSource>,
    label: Option<LabeledSpan>,
}

impl Diagnostic for RenderedDiagnostic {
    fn severity(&self) -> Option<Severity> {
        Some(self.severity)
    }

    fn help<'a>(&'a self) -> Option<Box<dyn std::fmt::Display + 'a>> {
        self.help
            .as_ref()
            .map(|help| Box::new(help) as Box<dyn std::fmt::Display>)
    }

    fn source_code(&self) -> Option<&dyn miette::SourceCode> {
        self.snippet
            .as_ref()
            .map(|source| source as &dyn miette::SourceCode)
    }

    fn labels(&self) -> Option<Box<dyn Iterator<Item = LabeledSpan> + '_>> {
        self.label
            .clone()
            .map(|label| Box::new(std::iter::once(label)) as Box<dyn Iterator<Item = _>>)
    }
}

impl RenderedDiagnostic {
    /// `diagnostic` as printed under the name of its rule, with `source` when
    /// it has a place in there.
    fn new(diagnostic: &LintDiagnostic, source: Option<IndexedSource>) -> Self {
        let label = source
            .as_ref()
            .zip(diagnostic.range)
            .map(|(source, range)| {
                let len = source.text.len();
                let start = (range.start.offset as usize).min(len);
                let end = (range.end.offset as usize).clamp(start, len);
                LabeledSpan::new_with_span(None, start..end)
            });
        // The source and many messages name the file already.
        let message = match (&diagnostic.path, &source) {
            (Some(path), None) if !diagnostic.message.contains(path.as_str()) => {
                format!("{path}: {}", diagnostic.message)
            }
            _ => diagnostic.message.clone(),
        };
        let fixable = diagnostic.fixes.first().map(|fix| {
            if fix.safe {
                format!("fixable with --fix: {}", fix.title)
            } else {
                format!("suggested fix (--unsafe-fixes): {}", fix.title)
            }
        });
        let help = match (&diagnostic.help, fixable) {
            (Some(help), Some(fix)) => Some(format!("{help}\n{fix}")),
            (help, fix) => help.clone().or(fix),
        };
        Self {
            message,
            severity: match diagnostic.severity {
                LintSeverity::Error => Severity::Error,
                LintSeverity::Warning => Severity::Warning,
                LintSeverity::Info | LintSeverity::Hint => Severity::Advice,
            },
            help,
            snippet: source,
            label,
        }
    }
}

const PRETTY_READ_CONCURRENCY: usize = 16;

async fn load_diagnostic_sources(
    project: &ProjectRoot,
    diagnostics: &[LintDiagnostic],
) -> BTreeMap<String, Option<IndexedSource>> {
    let paths: BTreeSet<&str> = diagnostics
        .iter()
        .filter(|diagnostic| diagnostic.range.is_some())
        .filter_map(|diagnostic| diagnostic.path.as_deref())
        .collect();
    let mut sources = BTreeMap::new();
    let mut pending = paths.into_iter();
    let mut in_flight = tokio::task::JoinSet::new();
    let spawn_read = |in_flight: &mut tokio::task::JoinSet<_>, path: &str| {
        let fs = Arc::clone(&project.fs);
        let owned = path.to_owned();
        in_flight.spawn(async move {
            let text = fs.read_to_string(Utf8Path::new(&owned)).await.ok();
            (owned, text)
        });
    };
    for path in pending.by_ref().take(PRETTY_READ_CONCURRENCY) {
        spawn_read(&mut in_flight, path);
    }
    while let Some(joined) = in_flight.join_next().await {
        if let Ok((path, text)) = joined {
            let indexed = text.map(|text| IndexedSource::new(path.as_str(), text));
            sources.insert(path, indexed);
        }
        if let Some(path) = pending.next() {
            spawn_read(&mut in_flight, path);
        }
    }
    sources
}

pub(super) async fn print_pretty(project: &ProjectRoot, report: &LintReport) {
    let sources = load_diagnostic_sources(project, &report.diagnostics).await;
    let mut rules: BTreeMap<&str, Vec<&LintDiagnostic>> = BTreeMap::new();
    for diagnostic in &report.diagnostics {
        rules.entry(&diagnostic.rule).or_default().push(diagnostic);
    }
    let stderr = std::io::stderr();
    let mut out = BufWriter::with_capacity(64 * 1024, stderr.lock());
    // A `miette::Report` would ask for the terminal's size and colors each time.
    let printer = MietteHandler::new();
    for (rule, diagnostics) in rules {
        let _ = writeln!(out, "\n{}", ui::warning(rule));
        for diagnostic in diagnostics {
            let source = match &diagnostic.path {
                Some(path) if diagnostic.range.is_some() => {
                    sources.get(path).and_then(Option::as_ref).cloned()
                }
                _ => None,
            };
            let rendered = RenderedDiagnostic::new(diagnostic, source);
            let text = std::fmt::from_fn(|f| printer.debug(&rendered, f));
            let _ = writeln!(out, "{text}");
        }
    }
    let _ = out.flush();
}

/// Repository-relative folder of the project, so annotations land on the
/// right files when the project is not at the repository root. Empty when the
/// project is the workspace or lies outside it.
fn annotation_prefix(project: &Path, workspace: Option<&Path>) -> String {
    let Some(workspace) = workspace else {
        return String::new();
    };
    let (Ok(project), Ok(workspace)) = (project.canonicalize(), workspace.canonicalize()) else {
        return String::new();
    };
    project
        .strip_prefix(&workspace)
        .map(|relative| salp_fs::normalize_slashes(&relative.to_string_lossy()))
        .unwrap_or_default()
}

/// Print the report as GitHub workflow commands.
pub(super) fn print_github(project: &ProjectRoot, report: &LintReport) {
    let workspace = std::env::var_os("GITHUB_WORKSPACE").map(std::path::PathBuf::from);
    let prefix = annotation_prefix(project.path.as_std_path(), workspace.as_deref());
    let lines: String = github_annotations(report, &prefix)
        .map(|line| line + "\n")
        .collect();
    // `until_closed` ends the command when nobody reads them.
    let _ = crate::output::write(lines.as_bytes());
}

fn github_annotations<'a>(
    report: &'a LintReport,
    prefix: &'a str,
) -> impl Iterator<Item = String> + 'a {
    report.diagnostics.iter().map(move |diagnostic| {
        let mut properties = Vec::new();
        if let Some(path) = &diagnostic.path {
            // GitHub wants forward slashes, which joining paths on Windows breaks.
            let separator = if prefix.is_empty() { "" } else { "/" };
            let path = format!("{prefix}{separator}{path}");
            properties.push(format!("file={}", escape_property(&path)));
        }
        if let Some(range) = diagnostic.range {
            properties.push(format!("line={}", range.start.line + 1));
            properties.push(format!("col={}", range.start.character + 1));
            properties.push(format!("endLine={}", range.end.line + 1));
        }
        properties.push(format!("title={}", escape_property(&diagnostic.rule)));
        format!(
            "::{} {}::{}",
            annotation_level(diagnostic.severity),
            properties.join(","),
            escape_data(&diagnostic.message)
        )
    })
}

pub(super) fn annotation_level(severity: LintSeverity) -> &'static str {
    match severity {
        LintSeverity::Error => "error",
        LintSeverity::Warning => "warning",
        LintSeverity::Info | LintSeverity::Hint => "notice",
    }
}

pub(super) fn escape_data(value: &str) -> String {
    value
        .replace('%', "%25")
        .replace('\r', "%0D")
        .replace('\n', "%0A")
}

fn escape_property(value: &str) -> String {
    escape_data(value).replace(':', "%3A").replace(',', "%2C")
}

async fn print_summary(
    project: &ProjectRoot,
    report: &LintReport,
    args: &LintArgs,
    elapsed: std::time::Duration,
) -> Result<()> {
    let status = if report.errors > 0 {
        ui::error("Check failed")
    } else if report.diagnostics.is_empty() {
        ui::success("Check clean")
    } else {
        ui::warning("Check complete")
    };
    println!("{status}  {}", format_duration(elapsed));
    let config = project
        .fs
        .read_to_string(&project.config_file)
        .await
        .ok()
        .and_then(|source| salp_project_config::parse_project_config(&source).ok());
    if let Some(config) = config {
        println!("  {} {}", ui::label("Project "), config.name);
    }
    println!(
        "  {} {} file(s)",
        ui::label("Checked "),
        report.files_checked
    );
    if args.timings {
        let profile = &report.profile;
        println!(
            "  {} setup {}ms · project {}ms · load {}ms · language {}ms · plugins {}ms · fixes {}ms · cache hits {} · misses {}",
            ui::label("Profile "),
            profile.setup_ms,
            profile.project_ms,
            profile.load_ms,
            profile.language_ms,
            profile.plugin_ms,
            profile.fix_ms,
            profile.cache_hits,
            profile.cache_misses,
        );
    }
    if !report.diagnostics.is_empty() || report.fixes_applied > 0 {
        let fixed = if report.fixes_applied == 0 {
            String::new()
        } else {
            format!(" · {} fixed", report.fixes_applied)
        };
        println!(
            "  {} {} error(s), {} warning(s){fixed}",
            ui::label("Findings"),
            report.errors,
            report.warnings
        );
    }
    let safe = report
        .diagnostics
        .iter()
        .filter(|diagnostic| diagnostic.fixes.iter().any(|fix| fix.safe))
        .count();
    let suggested = report
        .diagnostics
        .iter()
        .filter(|diagnostic| !diagnostic.fixes.is_empty())
        .count()
        - safe;
    if safe > 0 && args.fix == LintFixMode::None {
        println!("  {} {safe} with `salp check --fix`", ui::label("Fixable "));
    }
    if suggested > 0 && args.fix != LintFixMode::All {
        println!(
            "  {} {suggested} with `salp check --unsafe-fixes`",
            ui::label("Suggests")
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn annotations_point_at_repository_paths() {
        let report = LintReport {
            diagnostics: vec![LintDiagnostic {
                rule: "std/json".into(),
                category: LintCategory::Language,
                severity: LintSeverity::Warning,
                path: Some("BP/a.json".into()),
                message: "bad, really".into(),
                help: None,
                range: None,
                fixes: Vec::new(),
            }],
            ..LintReport::default()
        };
        let annotations = |prefix| github_annotations(&report, prefix).collect::<Vec<_>>();
        assert_eq!(
            annotations("examples/demo"),
            ["::warning file=examples/demo/BP/a.json,title=std/json::bad, really"]
        );
        assert_eq!(
            annotations(""),
            ["::warning file=BP/a.json,title=std/json::bad, really"]
        );
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("examples/demo");
        std::fs::create_dir_all(&project).unwrap();
        assert_eq!(
            annotation_prefix(&project, Some(root.path())),
            "examples/demo"
        );
        assert_eq!(annotation_prefix(root.path(), Some(root.path())), "");
        assert_eq!(annotation_prefix(&project, None), "");
    }

    #[derive(Debug, Error)]
    #[error("test diagnostic")]
    struct RefDiag {
        snippet: miette::NamedSource<String>,
        label: LabeledSpan,
    }

    impl Diagnostic for RefDiag {
        fn source_code(&self) -> Option<&dyn SourceCode> {
            Some(&self.snippet)
        }
        fn labels(&self) -> Option<Box<dyn Iterator<Item = LabeledSpan> + '_>> {
            Some(Box::new(std::iter::once(self.label.clone())))
        }
    }

    #[test]
    fn findings_name_their_file_once_and_their_rule_only_above() {
        let finding = |message: &str, range| LintDiagnostic {
            rule: "std/json".into(),
            category: LintCategory::Language,
            severity: LintSeverity::Warning,
            path: Some("BP/a.json".into()),
            message: message.into(),
            help: None,
            range,
            fixes: Vec::new(),
        };
        let print = |finding: &LintDiagnostic, source: Option<&str>| {
            let source = source.map(|text| IndexedSource::new("BP/a.json", text));
            format!(
                "{:?}",
                miette::Report::new(RenderedDiagnostic::new(finding, source))
            )
        };
        let position = |offset| salp_protocol::LintPosition {
            offset,
            line: 0,
            character: offset,
        };
        let range = salp_protocol::LintRange {
            start: position(1),
            end: position(4),
        };
        for (finding, source) in [
            (finding("is bad", None), None),
            (finding("BP/a.json looks unused", None), None),
            (finding("is bad", Some(range)), Some("{bad}")),
        ] {
            let printed = print(&finding, source);
            assert_eq!(printed.matches("BP/a.json").count(), 1, "{printed}");
            assert!(!printed.contains("std/json"), "{printed}");
        }
    }

    #[test]
    fn indexed_source_matches_named_source_rendering() {
        let cases: &[(&str, &[(usize, usize)])] = &[
            ("single line", &[(0, 6), (7, 11), (11, 11)]),
            (
                "line1\nline2\nline3\n",
                &[(0, 5), (6, 11), (12, 17), (6, 14)],
            ),
            ("crlf1\r\ncrlf2\r\ncrlf3", &[(0, 5), (7, 12), (14, 19)]),
            (
                "alpha\nβeta 🚀 gamma\nomega\n",
                &[(6, 11), (12, 16), (17, 22)],
            ),
            ("", &[(0, 0)]),
            ("a\nb\n", &[(4, 4), (2, 4), (0, 2), (1, 2)]),
            ("line1\nline2", &[(0, 6), (6, 6), (5, 6), (11, 11)]),
            ("crlf1\r\ncrlf2\r\n", &[(0, 12), (5, 7), (14, 14)]),
            ("\n\n\n", &[(0, 0), (1, 1), (2, 3), (3, 3)]),
            ("a\nb\nc\nd\n", &[(0, 2), (2, 2), (2, 4), (1, 1), (8, 8)]),
            (
                "a\r\nb\r\nc\r\nd",
                &[(0, 3), (1, 2), (3, 3), (4, 6), (10, 10)],
            ),
            ("{\n\n  \"x\": 1\n\n}\n", &[(2, 2), (3, 12), (13, 13)]),
        ];
        for (text, spans) in cases {
            let indexed = IndexedSource::new("BP/test.json", *text);
            for &(start, end) in *spans {
                let label = LabeledSpan::new_with_span(Some("rule".into()), start..end);
                let expected = format!(
                    "{:?}",
                    miette::Report::new(RefDiag {
                        snippet: miette::NamedSource::new("BP/test.json", (*text).to_owned()),
                        label: label.clone(),
                    })
                );
                let actual = format!(
                    "{:?}",
                    miette::Report::new(RenderedDiagnostic {
                        message: "test diagnostic".into(),
                        severity: Severity::Error,
                        help: None,
                        snippet: Some(indexed.clone()),
                        label: Some(label),
                    })
                );
                // Compare source snippet lines (RenderedDiagnostic also prints its severity).
                fn snippet_of(rendered: &str) -> Vec<&str> {
                    rendered
                        .lines()
                        .skip_while(|line| !line.contains("BP/test.json"))
                        .collect()
                }
                assert_eq!(
                    snippet_of(&actual),
                    snippet_of(&expected),
                    "mismatch for span {start}..{end} in {text:?}"
                );
            }
        }
    }
}
