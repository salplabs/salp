//! Reads and checks the file definitions of a data checkout.
//!
//! Runtime catalogs read what this prepared, [`PreparedDefinitions`].
//!
//! Compile-only, so its functions are `#[inline]`: see `salp_bedrock_bundle`.

use super::*;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RawFeatureView {
    category: String,
    group: Option<String>,
    label: String,
    folder_label: String,
    #[serde(default)]
    show_file_name: bool,
}

impl FileFeatureView {
    #[inline]
    fn group_labels(&self) -> (&str, &str, bool) {
        (&self.label, &self.folder_label, self.show_file_name)
    }
}

#[derive(Debug, Default, Deserialize)]
struct RawDocumentation {
    #[serde(default, rename = "baseUrl")]
    base_url: Option<String>,
}

impl PreparedDefinitions {
    /// Each definition's schema entry, `(id, document)`, for chunking.
    #[inline]
    pub(crate) fn schema_entries(&self) -> Vec<(String, String)> {
        let mut entries: Vec<(String, String)> = Vec::new();
        for definition in &self.definitions {
            if !definition.schema.is_empty() && !entries.iter().any(|(id, _)| *id == definition.id)
            {
                entries.push((definition.id.clone(), definition.schema.clone()));
            }
        }
        entries
    }
}

#[derive(Debug, Deserialize)]
struct RawDefinition {
    #[serde(default, rename = "numericKeyOrder")]
    numeric_key_order: Vec<String>,
    #[serde(default, rename = "molangContext")]
    molang_context: Option<String>,
    id: String,
    #[serde(default)]
    schema: Option<String>,
    #[serde(default)]
    detect: RawDetect,
    #[serde(default, rename = "packSpiderSeed")]
    pack_spider_seed: bool,
    #[serde(default, rename = "packSpiderSeedPriority")]
    pack_spider_seed_priority: Option<u32>,
    #[serde(default, rename = "lightningCache")]
    lightning_cache: Option<String>,
    /// One file per pack that many features add records to.
    #[serde(default)]
    shared: bool,
    #[serde(default)]
    feature: FeatureMembership,
    #[serde(default)]
    duplicate: Option<FeatureDuplication>,
    #[serde(rename = "featureView")]
    feature_view: RawFeatureView,
    #[serde(default)]
    documentation: Option<RawDocumentation>,
}

#[derive(Debug, Default, Deserialize)]
struct RawDetect {
    #[serde(default)]
    matcher: Matchers,
    #[serde(default)]
    scope: Matchers,
    #[serde(default, rename = "fileExtensions")]
    file_extensions: Vec<String>,
    #[serde(default, rename = "fileContent")]
    file_content: Vec<String>,
    /// A matching folder may hold other JSON. Require one of these paths in nonempty documents.
    #[serde(default, rename = "pathContent")]
    path_content: Vec<String>,
    #[serde(default, rename = "packType")]
    pack_type: Matchers,
}

#[derive(Debug, Default, Deserialize)]
#[serde(untagged)]
enum Matchers {
    One(String),
    Many(Vec<String>),
    #[default]
    None,
}

impl Matchers {
    #[inline]
    fn into_vec(self) -> Vec<String> {
        match self {
            Self::One(value) => vec![value],
            Self::Many(values) => values,
            Self::None => Vec::new(),
        }
    }
}

impl BedrockCatalog {
    #[inline]
    pub(crate) fn prepare_definitions() -> Result<PreparedDefinitions, BedrockSchemaError> {
        let mut numeric_key_order = Vec::new();
        let definition_files = BedrockDataHandle::current()?.folder_files("fileDefinition/")?;
        let mut definitions = Vec::new();
        let mut file_type_meta = BTreeMap::new();
        let mut feature_presentation: BTreeMap<String, FeaturePresentation> = BTreeMap::new();
        let mut group_labels = BTreeMap::from([
            (
                "file".to_owned(),
                ("File".to_owned(), "Files".to_owned(), true),
            ),
            (
                "imported".to_owned(),
                ("Imported".to_owned(), "Imported Files".to_owned(), true),
            ),
        ]);
        for file in &definition_files {
            let text = std::str::from_utf8(file.contents()).map_err(|error| {
                BedrockSchemaError::Data(format!("{}: {error}", file.path().display()))
            })?;
            let raw: RawDefinition = salp_json::from_str(text).map_err(|error| {
                BedrockSchemaError::Data(format!("{}: {error}", file.path().display()))
            })?;
            numeric_key_order.extend(raw.numeric_key_order);
            if raw.lightning_cache.is_some()
                || raw.feature != FeatureMembership::default()
                || raw.shared
                || raw.duplicate.is_some()
            {
                file_type_meta.insert(
                    raw.id.clone(),
                    FileTypeMeta {
                        pack_spider_seed: raw.pack_spider_seed,
                        pack_spider_seed_priority: raw.pack_spider_seed_priority,
                        lightning_cache: raw.lightning_cache.clone(),
                        shared: raw.shared,
                        feature: raw.feature.clone(),
                        duplicate: raw.duplicate.clone(),
                    },
                );
            }
            let view = FileFeatureView {
                category: raw.feature_view.category,
                group: raw.feature_view.group.unwrap_or_else(|| raw.id.clone()),
                label: raw.feature_view.label,
                folder_label: raw.feature_view.folder_label,
                show_file_name: raw.feature_view.show_file_name,
            };
            for (field, value) in [
                ("id", raw.id.as_str()),
                ("featureView.category", &view.category),
                ("featureView.group", &view.group),
                ("featureView.label", &view.label),
                ("featureView.folderLabel", &view.folder_label),
            ] {
                if value.trim().is_empty() || value.trim() != value {
                    return Err(BedrockSchemaError::Data(format!(
                        "{}: {field} needs a nonempty string without surrounding whitespace",
                        file.path().display()
                    )));
                }
            }
            if feature_presentation
                .get(&raw.id)
                .is_some_and(|previous| previous.view != view)
            {
                return Err(BedrockSchemaError::Data(format!(
                    "{}: duplicate classifier aliases declare conflicting featureView metadata",
                    raw.id
                )));
            }
            let (label, folder, show_file_name) = view.group_labels();
            if let Some((previous_label, previous_folder, previous_show_file_name)) =
                group_labels.get(&view.group)
            {
                if (
                    previous_label.as_str(),
                    previous_folder.as_str(),
                    *previous_show_file_name,
                ) != (label, folder, show_file_name)
                {
                    return Err(BedrockSchemaError::Data(format!(
                        "{}: conflicting presentation for shared group {}",
                        raw.id, view.group
                    )));
                }
            } else {
                group_labels.insert(
                    view.group.clone(),
                    (label.to_owned(), folder.to_owned(), show_file_name),
                );
            }
            let docs_url = raw
                .documentation
                .and_then(|docs| docs.base_url)
                .filter(|url| !url.is_empty());
            feature_presentation.insert(raw.id.clone(), FeaturePresentation { view, docs_url });
            let key = |member: &str, url: Option<String>| match url {
                Some(url) => match url.strip_prefix(BUNDLED_SCHEMA_URL) {
                    Some(key) => Ok(Some(key.to_owned())),
                    None => Err(BedrockSchemaError::Data(format!(
                        "{}: `{member}` must start with {BUNDLED_SCHEMA_URL}",
                        file.path().display()
                    ))),
                },
                None => Ok(None),
            };
            // Schema-less definitions such as texture and sound still
            // belong to the classifier even though they cannot validate.
            let schema = key("schema", raw.schema)?.unwrap_or_default();
            let molang_context = key("molangContext", raw.molang_context)?;
            let matchers = raw.detect.matcher.into_vec();
            let matchers = if matchers.is_empty() {
                vec![format!(
                    "**/{}",
                    file.path().file_name().unwrap().to_string_lossy()
                )]
            } else {
                matchers
            };
            let mut positive = Vec::new();
            let mut negative = Vec::new();
            for matcher in matchers {
                if let Some(negated) = matcher.strip_prefix('!') {
                    if negated.is_empty() {
                        return Err(BedrockSchemaError::Data(format!(
                            "{}: empty negated matcher",
                            raw.id
                        )));
                    }
                    negative.push(negated.to_owned());
                } else {
                    positive.push(matcher);
                }
            }
            if positive.is_empty() {
                return Err(BedrockSchemaError::Data(format!(
                    "{}: matcher list has no positive glob",
                    raw.id
                )));
            }
            let pack_types = raw.detect.pack_type.into_vec();
            let scope_prefixes = scope_needles(&pack_types, &raw.detect.scope.into_vec());
            // Validate authored globs when compiling source definitions even
            // when runtime classification uses `scope_prefixes` instead.
            let _ = build_glob_set(&positive)?;
            definitions.push(PreparedDefinition {
                molang_context,
                id: raw.id,
                schema,
                positive,
                negative,
                scope_prefixes,
                extensions: raw.detect.file_extensions,
                content_paths: raw.detect.file_content,
                path_content: raw.detect.path_content,
                pack_types,
            });
        }
        // Without project pack-type context, `manifest.json` is the ordinary
        // Bedrock pack manifest. Prefer it over editor/client manifests that
        // share the same file name.
        definitions.sort_by(|a, b| (a.id != "manifest", &a.id).cmp(&(b.id != "manifest", &b.id)));
        Ok(PreparedDefinitions {
            numeric_key_order,
            definitions,
            file_type_meta,
            feature_presentation,
        })
    }

    #[inline]
    pub(crate) fn seed_prepared_definitions(
        inputs: PreparedDefinitions,
    ) -> Result<Self, BedrockSchemaError> {
        BUNDLED
            .get_or_init(|| Self::from_prepared_definitions(inputs))
            .as_ref()
            .map(Self::fresh)
            .map_err(Clone::clone)
    }
}

/// Bridge `prefixMatchers` approximation: bare scope plus pack-root prefixes.
#[inline]
fn scope_needles(pack_types: &[String], scopes: &[String]) -> Vec<String> {
    let mut needles = Vec::with_capacity(scopes.len() * (1 + pack_types.len()));
    for scope in scopes {
        needles.push(scope.clone());
        for pack_type in pack_types {
            let Some(prefix) = salp_bedrock_data::default_pack_path(pack_type)
                .ok()
                .flatten()
            else {
                continue;
            };
            needles.push(format!("{}/{scope}", prefix.trim_end_matches('/')));
        }
    }
    needles
}
