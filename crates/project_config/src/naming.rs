//! Name templates: `packFolder` for pack folders and `fileName` for archives.

use salp_fs::normalize_slashes;

use crate::config::ProjectConfig;
use crate::target::PackKind;

/// What a placeholder such as `[pack]` stands for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Placeholder {
    Project,
    Pack,
    PackType,
    Profile,
    Label,
    /// Archives only: a pack folder that moves with every version would leave
    /// the old one behind.
    Version,
    /// Archives only.
    World,
}

impl Placeholder {
    const ALL: [(&'static str, Self); 7] = [
        ("project", Self::Project),
        ("pack", Self::Pack),
        ("packType", Self::PackType),
        ("profile", Self::Profile),
        ("label", Self::Label),
        ("version", Self::Version),
        ("world", Self::World),
    ];

    fn archive_only(self) -> bool {
        matches!(self, Self::Version | Self::World)
    }
}

enum Part<'t> {
    Text(&'t str),
    Placeholder(&'t str),
}

/// `template` in text and `[…]` parts; an unclosed bracket is text.
fn parts(template: &str) -> impl Iterator<Item = Part<'_>> {
    let mut rest = template;
    std::iter::from_fn(move || {
        if rest.is_empty() {
            return None;
        }
        if let Some((name, after)) = rest
            .strip_prefix('[')
            .and_then(|after| after.split_once(']'))
        {
            rest = after;
            return Some(Part::Placeholder(name));
        }
        // Past the first character, which may be an unclosed bracket.
        let start = rest.chars().next().map_or(0, char::len_utf8);
        let end = rest[start..]
            .find('[')
            .map_or(rest.len(), |index| start + index);
        let (text, after) = rest.split_at(end);
        rest = after;
        Some(Part::Text(text))
    })
}

fn placeholder(name: &str) -> Option<Placeholder> {
    Placeholder::ALL
        .into_iter()
        .find_map(|(known, placeholder)| (known == name).then_some(placeholder))
}

/// Which setting a template belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TemplateUse {
    /// `packFolder`: may hold `/` for nested folders.
    PackFolder,
    /// `fileName`: one file name without its extension.
    Archive,
}

/// Why `template` can't be used, for config errors.
pub(crate) fn check_template(template: &str, usage: TemplateUse) -> Result<(), String> {
    for part in parts(template) {
        match part {
            Part::Text(text) => {
                let invalid = text.chars().find(|c| {
                    c.is_control()
                        || matches!(
                            c,
                            '[' | ']' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'
                        )
                        || (*c == '/' && usage == TemplateUse::Archive)
                });
                if let Some(c) = invalid {
                    return Err(format!(
                        "`{template}` can't contain `{}`",
                        c.escape_default()
                    ));
                }
            }
            Part::Placeholder("packName") => {
                return Err(format!("`{template}`: [packName] is now [pack]"));
            }
            Part::Placeholder(name) => match placeholder(name) {
                Some(known) if known.archive_only() && usage == TemplateUse::PackFolder => {
                    return Err(format!("`{template}`: [{name}] only works in `fileName`"));
                }
                Some(_) => {}
                None => {
                    let known = Placeholder::ALL
                        .iter()
                        .filter(|(_, known)| usage == TemplateUse::Archive || !known.archive_only())
                        .map(|(name, _)| format!("[{name}]"))
                        .collect::<Vec<_>>()
                        .join(", ");
                    return Err(format!(
                        "`{template}`: unknown placeholder [{name}]; use {known}"
                    ));
                }
            },
        }
    }
    if template.contains('/')
        && template
            .split('/')
            .any(|segment| segment.trim_matches(['.', ' ']).is_empty())
    {
        return Err(format!("`{template}` must be a folder inside the target"));
    }
    Ok(())
}

const SEPARATORS: [char; 4] = ['-', '_', '.', ' '];

/// Fill in `template`. A placeholder without a value drops the separators
/// before it, or after it at the start of a name.
pub(crate) fn render_template(
    template: &str,
    value: impl Fn(Placeholder) -> Option<String>,
) -> String {
    let mut out = String::with_capacity(template.len() + 16);
    let mut skip_separators = false;
    // Only trim template text after the last supplied value.
    let mut value_end = 0;
    for part in parts(template) {
        match part {
            Part::Text(text) => {
                out.push_str(if skip_separators {
                    text.trim_start_matches(SEPARATORS)
                } else {
                    text
                });
                skip_separators = false;
            }
            Part::Placeholder(name) => {
                let value = placeholder(name)
                    .and_then(&value)
                    .filter(|value| !value.is_empty());
                match value {
                    Some(value) => {
                        out.push_str(&value);
                        value_end = out.len();
                        skip_separators = false;
                    }
                    None => {
                        // The `v` of `v[version]` belongs to the version.
                        if name == "version" && out.len() > value_end {
                            if let Some(rest) = out.strip_suffix('v') {
                                if rest.is_empty() || rest.ends_with(SEPARATORS) {
                                    out.truncate(rest.len());
                                }
                            }
                        }
                        out.truncate(
                            value_end + out[value_end..].trim_end_matches(SEPARATORS).len(),
                        );
                        skip_separators = out.is_empty() || out.ends_with('/');
                    }
                }
            }
        }
    }
    out
}

/// A profile's `packFolder` with everything but the pack filled in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackNaming {
    pub template: String,
    pub profile: String,
    pub label: Option<String>,
}

impl PackNaming {
    /// Whether names depend on what kind each pack's manifest declares.
    pub fn uses_kind(&self) -> bool {
        self.template.contains("[packType]")
    }

    /// The folder of the pack at `root`, with `/` between nested folders.
    pub fn folder(&self, config: &ProjectConfig, root: &str, kind: PackKind) -> String {
        let name = render_template(&self.template, |placeholder| match placeholder {
            Placeholder::Project => Some(file_safe(&config.name)),
            Placeholder::Pack => Some(file_safe(source_folder(root).unwrap_or(&config.name))),
            Placeholder::PackType => kind.type_name().map(str::to_owned),
            Placeholder::Profile => Some(file_safe(&self.profile)),
            Placeholder::Label => self.label.as_deref().map(file_safe),
            Placeholder::Version | Placeholder::World => None,
        });
        let folder = normalize_slashes(&name)
            .split('/')
            .map(|segment| segment.trim_end_matches(['.', ' ']))
            .filter(|segment| !segment.is_empty())
            .collect::<Vec<_>>()
            .join("/");
        if folder.is_empty() {
            "pack".into()
        } else {
            folder
        }
    }
}

/// The last folder of a pack's root; `None` for a pack at the project root.
pub(crate) fn source_folder(root: &str) -> Option<&str> {
    root.trim_end_matches('/')
        .rsplit('/')
        .next()
        .filter(|segment| !segment.is_empty() && *segment != ".")
}

/// `value` without the characters a file name can't hold on some system.
fn file_safe(value: &str) -> String {
    value
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '_'
            } else {
                c
            }
        })
        .collect()
}

/// What an archive's name is made of.
pub struct ArchiveName<'a> {
    pub project: &'a str,
    /// The packaged world, for world archives.
    pub world: Option<&'a str>,
    /// The pack, for archives of one.
    pub pack: Option<ArchivePack<'a>>,
    pub profile: &'a str,
    pub label: Option<&'a str>,
    pub version: Option<[u32; 3]>,
}

/// The pack an archive holds.
#[derive(Clone, Copy)]
pub struct ArchivePack<'a> {
    pub id: &'a str,
    /// Its folder in `config.json`.
    pub root: &'a str,
    pub kind: PackKind,
}

/// An archive's file name, from an export's `fileName` or the default
/// `[project]-[label]-[pack]-v[version]` (`[world]` first for worlds), such as
/// `my-addon-dev-v1_27_13.mcaddon`.
///
/// `fileName` keeps values as written. The default name has them as lowercase
/// slugs and packs by a short id, so it is unique and needs no quoting in a
/// shell or URL. The version uses underscores, as some phones take the text
/// after a dot for the file's type.
pub fn archive_name(template: Option<&str>, parts: &ArchiveName<'_>, extension: &str) -> String {
    let default = template.is_none();
    let template = template.unwrap_or(match parts.world {
        Some(_) => "[world]-[label]-v[version]",
        None => "[project]-[label]-[pack]-v[version]",
    });
    let text = |value: &str| {
        if default {
            slug(value)
        } else {
            file_safe(value)
        }
    };
    let stem = render_template(template, |placeholder| match placeholder {
        Placeholder::Project => Some(text(parts.project)),
        Placeholder::World => parts.world.map(text),
        Placeholder::Pack if default => parts.pack.map(|pack| slug(pack_abbreviation(pack.id))),
        Placeholder::Pack => parts
            .pack
            .map(|pack| text(source_folder(pack.root).unwrap_or(parts.project))),
        Placeholder::PackType => parts
            .pack
            .and_then(|pack| pack.kind.type_name())
            .map(str::to_owned),
        Placeholder::Profile => Some(text(parts.profile)),
        Placeholder::Label => parts.label.map(text),
        Placeholder::Version => parts
            .version
            .map(|[major, minor, patch]| format!("{major}_{minor}_{patch}")),
    });
    let stem = stem.trim().trim_end_matches(['.', ' ']);
    let stem = if stem.is_empty() { "export" } else { stem };
    format!("{stem}.{extension}")
}

/// The short name a default `.mcpack` name gives its pack: `bp`, `rp` or `sp`, else its id.
fn pack_abbreviation(id: &str) -> &str {
    match id {
        "behaviorPack" => "bp",
        "resourcePack" => "rp",
        "skinPack" => "sp",
        other => other,
    }
}

/// `text` in lowercase letters and digits, with a hyphen for each run of anything else.
fn slug(text: &str) -> String {
    let mut slug = String::with_capacity(text.len());
    for c in text.chars() {
        if c.is_alphanumeric() {
            slug.extend(c.to_lowercase());
        } else if !slug.is_empty() && !slug.ends_with('-') {
            slug.push('-');
        }
    }
    slug.trim_end_matches('-').to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn omitted_placeholders_never_trim_supplied_values() {
        for (project, template, expected) in [
            ("Demo_", "[project]-[label]-[pack]", "Demo_-BP"),
            ("Demo-", "[project][label]-[pack]", "Demo--BP"),
            ("Demo_v", "[project][version]-[pack]", "Demo_v-BP"),
            ("Demo_", "[project]-v[version]-[pack]", "Demo_-BP"),
        ] {
            let rendered = render_template(template, |part| match part {
                Placeholder::Project => Some(project.into()),
                Placeholder::Pack => Some("BP".into()),
                _ => None,
            });
            assert_eq!(rendered, expected, "{template}");
        }
    }

    #[test]
    fn empty_placeholders_take_their_separator_along() {
        let render = |template: &str, label: Option<&str>| {
            render_template(template, |placeholder| match placeholder {
                Placeholder::Project => Some("demo".into()),
                Placeholder::Pack => Some("BP".into()),
                Placeholder::Label => label.map(str::to_owned),
                _ => None,
            })
        };
        assert_eq!(
            render("[project]-[label]-[pack]", Some("dev")),
            "demo-dev-BP"
        );
        assert_eq!(render("[project]-[label]-[pack]", None), "demo-BP");
        assert_eq!(render("[label]_[pack]", None), "BP");
        assert_eq!(render("out/[label]_[pack]", None), "out/BP");
        assert_eq!(render("[pack]_[label]", None), "BP");
    }

    #[test]
    fn templates_name_what_is_wrong() {
        let error = |template, usage| check_template(template, usage).unwrap_err();
        use TemplateUse::{Archive, PackFolder};
        assert!(check_template("[profile]/[project]_[packType]", PackFolder).is_ok());
        assert!(check_template("", PackFolder).is_ok());
        assert!(check_template("[world]-[version]", Archive).is_ok());
        assert!(error("[packName]_dev", PackFolder).contains("is now [pack]"));
        assert!(error("[pack]_[version]", PackFolder).contains("only works in `fileName`"));
        assert!(error("[nope]", PackFolder).contains("unknown placeholder"));
        assert!(error("a/[pack]", Archive).contains("can't contain `/`"));
        assert!(error("../[pack]", PackFolder).contains("inside the target"));
        assert!(error("/[pack]", PackFolder).contains("inside the target"));
    }

    #[test]
    fn archive_names_read_name_label_pack_and_version() {
        let pack = ArchivePack {
            id: "behaviorPack",
            root: "packs/BP",
            kind: PackKind::Behavior,
        };
        let named = |project, label, pack, version| ArchiveName {
            project,
            world: None,
            pack,
            profile: "beta",
            label,
            version,
        };
        let addon = named("My Addon", Some("Dev"), None, Some([1, 27, 13]));
        assert_eq!(
            archive_name(None, &addon, "mcaddon"),
            "my-addon-dev-v1_27_13.mcaddon"
        );
        assert_eq!(
            archive_name(Some("[project] ([profile]) v[version]"), &addon, "mcaddon"),
            "My Addon (beta) v1_27_13.mcaddon"
        );
        let single = named("my-addon", Some("dev"), Some(pack), Some([1, 0, 3]));
        assert_eq!(
            archive_name(None, &single, "mcpack"),
            "my-addon-dev-bp-v1_0_3.mcpack"
        );
        assert_eq!(
            archive_name(Some("[project]_[packType]"), &single, "mcpack"),
            "my-addon_behavior.mcpack"
        );
        assert_eq!(
            archive_name(Some("[project]_[pack]_[version]"), &single, "mcpack"),
            "my-addon_BP_1_0_3.mcpack"
        );
        let plain = named("my-addon", None, None, Some([1, 0, 0]));
        assert_eq!(
            archive_name(None, &plain, "mcaddon"),
            "my-addon-v1_0_0.mcaddon"
        );
        let world = ArchiveName {
            world: Some("a/b"),
            ..named("my-addon", None, None, None)
        };
        assert_eq!(archive_name(None, &world, "mcworld"), "a-b.mcworld");
        assert_eq!(
            archive_name(Some("[world]"), &world, "mcworld"),
            "a_b.mcworld"
        );
    }
}
