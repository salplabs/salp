//! Read the metadata of a property for each format version and project setting.

use super::*;
use crate::schema_keywords::FORMAT_VERSION;

/// How many different setting requirements one property can have.
const MAX_SETTINGS: usize = 3;

/// Collects the metadata of a property and what it depends on.
struct Probe<'a> {
    metadata: CompletionPropertyMetadata,
    schemas: &'a EmbeddedSchemas,
    failing: &'a [String],
    settings: Vec<(String, Node, &'static str)>,
    /// A schema whose values depend on the project came before the first known
    /// value.
    undecided: bool,
    /// The current schema is in a list of vanilla names.
    in_names: bool,
    /// The first value is a vanilla name.
    has_name: bool,
}

impl Probe<'_> {
    #[inline]
    fn authored(&self, schema: Schema<'_>) -> Option<Node> {
        let authored = schema.chunk().authored(schema);
        lasting(self.schemas.bundle, authored)
    }
}

/// The project settings that the authored `schema` requires, as JSON.
#[inline]
fn required_settings(schema: Node) -> Option<String> {
    let mut requires = schema.get("x-salp-requires")?.to_value();
    let object = requires.as_object_mut()?;
    object.remove("formatVersion");
    (!object.is_empty()).then(|| requires.to_string())
}

impl<'s> SchemaMetadataSink<'s> for Probe<'_> {
    #[inline]
    fn request(&self) -> SchemaMetadataRequest {
        SchemaMetadataSink::request(&self.metadata)
    }

    #[inline]
    fn enter(&mut self, schema_path: &str, schema: Schema<'s>) -> bool {
        self.in_names = schema_path.starts_with(VANILLA_NAMES);
        let varies = |schema: Node| {
            schema.get("x-salp-reference").is_some()
                || schema.get("x-salp-completion").is_some()
                || schema
                    .get("x-salp-version")
                    .is_some_and(|range| range.get("target").is_some())
        };
        if self.metadata.wants_values() && self.authored(schema).is_some_and(varies) {
            self.undecided = true;
        }
        true
    }

    #[inline]
    fn hides(&mut self, schema_path: &str, schema: Schema<'s>) -> bool {
        let Some(authored) = self.authored(schema) else {
            return schema.get("doNotSuggest").and_then(Schema::as_bool) == Some(true);
        };
        if authored.get("doNotSuggest").and_then(Schema::as_bool) == Some(true) {
            return true;
        }
        let Some(settings) = required_settings(authored) else {
            return false;
        };
        let fails = self.failing.contains(&settings);
        if !self.settings.iter().any(|(known, ..)| *known == settings) {
            let path = self.schemas.bundle.key(schema_path);
            let path = path.expect("bundled schemas are in documents");
            self.settings.push((settings, authored, path));
        }
        fails
    }

    #[inline]
    fn record_field(&mut self, field: SchemaMetadataField<'s>) {
        self.metadata.record_field(field);
    }

    #[inline]
    fn record_value(&mut self, value: Schema<'s>, description: Option<Schema<'s>>) {
        self.has_name |= self.in_names && self.metadata.first_value_option.is_none();
        self.metadata.record_value(value, description);
    }

    #[inline]
    fn record_value_set(&mut self, values: crate::Names, descriptions: ReferenceDescriptions) {
        self.metadata.record_value_set(values, descriptions);
    }

    #[inline]
    fn wants_values(&self) -> bool {
        self.metadata.wants_values()
    }

    #[inline]
    fn wants_descriptions(&self) -> bool {
        false
    }
}

/// The texts of a property for each combination of the settings it depends on.
#[derive(PartialEq)]
struct Read(Vec<(Vec<Setting>, Rc<Text>)>);

impl Compiler<'_> {
    #[inline]
    fn band(&self, band: usize) -> &BedrockCatalog {
        let (version, catalog) = &self.bands[band];
        catalog.get_or_init(|| {
            let mut catalog = self.catalog.clone();
            catalog.schemas.context =
                Arc::new(catalog.schemas.context.with_document_version(*version));
            catalog
        })
    }

    /// The property `node` of `document` for all format versions and all
    /// combinations of settings that make a difference.
    #[inline]
    pub(super) fn variants(
        &self,
        node: Node,
        document: &'static str,
    ) -> Result<Rc<[Variant]>, Unfit> {
        let key = (node.id(), document.as_ptr() as usize);
        if let Some(known) = self.properties.borrow().get(&key) {
            return Ok(Rc::clone(known));
        }
        // The last band is a document without a format version. If reading the
        // property for it doesn't check the version, the result is the same for
        // all versions.
        let last = self.bands.len() - 1;
        let (read, asked) = recording_reads(|| self.read(last, node, document));
        let is_bounded = asked.iter().any(|asked| asked.key() == FORMAT_VERSION);
        let mut found = vec![(Mask::one(last), read?)];
        if !is_bounded {
            found[0].0 = self.all;
        }
        for band in (0..last).filter(|_| is_bounded) {
            let read = self.read(band, node, document)?;
            let mask = Mask::one(band);
            match found.iter_mut().find(|(_, known)| *known == read) {
                Some((known, _)) => *known = known.or(mask),
                None => found.push((mask, read)),
            }
        }
        found.sort_by_key(|(mask, _)| std::cmp::Reverse(*mask));
        let variants: Rc<[Variant]> = found
            .into_iter()
            .flat_map(|(mask, read)| {
                read.0
                    .iter()
                    .map(|(settings, text)| Variant {
                        mask,
                        settings: settings.clone(),
                        text: Rc::clone(text),
                    })
                    .collect::<Vec<_>>()
            })
            .collect();
        self.properties
            .borrow_mut()
            .insert(key, Rc::clone(&variants));
        Ok(variants)
    }

    /// The property in one format version, for every combination of the
    /// settings it depends on.
    #[inline]
    fn read(&self, band: usize, node: Node, document: &'static str) -> Result<Read, Unfit> {
        let catalog = self.band(band);
        let live = catalog
            .in_context(node, document)
            .map_err(|_| "a schema has no projection")?;
        let read = |failing: &[String]| {
            let mut probe = Probe {
                metadata: Default::default(),
                schemas: &catalog.schemas,
                failing,
                settings: Vec::new(),
                undecided: false,
                in_names: false,
                has_name: false,
            };
            let objectish = catalog.completion_metadata(live, document, &mut probe);
            let is_live = probe.undecided && probe.metadata.default.is_none();
            let is_open = is_live && !probe.has_name;
            let property = probe.metadata.into_live("", objectish);
            let text = if property.hidden {
                Text {
                    texts: [
                        property.title,
                        property.description,
                        property.markdown,
                        None,
                    ],
                    hidden: true,
                    ..Default::default()
                }
            } else {
                Text {
                    texts: [
                        property.title,
                        property.description,
                        property.markdown,
                        property.sort_text,
                    ],
                    // Values from the project aren't known here. A vanilla name
                    // that comes first is known and can be stored.
                    snippet: if is_open {
                        String::new()
                    } else {
                        property.snippet.into_owned()
                    },
                    starter: if is_open {
                        String::new()
                    } else {
                        property.starter
                    },
                    deprecated: property.deprecated,
                    hidden: false,
                    live: is_live,
                }
            };
            (Rc::new(text), probe.settings)
        };
        // Settings that aren't met can make the property depend on further
        // settings, so repeat this until there are no new ones.
        let mut asked: Vec<(String, Node, &'static str)> = Vec::new();
        loop {
            let known = asked.len();
            let mut found = Vec::new();
            for failing in 0..1usize << known {
                let fails = |at: &usize| failing >> at & 1 != 0;
                let names: Vec<String> = (0..known)
                    .filter(fails)
                    .map(|at| asked[at].0.clone())
                    .collect();
                let (text, settings) = read(&names);
                let settled: Vec<Setting> = (0..known)
                    .map(|at| Setting(asked[at].1, asked[at].2, !fails(&at)))
                    .collect();
                found.push((settled, text));
                for setting in settings {
                    if !asked.iter().any(|(known, ..)| *known == setting.0) {
                        asked.push(setting);
                    }
                }
            }
            if asked.len() > MAX_SETTINGS {
                return Err("a property requires too many settings");
            }
            if asked.len() == known {
                if found.iter().all(|(_, text)| *text == found[0].1) {
                    found.truncate(1);
                    found[0].0.clear();
                }
                return Ok(Read(found));
            }
        }
    }
}
