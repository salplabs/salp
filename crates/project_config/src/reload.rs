//! What a running game needs to pick up changed pack files. Minecraft live
//! reload and the Dedicated Server decide it the same way: Bedrock's `/reload`
//! picks up scripts and functions; anything else needs the packs loaded again.

pub use salp_protocol::PackReload;

/// Whether `/reload` picks up a change to `inside`, a path inside a pack
/// folder. A pack's manifest, or the pack folder itself, never reloads.
pub(crate) fn reloads_with_command(inside: &str) -> bool {
    let inside = inside.replace('\\', "/");
    inside.starts_with("scripts/")
        || inside.starts_with("functions/")
        || inside.ends_with(".mcfunction")
        || inside.ends_with(".js")
}

/// The reload a set of changes needs, accumulated one changed path at a time.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ReloadNeed(Option<PackReload>);

impl ReloadNeed {
    /// Count a change to `inside`, a path inside a pack folder.
    pub fn change(&mut self, inside: &str) {
        self.0 = match (self.0, reloads_with_command(inside)) {
            (Some(PackReload::Packs), _) | (_, false) => Some(PackReload::Packs),
            (_, true) => Some(PackReload::Scripts),
        };
    }

    pub fn get(self) -> Option<PackReload> {
        self.0
    }
}

/// `path` inside its pack folder, for a path relative to a destination laid
/// out as `development_<kind>_packs/<pack folder>/…`.
/// Windows paths separate with `\`, and either separator counts.
pub fn inside_development_pack(relative: &str) -> &str {
    let relative = relative.trim_start_matches(['/', '\\']);
    relative.splitn(3, ['/', '\\']).nth(2).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn need(paths: &[&str]) -> Option<PackReload> {
        let mut need = ReloadNeed::default();
        for path in paths {
            need.change(path);
        }
        need.get()
    }

    #[test]
    fn windows_paths_find_the_file_inside_the_pack() {
        assert_eq!(
            inside_development_pack(r"development_behavior_packs\demo_BP\scripts/main.js"),
            "scripts/main.js"
        );
        assert_eq!(
            inside_development_pack("development_behavior_packs/demo_BP/functions/a.mcfunction"),
            "functions/a.mcfunction"
        );
    }

    #[test]
    fn scripts_and_functions_reload_and_everything_else_needs_the_packs() {
        assert_eq!(need(&[]), None);
        assert_eq!(
            need(&["scripts/main.js", "functions/tick.mcfunction"]),
            Some(PackReload::Scripts)
        );
        assert_eq!(
            need(&["scripts/main.js", "manifest.json"]),
            Some(PackReload::Packs)
        );
        assert_eq!(need(&["entities/pig.json"]), Some(PackReload::Packs));
        assert_eq!(need(&[""]), Some(PackReload::Packs));
    }

    #[test]
    fn development_layouts_strip_the_kind_and_pack_folders() {
        assert_eq!(
            inside_development_pack("development_behavior_packs/demo_BP/scripts/main.js"),
            "scripts/main.js"
        );
        assert_eq!(
            inside_development_pack("development_behavior_packs/demo_BP"),
            ""
        );
    }
}
