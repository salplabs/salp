use salp_extension::{
    export, BuildMode, Content, EncodeContent, EncodeInput, File, Finalizer, Finding, Rule,
    LoadContent, LoadInput, Loaded, Loader, Pack, TransformInput, Transformed, Transformer,
};

struct Shout;

impl Transformer for Shout {
    fn apply(&self, input: &TransformInput<'_>) -> Result<Transformed, String> {
        if input.args.first() == Some(&"fail") {
            return Err("asked to fail".into());
        }
        match input.options {
            r#"{"mode":"omitSelf"}"# => {
                return Ok(Transformed {
                    omit_file: true,
                    ..Default::default()
                })
            }
            r#"{"mode":"badOmit"}"# => {
                return Ok(Transformed {
                    omit_dependencies: vec!["BP/outside.json".into()],
                    ..Default::default()
                })
            }
            _ => {}
        }
        if let Some(path) = input.args.first() {
            if input.dependency("BP/outside.json").is_some() {
                return Err("read escaped the dependency list".into());
            }
            let value = input.dependency_text(path).ok_or("missing dependency")?;
            return Ok(Transformed {
                content: Some(Content::Json(value)),
                omit_dependencies: vec![(*path).into()],
                ..Default::default()
            });
        }
        let Content::Json(json) = input.content else {
            return Err("expected JSON".into());
        };
        Ok(Transformed::json(format!(
            r#"{{"shouted":{},"path":"{}"}}"#,
            json, input.path
        )))
    }
}

/// Counts lines, and passes on the `@shout` statement the loader's options
/// list, as the `options.transformers` convention asks.
struct Lines;

impl Loader for Lines {
    fn load(&self, input: &LoadInput<'_>) -> Result<Loaded, String> {
        if input.path.ends_with(".copy") {
            return Ok(Loaded::passthrough());
        }
        let text = input.text().ok_or("the file is not UTF-8")?;
        // The options are a JSON object; the statement is a string in it.
        let transformers = input
            .options
            .find("\"@shout")
            .and_then(|start| {
                let statement = &input.options[start + 1..];
                Some(statement[..statement.find('"')?].to_owned())
            })
            .into_iter()
            .collect::<Vec<_>>();
        Ok(Loaded {
            content: LoadContent::Content {
                value: Content::Json(format!(r#"{{"lines":{}}}"#, text.lines().count())),
                transformers,
            },
            omit_file: input.path.ends_with(".source"),
            virtual_files: if text.starts_with("generate") {
                vec![
                    File::new("./generated.json", br#"{ "generated": true }"#),
                    File::new("./generated.bin", [0, 255, 128]),
                ]
            } else {
                Vec::new()
            },
        })
    }

    fn output_path(&self, path: &str) -> String {
        if path.ends_with(".copy") {
            return path.to_owned();
        }
        if let Some(path) = path.strip_suffix(".encoded") {
            return format!("{path}.packbin");
        }
        format!("{}.json", path.trim_end_matches(".txt"))
    }

    fn encode(&self, input: &EncodeInput<'_>) -> Result<Option<Vec<u8>>, String> {
        if input.path.ends_with(".copy") || input.path.ends_with(".source.json") {
            return Err("encoder must not see passthrough or omitted outputs".into());
        }
        if !input.path.ends_with(".packbin") {
            return Ok(None);
        }
        let EncodeContent::Json(json) = input.content else {
            return Err("expected transformed JSON".into());
        };
        if json.contains(r#""lines":3"#) {
            return Err("fixture rejected three lines".into());
        }
        let mode = match input.mode {
            BuildMode::Debug => 1,
            BuildMode::Production => 2,
        };
        let mut bytes = vec![0xff, mode];
        bytes.extend_from_slice(json.as_bytes());
        Ok(Some(bytes))
    }
}

struct Index;
impl Finalizer for Index {
    fn finalize(&self, pack: &Pack<'_>, _: &str) -> Result<Vec<File>, String> {
        if pack.read("excluded.txt").is_some() {
            return Err("read escaped the selection".into());
        }
        let content = pack
            .read_text("included.txt")
            .ok_or("missing UTF-8 input")?;
        Ok(vec![File::new("index.txt", content)])
    }
}

struct NoTodo;

impl Rule for NoTodo {
    fn check(&self, _: &str, source: &str) -> Result<Vec<Finding>, String> {
        Ok(source
            .match_indices("TODO")
            .map(|(start, marker)| Finding {
                message: "Resolve TODO".into(),
                range: Some(start..start + marker.len()),
                replacement: Some("DONE".into()),
            })
            .collect())
    }
}

struct Parity;

impl Loader for Parity {
    fn load(&self, input: &LoadInput<'_>) -> Result<Loaded, String> {
        if input.path.ends_with("/hidden.stage") {
            return Ok(Loaded { omit_file: true, ..Loaded::passthrough() });
        }
        let value = match input.text() {
            Some(text) => Content::Text(text.to_owned()),
            None => Content::Bytes(input.source.to_vec()),
        };
        Ok(Loaded {
            content: LoadContent::Content {
                value,
                transformers: vec!["@mix(./input.alias,./hidden.stage)".into()],
            },
            ..Loaded::passthrough()
        })
    }

    fn encode(&self, input: &EncodeInput<'_>) -> Result<Option<Vec<u8>>, String> {
        if !input.path.ends_with("/encoded.stage") {
            return Ok(None);
        }
        let Content::Bytes(bytes) = input.content else {
            return Err("expected transformed bytes".into());
        };
        let mode = if input.mode == BuildMode::Production { 2 } else { 1 };
        let mut encoded = vec![255, mode];
        encoded.extend_from_slice(bytes);
        Ok(Some(encoded))
    }
}

impl Transformer for Parity {
    fn resolve(&self, _: &str, argument: &str) -> Result<Option<String>, String> {
        Ok(argument.strip_suffix(".alias").map(|stem| format!("{stem}.txt")))
    }

    fn apply(&self, input: &TransformInput<'_>) -> Result<Transformed, String> {
        let Some(path) = input.args.first() else {
            return Err("missing argument".into());
        };
        let dependency = input.dependency(path).ok_or("missing dependency")?;
        if input.dependency("BP/hidden.stage").as_deref() != Some(&[255, 0]) {
            return Err("missing hidden input".into());
        }
        let value = match input.content {
            Content::Text("bad omit") => return Ok(Transformed {
                omit_dependencies: vec!["BP/undeclared.txt".into()],
                ..Default::default()
            }),
            Content::Text(text) => Content::Text(format!("{text}{}", String::from_utf8_lossy(&dependency))),
            Content::Bytes(bytes) => Content::Bytes([bytes, &dependency].concat()),
            Content::Json(_) => return Err("expected text or bytes".into()),
        };
        Ok(Transformed {
            content: Some(value),
            omit_dependencies: vec![(*path).into()],
            ..Default::default()
        })
    }
}

struct Typed;

impl Transformer for Typed {
    fn apply(&self, input: &TransformInput<'_>) -> Result<Transformed, String> {
        let args = input.arguments_json.ok_or("missing typed arguments")?;
        let path = input.args.first().ok_or("missing dependency")?;
        if input.args.len() != 1 {
            return Err("a literal became a dependency".into());
        }
        let base = input.dependency_text(path).ok_or("missing dependency contents")?;
        Ok(Transformed::json(format!(r#"{{"args":{args},"options":{},"base":{base}}}"#, input.options)))
    }
}

export! {
    finalizers: { "index" => Index },
    loaders: { "lines" => Lines, "parity" => Parity },
    transformers: { "shout" => Shout, "mix" => Parity, "typed" => Typed },
    rules: { "no-todo" => NoTodo },
}
