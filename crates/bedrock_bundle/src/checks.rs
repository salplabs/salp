//! The data as its author wrote it: what has to hold before a pass runs, and
//! where in a file a pass's error is.

use salp_bedrock_data::{in_folder, SHARED, TARGET};
use salp_json::document::{JsonDocument, JsonKind, JsonNode};
use std::collections::BTreeMap;

/// How a schema names a file of the data by its path.
const URLS: [&str; 2] = ["file:///data/", "/data/"];

/// What a shape of a block, and one of its boxes, can have.
const SHAPE_MEMBERS: &[&str] = &["like", "move", "textures", "textureSize", "boxes"];
/// `sides` stands for the first four.
const FACES: &[&str] = &["north", "east", "south", "west", "up", "down", "sides"];
/// The members of shapes and boxes that are lists of so many numbers.
const NUMBER_LISTS: &[(&str, &[usize], &str)] = &[
    ("move", &[3], "three numbers"),
    ("textureSize", &[2], "two numbers"),
    ("box", &[6], "six numbers"),
    ("rotation", &[3], "three numbers"),
    ("around", &[3], "three numbers"),
    ("unfold", &[2, 5], "two or five numbers"),
];
const BOX_MEMBERS: &[&str] = &[
    "box", "texture", "faces", "unfold", "mirror", "grow", "inside", "rotation", "around",
];

pub(crate) struct Authored(BTreeMap<String, JsonDocument>);

/// The line and column of `offset`, both from 1.
fn position(text: &str, offset: usize) -> (usize, usize) {
    let before = &text[..text.floor_char_boundary(offset)];
    let line = before.matches('\n').count() + 1;
    let start = before.rfind('\n').map_or(0, |at| at + 1);
    (line, before[start..].chars().count() + 1)
}

fn at(path: &str, text: &str, offset: u32, message: impl std::fmt::Display) -> String {
    let (line, column) = position(text, offset as usize);
    format!("{path}:{line}:{column}: {message}")
}

/// The path that `reference` in the document at `base` leads to.
fn resolve(base: &str, reference: &str) -> String {
    if let Some(path) = URLS.iter().find_map(|url| reference.strip_prefix(url)) {
        return path.to_owned();
    }
    let mut parts: Vec<&str> = base.split('/').collect();
    parts.pop();
    for part in reference.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            part => parts.push(part),
        }
    }
    parts.join("/")
}

/// The file and the place in it that `reference` in the file at `path` names.
fn target<'r>(path: &str, reference: &'r str) -> (String, &'r str) {
    let (file, pointer) = reference.split_once('#').unwrap_or((reference, ""));
    match file {
        "" => (path.to_owned(), pointer),
        file => (resolve(path, file), pointer),
    }
}

fn owner(path: &str) -> &str {
    path.split_once('/').map_or(path, |(owner, _)| owner)
}

fn numbers(version: &str) -> Option<Vec<u32>> {
    version.split('.').map(|part| part.parse().ok()).collect()
}

impl Authored {
    /// The file at `path` without comments or whitespace, so passes compile,
    /// and hosts parse, the bytes the bundle ships.
    pub(crate) fn minified(&self, path: &str) -> Result<Vec<u8>, String> {
        let authored = &self.0[path];
        let text = salp_json::minify_json(authored.source());
        let compact = JsonDocument::parse_strict(text.as_str(), None)
            .map_err(|error| format!("{path}: minifying broke it: {error}"))?;
        if compact.root_value() != authored.root_value() {
            return Err(format!("{path}: minifying changed its value"));
        }
        Ok(text.into_bytes())
    }

    /// Every file as JSON with comments, or each file's first syntax error.
    pub(crate) fn parse(files: &BTreeMap<String, Vec<u8>>) -> Result<Self, String> {
        let mut documents = BTreeMap::new();
        let mut errors = Vec::new();
        for (path, bytes) in files {
            let text = match std::str::from_utf8(bytes) {
                Ok(text) => text,
                Err(error) => {
                    errors.push(format!("{path}: not UTF-8: {error}"));
                    continue;
                }
            };
            let document = JsonDocument::parse(text);
            if let Some(issue) = document.first_error() {
                errors.push(at(path, text, issue.span.start, issue.message()));
            }
            documents.insert(path.clone(), document);
        }
        if errors.is_empty() {
            Ok(Self(documents))
        } else {
            Err(errors.join("\n"))
        }
    }

    /// The parts of the data fit together: every link leads somewhere, no
    /// folder uses one it must not, and the versions agree.
    pub(crate) fn check(&self) -> Result<(), String> {
        let mut errors = Vec::new();
        let shared_kinds = self.file_types(SHARED);
        for (path, document) in &self.0 {
            let schema = in_folder(path, "schema/");
            let mut key = None;
            for node in document.nodes() {
                if node.kind() == JsonKind::Key {
                    key = node.text();
                    continue;
                }
                let named = key.take();
                let mut error = |message: String| {
                    errors.push(at(path, document.source(), node.span().start, message));
                };
                if schema && node.get("default").and_then(JsonNode::as_array).is_some() {
                    let types = self.types(path, node);
                    if !types.is_empty() && !types.contains(&"array") {
                        let types = types.join(" or ");
                        error(format!(
                            "`default` is a list, but the value is {types}: the editor would offer the whole list as one value"
                        ));
                    }
                }
                if named == Some("x-salp-reference") && owner(path) == SHARED {
                    let kind = node.get("kind").and_then(JsonNode::as_str);
                    if let Some(kind) = kind.filter(|kind| !shared_kinds.contains(kind)) {
                        error(format!(
                            "`{SHARED}/` can't use the file type `{kind}` of another folder"
                        ));
                    }
                }
                let Some(text) = node.as_str() else {
                    continue;
                };
                let url = URLS.iter().any(|url| text.starts_with(url));
                if !url && !(schema && named == Some("$ref") && !text.contains(':')) {
                    continue;
                }
                if let Err(message) = self.follow(path, text) {
                    error(message);
                }
            }
        }
        self.check_versions(&mut errors);
        self.check_shapes(&mut errors);
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join("\n"))
        }
    }

    /// The ids of the file types `folder` defines.
    fn file_types(&self, folder: &str) -> Vec<&str> {
        let prefix = format!("{folder}/fileDefinition/");
        self.0
            .iter()
            .filter(|(path, _)| path.starts_with(&prefix))
            .filter_map(|(_, document)| document.root()?.get("id")?.as_str())
            .collect()
    }

    /// The types `schema` in the file at `path` names itself or through the
    /// references it follows.
    fn types<'a>(&'a self, path: &str, mut schema: JsonNode<'a>) -> Vec<&'a str> {
        let mut path = path.to_owned();
        let mut types = Vec::new();
        // References that lead in a circle end too.
        for _ in 0..8 {
            if let Some(named) = schema.get("type") {
                let several = named.as_array().into_iter().flat_map(|list| list.iter());
                types.extend(several.chain([named]).filter_map(JsonNode::as_str));
            }
            let Some(reference) = schema.get("$ref").and_then(JsonNode::as_str) else {
                break;
            };
            let (file, pointer) = target(&path, reference);
            let root = self.0.get(&file).and_then(JsonDocument::root);
            let Some(next) = root.and_then(|root| root.pointer(pointer)) else {
                break;
            };
            (path, schema) = (file, next);
        }
        types
    }

    fn follow(&self, path: &str, reference: &str) -> Result<(), String> {
        let (target, pointer) = target(path, reference);
        let (from, to) = (owner(path), owner(&target));
        if to != from && to != SHARED {
            return Err(match from == SHARED {
                true => format!("`{SHARED}/` can't use a file of another folder: {reference}"),
                false => format!("`{from}/` can only use `{SHARED}/` and itself: {reference}"),
            });
        }
        let Some(document) = self.0.get(&target) else {
            return Err(format!("{target} doesn't exist"));
        };
        if !pointer.is_empty() && !pointer.starts_with('/') {
            return Err(format!("write what follows # as a path: {reference}"));
        }
        match document.root().and_then(|root| root.pointer(pointer)) {
            Some(_) => Ok(()),
            None => Err(format!("{target} has no {pointer}")),
        }
    }

    fn check_versions(&self, errors: &mut Vec<String>) {
        let latest_path = format!("{TARGET}/minecraftVersions.json");
        let formats_path = format!("{TARGET}/formatVersions.json");
        let root = |path: &str| self.0.get(path).and_then(JsonDocument::root);
        let (Some(latest), Some(formats)) = (root(&latest_path), root(&formats_path)) else {
            // Loading the data names what is missing.
            return;
        };
        let formats: Vec<_> = formats
            .get("formatVersions")
            .and_then(JsonNode::as_array)
            .into_iter()
            .flat_map(|formats| formats.iter())
            .collect();
        let mut error = |path: &str, node: JsonNode<'_>, message: String| {
            errors.push(at(path, self.0[path].source(), node.span().start, message));
        };
        let mut previous = None;
        for &format in &formats {
            let version = format.as_str().and_then(numbers);
            if version.is_none() || version <= previous {
                let message = "list every version once, oldest first".into();
                error(&formats_path, format, message);
            }
            previous = version;
        }
        let stable = latest.get("stable");
        if let Some(stable) = stable {
            if !formats
                .iter()
                .any(|format| format.as_str() == stable.as_str())
            {
                let message = format!("{formats_path} doesn't list the stable version");
                error(&latest_path, stable, message);
            }
        }
        // Without a preview newer than the stable version, both are the same.
        if let Some(preview) = latest.get("preview") {
            if formats.last().and_then(|format| format.as_str()) != preview.as_str() {
                let message = format!("the preview version must be the last of {formats_path}");
                error(&latest_path, preview, message);
            }
        }
    }

    /// The app expands the shapes of blocks when it starts, so a mistake has to
    /// show up here: a member it wouldn't read, or a shape that leads nowhere.
    fn check_shapes(&self, errors: &mut Vec<String>) {
        let path = format!("{TARGET}/studio/voxel/blockModels.json");
        let Some(document) = self.0.get(&path) else {
            // Loading the data names what is missing.
            return;
        };
        let Some(shapes) = document.root().and_then(JsonNode::as_object) else {
            errors.push(format!("{path}: expected a JSON object"));
            return;
        };
        let mut error = |node: JsonNode<'_>, message: String| {
            errors.push(at(&path, document.source(), node.span().start, message));
        };
        for (_, shape) in shapes.iter() {
            // An entry with bones is a Bedrock geometry.
            if shape.get("bones").is_some() {
                continue;
            }
            if shape.get("boxes").is_none() && shape.get("like").is_none() {
                error(shape, "a shape needs `boxes` or `like`".into());
            }
            if let Some(boxes) = shape
                .get("boxes")
                .filter(|boxes| boxes.as_array().is_none())
            {
                error(boxes, "write `boxes` as a list".into());
            }
            let boxes = shape.get("boxes").and_then(JsonNode::as_array);
            let boxes: Vec<_> = boxes.into_iter().flat_map(|boxes| boxes.iter()).collect();
            let known = std::iter::once((shape, SHAPE_MEMBERS))
                .chain(boxes.iter().map(|node| (*node, BOX_MEMBERS)));
            for (node, members) in known {
                let object = node.as_object();
                for (name, value) in object.into_iter().flat_map(|object| object.iter()) {
                    if !members.contains(&name) {
                        error(value, format!("a shape has no `{name}`"));
                    }
                }
            }
            let numbers = |node: JsonNode<'_>| {
                let list = node.as_array()?;
                let numbers = list.iter().filter_map(JsonNode::as_f64).count();
                (numbers == list.iter().count()).then_some(numbers)
            };
            for (name, wanted, message) in NUMBER_LISTS {
                for node in std::iter::once(shape).chain(boxes.iter().copied()) {
                    let list = node.get(name);
                    if let Some(list) = list
                        .filter(|list| !numbers(*list).is_some_and(|found| wanted.contains(&found)))
                    {
                        error(list, format!("write `{name}` as {message}"));
                    }
                }
            }
            for node in boxes {
                if node.get("box").is_none() {
                    error(node, "a box needs its size in `box`".into());
                }
                let Some(faces) = node.get("faces") else {
                    continue;
                };
                let Some(named) = faces.as_object() else {
                    error(faces, "write `faces` as an object".into());
                    continue;
                };
                for (name, face) in named.iter() {
                    if !FACES.contains(&name) {
                        let known = FACES.join(", ");
                        error(face, format!("a box has no face `{name}`, only {known}"));
                    }
                }
            }
            let (mut base, mut steps) = (shape, 0);
            while let Some(like) = base.get("like") {
                let Some(next) = like.as_str().and_then(|name| shapes.get(name)) else {
                    error(like, "no shape has this name".into());
                    break;
                };
                steps += 1;
                if next.get("bones").is_some() || steps > shapes.len() {
                    error(like, "a shape can only be like another shape".into());
                    break;
                }
                base = next;
            }
        }
    }

    /// `error` of a pass, starting with the file, line and column it is
    /// about. Passes name a file of the data, sometimes with a pointer, an
    /// instruction or a place in the minified text.
    pub(crate) fn locate(&self, error: &str) -> String {
        // The longest name wins where one is the start of another.
        let named = self
            .0
            .iter()
            .filter_map(|(path, document)| Some((error.find(path.as_str())?, path, document)))
            .min_by_key(|(start, path, _)| (*start, std::cmp::Reverse(path.len())));
        let Some((start, path, document)) = named else {
            return error.to_owned();
        };
        let rest = &error[start + path.len()..];
        let (node, message) = locate_in(document, rest);
        let message = match message.strip_prefix(": ") {
            Some(message) => message,
            // The path is part of a sentence.
            None => error,
        };
        match node {
            Some(node) => at(path, document.source(), node.span().start, message),
            None => format!("{path}: {message}"),
        }
    }
}

/// The node of `document` that `rest` of an error is about, and what is left
/// of the error.
fn locate_in<'d, 'e>(document: &'d JsonDocument, rest: &'e str) -> (Option<JsonNode<'d>>, &'e str) {
    let root = document.root();
    if let Some(pointed) = rest.strip_prefix('#') {
        let end = pointed.find(": ").unwrap_or(pointed.len());
        let node = root.and_then(|root| root.pointer(&pointed[..end]));
        return (node, &pointed[end..]);
    }
    if let Some(at) = rest.find("instruction ") {
        let digits = rest[at + "instruction ".len()..]
            .split(|character: char| !character.is_ascii_digit())
            .next();
        let index: Option<usize> = digits.and_then(|digits| digits.parse().ok());
        let instructions = root.and_then(JsonNode::as_array);
        return (index.and_then(|index| instructions?.get(index)), rest);
    }
    let column = rest
        .rsplit_once(" at line 1 column ")
        .and_then(|(before, column)| {
            let column: usize = column.trim().parse().ok()?;
            Some((before, column))
        });
    let Some((message, column)) = column else {
        return (None, rest);
    };
    // Minifying keeps every node, so the same one stands in the authored text.
    let minified = JsonDocument::parse(salp_json::minify_json(document.source()));
    let index = minified
        .nodes()
        .take_while(|node| (node.span().start as usize) < column)
        .count();
    (document.nodes().nth(index.saturating_sub(1)), message)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parsed(files: &[(&str, &str)]) -> Result<Authored, String> {
        let files = files
            .iter()
            .map(|(path, text)| ((*path).to_owned(), text.as_bytes().to_vec()))
            .collect();
        Authored::parse(&files)
    }

    fn errors(files: &[(&str, &str)]) -> String {
        parsed(files).unwrap().check().err().unwrap_or_default()
    }

    #[test]
    fn syntax_errors_of_every_file_name_their_line() {
        let error = parsed(&[
            ("bedrock/a.json", "{\n\t\"é\": 1,,\n}"),
            ("bedrock/b.json", "{} // fine"),
            ("salp/c.json", "[1,]"),
        ])
        .err()
        .unwrap();
        let lines: Vec<&str> = error.lines().collect();
        assert_eq!(lines.len(), 2, "{error}");
        assert!(lines[0].starts_with("bedrock/a.json:2:9: "), "{error}");
        assert!(lines[1].starts_with("salp/c.json:1:3: "), "{error}");
    }

    #[test]
    fn links_lead_to_a_place_that_exists() {
        const B: &str = r#"{"definitions": {"a/b": {"~c": [1, {"d": 2}]}}}"#;
        let check = |reference: &str| {
            let a = format!("{{\n  \"$ref\": \"{reference}\"\n}}");
            errors(&[
                ("bedrock/schema/x/a.json", &a),
                ("bedrock/schema/x/b.json", B),
                ("salp/schema/b.json", B),
            ])
        };
        for reference in [
            "#",
            "./b.json",
            "../x/b.json#/definitions/a~1b/~0c/1/d",
            "file:///data/salp/schema/b.json#/definitions",
            "/data/bedrock/schema/x/b.json#",
            "https://json-schema.org/draft-07/schema",
        ] {
            assert_eq!(check(reference), "", "{reference}");
        }
        for (reference, message) in [
            ("c.json", "bedrock/schema/x/c.json doesn't exist"),
            ("b.json#/definitions/c", "b.json has no /definitions/c"),
            ("#name", "as a path"),
            (
                "/data/java/schema/a.json",
                "can only use `salp/` and itself",
            ),
        ] {
            let error = check(reference);
            assert!(
                error.starts_with("bedrock/schema/x/a.json:2:11: "),
                "{error}"
            );
            assert!(error.contains(message), "{error}");
        }
    }

    #[test]
    fn only_lists_have_lists_as_their_default() {
        let check = |schema: &str| {
            errors(&[
                ("bedrock/schema/a.json", schema),
                (
                    "bedrock/schema/name.json",
                    r##"{"$ref": "#/definitions/name", "definitions": {"name": {"type": "string"}}}"##,
                ),
            ])
        };
        for schema in [
            r#"{"type": "array", "items": {"$ref": "name.json"}, "default": ["a"]}"#,
            r#"{"type": ["string", "array"], "default": ["a"]}"#,
            r#"{"default": ["a"]}"#,
            r#"{"properties": {"default": {"type": "string"}}}"#,
            r##"{"default": ["a"], "$ref": "#"}"##,
        ] {
            assert_eq!(check(schema), "", "{schema}");
        }
        for schema in [
            r#"{"type": "array", "items": {"$ref": "name.json", "default": ["a"]}}"#,
            r#"{"type": "string", "default": ["a"]}"#,
        ] {
            let error = check(schema);
            assert!(error.starts_with("bedrock/schema/a.json:1:"), "{error}");
            assert!(error.contains("the value is string"), "{error}");
        }
    }

    #[test]
    fn the_shared_folder_uses_no_other_folder() {
        let check = |schema: &str| {
            errors(&[
                ("bedrock/fileDefinition/fog.json", r#"{"id": "fog"}"#),
                ("bedrock/schema/a.json", "{}"),
                ("salp/fileDefinition/config.json", r#"{"id": "config"}"#),
                ("salp/schema/a.json", schema),
            ])
        };
        assert_eq!(check(r#"{"x-salp-reference": {"kind": "config"}}"#), "");
        for schema in [
            r#"{"$ref": "../../bedrock/schema/a.json"}"#,
            r#"{"$ref": "file:///data/bedrock/schema/a.json"}"#,
            r#"{"x-salp-reference": {"kind": "fog"}}"#,
        ] {
            let error = check(schema);
            assert!(error.contains("salp/schema/a.json:1:"), "{error}");
            assert!(error.contains("`salp/` can't use"), "{error}");
        }
    }

    #[test]
    fn the_latest_versions_match_the_format_versions() {
        let check = |latest: &str, formats: &str| {
            errors(&[
                ("bedrock/minecraftVersions.json", latest),
                (
                    "bedrock/formatVersions.json",
                    &format!("{{\"formatVersions\": {formats}}}"),
                ),
            ])
        };
        let latest = r#"{"stable": "1.9.0", "preview": "1.10.0"}"#;
        assert_eq!(check(latest, r#"["1.8.0", "1.9.0", "1.10.0"]"#), "");
        for (formats, message) in [
            (r#"["1.9.0", "1.8.0", "1.10.0"]"#, "oldest first"),
            (r#"["1.9.0", "1.9.0", "1.10.0"]"#, "every version once"),
            (r#"["1.8.0", "1.10.0"]"#, "doesn't list the stable version"),
            (r#"["1.9.0"]"#, "must be the last"),
        ] {
            let error = check(latest, formats);
            assert!(error.contains(message), "{error}");
        }
    }

    #[test]
    fn shapes_have_known_members_and_an_existing_base() {
        let check = |shape: &str| {
            let models = format!(
                "{{\"geo\": {{\"bones\": []}},\n\"cube\": {{\"boxes\": [{{\"box\": [0, 0, 0, 1, 1, 1]}}]}},\n\"a\": {shape}}}"
            );
            errors(&[("bedrock/studio/voxel/blockModels.json", &models)])
        };
        assert_eq!(check(r#"{"like": "cube", "textures": {"*": "a"}}"#), "");
        for (shape, message) in [
            (r#"{"texture": "a"}"#, "a shape has no `texture`"),
            (r#"{"boxes": [{"box": [0, 0, 0, 1, 1]}]}"#, "six numbers"),
            (r#"{"boxes": [{"size": 1}]}"#, "a shape has no `size`"),
            (r#"{"boxes": [{"texture": "a"}]}"#, "needs its size"),
            (
                r#"{"boxes": {"box": [0, 0, 0, 1, 1, 1]}}"#,
                "`boxes` as a list",
            ),
            (r#"{"textures": {"*": "a"}}"#, "needs `boxes` or `like`"),
            (r#"{"like": "cube", "move": 1}"#, "`move` as three numbers"),
            (
                r#"{"boxes": [{"box": [0, 0, 0, 1, 1, 1], "faces": {"top": null}}]}"#,
                "no face `top`",
            ),
            (
                r#"{"boxes": [{"box": [0, 0, 0, 1, 1, 1], "faces": []}]}"#,
                "`faces` as an object",
            ),
            (r#"{"like": "b"}"#, "no shape has this name"),
            (r#"{"like": "geo"}"#, "like another shape"),
            (r#"{"like": "a"}"#, "like another shape"),
        ] {
            let error = check(shape);
            assert!(error.contains("blockModels.json:3:"), "{error}");
            assert!(error.contains(message), "{error}");
        }
    }

    #[test]
    fn errors_of_a_pass_name_the_authored_line() {
        let authored = parsed(&[(
            "bedrock/a.json",
            "[\n  // one\n  {\"b c\": [true]},\n  \"é\",\n  {\"d\": 2}\n]",
        )])
        .unwrap();
        for (error, located) in [
            (
                "x: bedrock/a.json#/0/b c/0: bad",
                "bedrock/a.json:3:12: bad",
            ),
            (
                "bedrock/a.json: instruction 2 (d): bad",
                "bedrock/a.json:5:3: instruction 2 (d): bad",
            ),
            // The value in `[{"b c":[true]},"é",{"d":2}]`.
            (
                "bedrock/a.json: invalid type at line 1 column 27",
                "bedrock/a.json:5:9: invalid type",
            ),
            ("bedrock/a.json: bad", "bedrock/a.json: bad"),
            (
                "it names bedrock/a.json twice",
                "bedrock/a.json: it names bedrock/a.json twice",
            ),
            ("nothing named", "nothing named"),
        ] {
            assert_eq!(authored.locate(error), located);
        }
    }
}
