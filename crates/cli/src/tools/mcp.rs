//! `salp mcp`: Salp's tools for coding agents, as an MCP server on stdio.
//!
//! Everything an agent changes goes to one draft of the project, so an agent
//! never touches files its user works on, and several agents can work at once.

use std::fmt::Write as _;

use futures_util::lock::Mutex;
use miette::{IntoDiagnostic, Result};
use salp_protocol::{
    DraftApplyRequest, DraftEdit, DraftOpenRequest, KnowledgeRequest, SearchProjectRequest,
    SearchQuery, SearchRequest, SearchResponse, SessionIdRequest,
};
use serde::Deserialize;
use serde_json::{json, Value};

use super::diagnostics::host_error_report;
use super::draft;
use super::session::CliService;
use super::{project_root, BuildFlags, ProjectRoot};
use crate::native_host::CliHost;

/// Newest version of the protocol this server was written for.
const PROTOCOL: &str = "2025-06-18";
/// Search results an agent gets at once.
const MATCHES: usize = 200;
/// Bound concurrent reads and the number of complete files waiting for output.
const READ_BATCH: usize = 16;
/// Bytes one answer holds at most before its truncation notice.
const ANSWER: usize = 60_000;

const INSTRUCTIONS: &str = "Tools for a Minecraft Bedrock add-on. All reads and edits happen in a \
draft beside the project: the project's files do not change until the draft is kept. Batch reads \
and edits: `read_files` takes many paths and `edit_files` applies many edits at once and returns \
only the problems they add. Run scripts in the folder `draft_folder` returns, and call it again \
afterwards to take over what they changed. When done, tell the user the draft's name; they keep \
it with `salp draft keep <name>`.";

struct Server {
    service: CliService,
    project: ProjectRoot,
    config: String,
    /// The root searched last, and the session that keeps its files in memory.
    searched: Mutex<Option<(String, String)>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
struct Edit {
    path: String,
    /// Text to replace; without it, `text` becomes the whole file.
    find: Option<String>,
    text: Option<String>,
    #[serde(default)]
    all: bool,
    #[serde(default)]
    delete: bool,
}

pub async fn run(name: Option<String>, config: &str) -> Result<()> {
    let mut project = project_root(config)?;
    let service = CliHost::service();
    let name = name.unwrap_or_else(|| {
        let seconds = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_secs());
        format!("agent_{seconds}_{}", std::process::id())
    });
    let id = draft::draft_id(&name)?;
    let drafts = draft::list(&service, &project).await?;
    draft::refuse_part(&drafts, &id)?;
    // A new draft starts with the extensions of the project.
    if drafts.iter().any(|draft| draft.id == id) {
        project.draft = Some(id.clone());
    }
    super::extension::install_missing(&project).await?;
    project.draft = Some(id);
    let server = Server {
        service,
        project,
        config: config.to_owned(),
        searched: Mutex::default(),
    };
    // One message at a time: agents wait for the answer to an edit anyway.
    for line in std::io::stdin().lines() {
        let line = line.into_diagnostic()?;
        if line.trim().is_empty() {
            continue;
        }
        let Some(mut answer) = server.answer(&line).await else {
            continue;
        };
        answer["jsonrpc"] = "2.0".into();
        let mut bytes = serde_json::to_vec(&answer).into_diagnostic()?;
        bytes.push(b'\n');
        crate::output::write(&bytes)?;
    }
    Ok(())
}

impl Server {
    /// The response to one message; notifications have none.
    async fn answer(&self, line: &str) -> Option<Value> {
        let mut message = match serde_json::from_str::<Value>(line) {
            Ok(message) => message,
            Err(error) => {
                return Some(json!({
                    "id": null,
                    "error": { "code": -32700, "message": error.to_string() },
                }))
            }
        };
        let id = message.get("id").filter(|id| !id.is_null())?.clone();
        let result = match message["method"].as_str().unwrap_or_default() {
            "initialize" => json!({
                "protocolVersion": PROTOCOL,
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "salp", "version": env!("CARGO_PKG_VERSION") },
                "instructions": INSTRUCTIONS,
            }),
            "ping" => json!({}),
            "tools/list" => json!({ "tools": tools() }),
            "tools/call" => {
                let input = match message
                    .get_mut("params")
                    .and_then(|params| params.get_mut("arguments"))
                    .map(Value::take)
                {
                    None | Some(Value::Null) => json!({}),
                    Some(arguments @ Value::Object(_)) => arguments,
                    _ => {
                        return Some(json!({
                            "id": id,
                            "error": { "code": -32602, "message": "`arguments` must be an object" },
                        }))
                    }
                };
                let name = message["params"]["name"].as_str().unwrap_or_default();
                // A failed tool is an answer the agent reads, not a protocol error.
                match self.call_tool(name, input).await {
                    Ok(text) => {
                        json!({ "content": [{ "type": "text", "text": shorten(text) }] })
                    }
                    Err(error) => json!({
                        "content": [{ "type": "text", "text": explain(&error) }],
                        "isError": true,
                    }),
                }
            }
            method => {
                return Some(json!({
                    "id": id,
                    "error": { "code": -32601, "message": format!("unknown method `{method}`") },
                }))
            }
        };
        let mut answer = json!({ "id": id });
        answer["result"] = result;
        Some(answer)
    }

    fn root(&self) -> String {
        self.project.request_root()
    }

    /// Where files are read: the project until the draft exists.
    async fn read_root(&self) -> Result<String> {
        let drafts = draft::list(&self.service, &self.project).await?;
        let stored = drafts.iter().any(|draft| draft.id == self.name());
        Ok(if stored {
            self.root()
        } else {
            self.project.path.to_string()
        })
    }

    /// Keep the files of `root` between searches, which read only what changed
    /// then. An open session holds them, also for searches outside of it.
    async fn keep_searchable(&self, root: &str) -> Result<()> {
        let mut searched = self.searched.lock().await;
        if let Some((known, _)) = &*searched {
            if known == root {
                return Ok(());
            }
        }
        if let Some((_, session_id)) = searched.take() {
            let close = SearchRequest::CloseSession(SessionIdRequest { session_id });
            self.service
                .search(close)
                .await
                .map_err(host_error_report)?;
        }
        let open = SearchRequest::OpenSession {
            root_path: root.to_owned(),
        };
        let SearchResponse::SessionOpened { session_id } =
            self.service.search(open).await.map_err(host_error_report)?
        else {
            return Err(miette::miette!("unexpected answer"));
        };
        *searched = Some((root.to_owned(), session_id));
        Ok(())
    }

    fn name(&self) -> &str {
        self.project.draft.as_deref().unwrap_or_default()
    }

    /// Created with the first change, so an agent that only reads leaves none.
    async fn open(&self) -> Result<()> {
        self.service
            .open_draft(DraftOpenRequest {
                root_path: self.project.path.to_string(),
                id: self.name().to_owned(),
                title: String::new(),
            })
            .await
            .map_err(host_error_report)?;
        draft::take_folder_changes(&self.service, &self.project).await
    }

    async fn read_files(&self, paths: &[String]) -> Result<String> {
        let root = self.read_root().await?;
        let mut out = String::new();
        for batch in paths.chunks(READ_BATCH) {
            let reads = batch.iter().map(|path| self.service.read_text(&root, path));
            for (path, result) in batch
                .iter()
                .zip(futures_util::future::join_all(reads).await)
            {
                let _ = writeln!(out, "=== {path}");
                match result {
                    Ok(text) => {
                        // Only the visible prefix and its last character can reach the client.
                        let remaining = ANSWER.saturating_sub(out.len()).min(text.len());
                        out.push_str(&text[..text.ceil_char_boundary(remaining)]);
                        out.push('\n');
                    }
                    Err(error) => {
                        let _ = writeln!(out, "(not read: {})", host_error_report(error));
                    }
                }
                if out.len() > ANSWER {
                    return Ok(out);
                }
            }
        }
        Ok(out)
    }

    async fn call_tool(&self, name: &str, input: Value) -> Result<String> {
        match name {
            "list_files" => {
                #[derive(Deserialize)]
                struct Input {
                    #[serde(default)]
                    folder: String,
                }
                let Input { folder } = parse(input)?;
                let folder = folder.trim_start_matches("./").trim_matches('/');
                let folder = if folder == "." { "" } else { folder };
                let mut paths = self
                    .service
                    .discover_files(&self.read_root().await?)
                    .await
                    .map_err(host_error_report)?;
                paths.retain(|path| {
                    folder.is_empty()
                        || path
                            .strip_prefix(folder)
                            .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
                });
                Ok(paths.join("\n"))
            }
            "read_files" => {
                #[derive(Deserialize)]
                struct Input {
                    paths: Vec<String>,
                }
                let Input { paths } = parse(input)?;
                self.read_files(&paths).await
            }
            "search_files" => {
                let query: SearchQuery = parse(input)?;
                let root_path = self.read_root().await?;
                self.keep_searchable(&root_path).await?;
                let found = SearchRequest::Search(SearchProjectRequest {
                    root_path,
                    overlays: Vec::new(),
                    query,
                    live_revision: None,
                });
                let SearchResponse::Matches { matches } = self
                    .service
                    .search(found)
                    .await
                    .map_err(host_error_report)?
                else {
                    return Err(miette::miette!("unexpected answer"));
                };
                let mut out = String::new();
                for index in 0..matches.len().min(MATCHES) {
                    let _ = writeln!(
                        out,
                        "{}:{}: {}",
                        matches.paths[matches.path_index[index] as usize],
                        matches.line[index],
                        matches.preview[index].trim()
                    );
                }
                match matches.len() {
                    0 => out.push_str("No matches.\n"),
                    found if found > MATCHES => {
                        out.push_str(&format!("({} more matches)\n", found - MATCHES));
                    }
                    _ => {}
                }
                Ok(out)
            }
            "edit_files" => {
                #[derive(Deserialize)]
                struct Input {
                    edits: Vec<Edit>,
                }
                let Input { edits } = parse(input)?;
                let edits = edits.into_iter().map(wire_edit).collect::<Result<_>>()?;
                self.open().await?;
                let (paths, check) = self
                    .service
                    .apply_draft(DraftApplyRequest {
                        root_path: self.root(),
                        edits,
                        check: true,
                    })
                    .await
                    .map_err(host_error_report)?;
                let mut out = format!("Changed {}\n", paths.join(", "));
                if let Some(check) = check {
                    out.push_str(&draft::describe_check(&check));
                }
                Ok(out)
            }
            "check" => {
                self.open().await?;
                let check = draft::check_draft(&self.service, &self.project).await?;
                Ok(draft::describe_check(&check))
            }
            "show_changes" => {
                self.open().await?;
                let changes = draft::changes(&self.service, self.root(), true).await?;
                let mut out = format!(
                    "Draft `{}`: {}\n",
                    self.name(),
                    draft::count(changes.len(), "changed file")
                );
                for change in &changes {
                    out.push_str(&match change.binary {
                        true => format!("{} (binary)\n", change.path),
                        false => draft::unified(change),
                    });
                }
                Ok(out)
            }
            "draft_folder" => {
                self.open().await?;
                let (path, taken) = self
                    .service
                    .materialize_draft(&self.root())
                    .await
                    .map_err(host_error_report)?;
                let taken = match taken.is_empty() {
                    true => String::new(),
                    false => format!("\nNow in the draft: {}", taken.join(", ")),
                };
                Ok(format!("{path}{taken}"))
            }
            "build" => {
                self.open().await?;
                let (_, stats, elapsed) = super::run_build(&BuildFlags {
                    profile: salp_project_config::DEV_PROFILE.into(),
                    mode: None,
                    config: self.config.clone(),
                    draft: Some(self.name().to_owned()),
                    // In the draft and gone with it: a build of an agent
                    // never replaces the packs its user is playing.
                    targets: vec![format!(
                        "{}/build",
                        salp_workspace::draft_root("", self.name()).trim_start_matches('/')
                    )],
                    strict: false,
                    timings: false,
                    no_cache: false,
                    overwrite: Vec::new(),
                    memory_outputs: false,
                    json_command: None,
                })
                .await?;
                Ok(format!(
                    "Built {} in {} ms",
                    draft::count(stats.files_written, "file"),
                    elapsed.as_millis()
                ))
            }
            "keep_draft" => {
                self.open().await?;
                let kept = draft::keep(&self.service, &self.project, Vec::new(), None).await?;
                Ok(draft::describe_kept(&kept))
            }
            "vanilla_example" | "search_docs" | "read_doc" => {
                let mut input = input;
                input["type"] = match name {
                    "vanilla_example" => "vanillaExample",
                    "search_docs" => "searchDocs",
                    _ => "readDoc",
                }
                .into();
                let request: KnowledgeRequest = parse(input)?;
                let response = self
                    .service
                    .knowledge(request)
                    .await
                    .map_err(host_error_report)?;
                serde_json::to_string(&response).into_diagnostic()
            }
            _ => Err(miette::miette!("unknown tool `{name}`")),
        }
    }
}

fn parse<T: serde::de::DeserializeOwned>(input: Value) -> Result<T> {
    salp_json::from_value(input).map_err(|error| miette::miette!("invalid input: {error}"))
}

fn explain(error: &miette::Report) -> String {
    let help = error.help().map(|help| format!("\n{help}"));
    format!("{error}{}", help.unwrap_or_default())
}

fn shorten(mut text: String) -> String {
    if text.len() > ANSWER {
        let end = text.floor_char_boundary(ANSWER);
        text.truncate(end);
        text.push_str("\n(cut off: ask for less at once)");
    }
    text
}

fn wire_edit(edit: Edit) -> Result<DraftEdit> {
    let Edit {
        path,
        find,
        text,
        all,
        delete,
    } = edit;
    Ok(match (delete, find, text) {
        (true, ..) => DraftEdit::Delete { path },
        (_, Some(find), text) => DraftEdit::Replace {
            path,
            find,
            replace: text.unwrap_or_default(),
            all,
        },
        (_, None, Some(text)) => DraftEdit::Write {
            path,
            text,
            expected: None,
        },
        _ => {
            return Err(miette::miette!(
                "the edit of `{path}` needs `text`, or `delete`"
            ))
        }
    })
}

fn tools() -> Value {
    let tool = |name: &str, description: &str, properties: Value, required: &[&str], read: bool| {
        json!({
            "name": name,
            "description": description,
            "inputSchema": {
                "type": "object",
                "properties": properties,
                "required": required,
            },
            "annotations": { "readOnlyHint": read, "openWorldHint": matches!(name, "vanilla_example" | "search_docs" | "read_doc") },
        })
    };
    let text = |description: &str| json!({ "type": "string", "description": description });
    let flag = |description: &str| json!({ "type": "boolean", "description": description });
    json!([
        tool(
            "list_files",
            "Project-relative paths of all project files, or those in one folder.",
            json!({ "folder": text("Folder to list; the whole project when left out") }),
            &[],
            true,
        ),
        tool(
            "read_files",
            "Read text files. Ask for all files you need in one call.",
            json!({ "paths": { "type": "array", "items": { "type": "string" } } }),
            &["paths"],
            true,
        ),
        tool(
            "search_files",
            "Search the text of all project files. Returns path:line: text.",
            json!({
                "pattern": text("Text, or a regular expression with `regex`"),
                "regex": flag("Treat the pattern as a regular expression"),
                "caseSensitive": flag("Match case"),
                "wholeWord": flag("Match whole words only"),
                "includeGlobs": { "type": "array", "items": { "type": "string" } },
                "excludeGlobs": { "type": "array", "items": { "type": "string" } },
            }),
            &["pattern"],
            true,
        ),
        tool(
            "edit_files",
            "Create, change and delete files in one step: all edits apply, or none. Returns the \
             problems the edits add, checked against the Bedrock schemas and references.",
            json!({
                "edits": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "path": text("Project-relative path"),
                            "find": text("Text to replace, which must occur once; leave out to write the whole file"),
                            "text": text("The new text"),
                            "all": flag("Replace every occurrence of `find`"),
                            "delete": flag("Delete the file"),
                        },
                        "required": ["path"],
                        "additionalProperties": false,
                    },
                },
            }),
            &["edits"],
            false,
        ),
        tool(
            "check",
            "Run every check and return the problems the draft adds to the project. Use it once, when done.",
            json!({}),
            &[],
            false,
        ),
        tool("show_changes", "The draft's changes as a diff.", json!({}), &[], false),
        tool(
            "draft_folder",
            "A folder with the draft's files, for scripts and other programs. Call it again after \
             they ran, to take over what they changed.",
            json!({}),
            &[],
            false,
        ),
        tool(
            "build",
            "Build the draft, to find errors of scripts and plugins. It never writes into Minecraft.",
            json!({}),
            &[],
            false,
        ),
        tool(
            "vanilla_example",
            "Vanilla files for an identifier such as minecraft:zombie, with the text of the best one.",
            json!({ "identifier": text("Vanilla identifier") }),
            &["identifier"],
            true,
        ),
        tool(
            "search_docs",
            "Search the Bedrock documentation.",
            json!({ "query": text("Words to look for") }),
            &["query"],
            true,
        ),
        tool(
            "read_doc",
            "Read one documentation page found with search_docs.",
            json!({ "url": text("Address of the page") }),
            &["url"],
            true,
        ),
        tool(
            "keep_draft",
            "Merge the draft into the project's files. Only when the user asks for it.",
            json!({}),
            &[],
            false,
        ),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server(temp: &tempfile::TempDir) -> Server {
        let config = temp.path().join("config.json").to_str().unwrap().to_owned();
        Server {
            service: CliHost::service(),
            project: project_root(&config).unwrap(),
            config,
            searched: Mutex::default(),
        }
    }

    #[tokio::test]
    async fn batched_reads_keep_order_and_cut_off_inside_a_multibyte_character() {
        let temp = tempfile::tempdir().unwrap();
        let server = server(&temp);
        let mut paths = Vec::new();
        let mut expected = String::new();
        for index in 0..=READ_BATCH {
            let path = format!("{index}.txt");
            let text = index.to_string();
            std::fs::write(temp.path().join(&path), &text).unwrap();
            writeln!(expected, "=== {path}\n{text}").unwrap();
            paths.push(path);
        }
        paths.push("large.txt".into());
        expected.push_str("=== large.txt\n");
        let text = format!("{}🚀more", "a".repeat(ANSWER - expected.len() - 1));
        std::fs::write(temp.path().join("large.txt"), &text).unwrap();
        expected.push_str(&text);
        expected.push('\n');
        paths.push("unseen.txt".into());
        let reply = server
            .call_tool("read_files", json!({ "paths": paths }))
            .await
            .unwrap();
        assert_eq!(shorten(reply), shorten(expected));
    }

    #[tokio::test]
    async fn initialization_selects_a_supported_version() {
        let temp = tempfile::tempdir().unwrap();
        let server = server(&temp);
        let request = json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2099-01-01"}});
        assert_eq!(
            server.answer(&request.to_string()).await.unwrap()["result"]["protocolVersion"],
            PROTOCOL
        );
    }

    fn annotations(name: &str) -> Value {
        tools()
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == name)
            .unwrap()["annotations"]
            .clone()
    }

    #[test]
    fn opening_or_syncing_a_draft_is_not_read_only() {
        for name in ["check", "show_changes", "draft_folder", "edit_files"] {
            assert_eq!(annotations(name)["readOnlyHint"], false, "{name}");
        }
        assert_eq!(annotations("list_files")["readOnlyHint"], true);
    }

    #[test]
    fn remote_docs_and_samples_advertise_external_access() {
        for name in ["vanilla_example", "search_docs", "read_doc"] {
            assert_eq!(annotations(name)["openWorldHint"], true, "{name}");
        }
        assert_eq!(annotations("read_files")["openWorldHint"], false);
    }

    #[test]
    fn edits_name_what_they_do() {
        let edit = |value: Value| wire_edit(serde_json::from_value(value).unwrap());
        assert!(edit(json!({ "path": "a" })).is_err());
        assert!(matches!(
            edit(json!({ "path": "a", "text": "x" })),
            Ok(DraftEdit::Write { .. })
        ));
        assert!(matches!(
            edit(json!({ "path": "a", "find": "x", "text": "y" })),
            Ok(DraftEdit::Replace { all: false, .. })
        ));
        assert!(matches!(
            edit(json!({ "path": "a", "delete": true })),
            Ok(DraftEdit::Delete { .. })
        ));
    }

    #[test]
    fn long_answers_end_at_a_character() {
        let short = shorten("ä".repeat(ANSWER));
        assert!(short.len() < ANSWER + 100 && short.ends_with("at once)"));
    }
}
