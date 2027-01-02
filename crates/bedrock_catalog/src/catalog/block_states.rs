//! Typed command state domains from authored block definitions and the Bedrock bundle.

use super::*;
use salp_project_config::latest_stable;

type StateDomains = BTreeMap<String, Vec<Value>>;

/// A row has one domain ID per release. A missing ID means the block is
/// unknown there. A present ID can refer to an empty (stateless) domain.
#[derive(Deserialize)]
struct VanillaStates {
    releases: Vec<String>,
    domains: Vec<StateDomains>,
    blocks: BTreeMap<String, Vec<Option<u16>>>,
}

impl VanillaStates {
    fn bundled() -> Option<&'static Self> {
        static STATES: OnceLock<VanillaStates> = OnceLock::new();
        if let Some(states) = STATES.get() {
            return Some(states);
        }
        let data = salp_bedrock_data::BedrockDataHandle::current().ok()?;
        let source = data
            .bytes("bedrock/language/vanillaBlockStates.json")
            .ok()?;
        let states = serde_json::from_slice(&source).ok()?;
        Some(STATES.get_or_init(|| states))
    }

    fn lookup(&self, block: &str, target: &str) -> Option<&StateDomains> {
        // A numeric build suffix belongs to the same engine release.
        let column = self.releases.iter().position(|release| {
            target == release
                || target
                    .strip_prefix(release)
                    .and_then(|suffix| suffix.strip_prefix('.'))
                    .is_some_and(|build| {
                        !build.is_empty() && build.bytes().all(|b| b.is_ascii_digit())
                    })
        })?;
        let id = self.blocks.get(block)?.get(column).copied().flatten()?;
        self.domains.get(usize::from(id))
    }
}

impl BedrockCatalog {
    /// Custom state domains come from immutable lightning facts, never a source
    /// reparse during completion. Vanilla states are projected from Mojang's
    /// per-block property membership and typed property domains.
    pub fn block_state_values(
        &self,
        block: &str,
        context: &crate::BedrockSchemaContext,
    ) -> BTreeMap<String, Vec<Value>> {
        self.block_state_domains(block, context).unwrap_or_default()
    }

    /// Preserve the difference between a known stateless block and unavailable
    /// domain data, so diagnostics can validate empty state catalogs too.
    pub fn block_state_domains(
        &self,
        block: &str,
        context: &crate::BedrockSchemaContext,
    ) -> Option<BTreeMap<String, Vec<Value>>> {
        // The command grammar accepts quoted string arguments. Resolve their
        // decoded identity before looking for either project or vanilla states.
        let block = salp_json::decode_string_literal(block).unwrap_or(Cow::Borrowed(block));
        let block = if block.contains(':') {
            block
        } else {
            Cow::Owned(format!("minecraft:{block}"))
        };
        if let Some(states) = context
            .references
            .as_ref()
            .and_then(|references| references.block_state_domains(&block))
        {
            return Some(states);
        }
        let name = block.strip_prefix("minecraft:")?;
        let target = match &context.settings.target_version {
            Some(target) => target.as_str(),
            None => latest_stable()?,
        };
        VanillaStates::bundled()?.lookup(name, target).cloned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{BedrockProjectSettings, BedrockSchemaContext, PackRoots};
    use serde_json::json;

    #[test]
    fn vanilla_domains_follow_per_block_membership_and_preserve_typed_values() {
        let catalog = BedrockCatalog::bundled().unwrap();
        let context = BedrockSchemaContext::default();
        let log = catalog.block_state_domains("oak_log", &context).unwrap();
        assert_eq!(log.keys().cloned().collect::<Vec<_>>(), vec!["pillar_axis"]);
        assert_eq!(log["pillar_axis"], vec![json!("y"), json!("x"), json!("z")]);
        let button = catalog
            .block_state_domains("minecraft:acacia_button", &context)
            .unwrap();
        assert_eq!(
            button["button_pressed_bit"],
            vec![json!(false), json!(true)]
        );
        assert_eq!(
            button["facing_direction"],
            (0..=5).map(Value::from).collect::<Vec<_>>()
        );
        assert!(!button.contains_key("pillar_axis"));
        assert!(!log.contains_key("button_pressed_bit"));
        assert_eq!(
            catalog.block_state_domains("air", &context),
            Some(BTreeMap::new())
        );
        assert_eq!(
            catalog.block_state_domains("minecraft:salp_nonexistent_test_block", &context),
            None
        );
        assert_eq!(catalog.block_state_domains("demo:unknown", &context), None);
    }

    #[test]
    fn versioned_rows_cover_current_targets_and_distinguish_new_blocks_and_states() {
        let states = VanillaStates::bundled().unwrap();
        let latest = salp_bedrock_data::minecraft_versions().unwrap();
        for release in [&latest.stable, &latest.preview] {
            assert!(states.lookup("oak_log", release).is_some());
        }
        for row in states.blocks.values() {
            assert_eq!(row.len(), states.releases.len());
            assert!(row
                .iter()
                .flatten()
                .all(|id| usize::from(*id) < states.domains.len()));
        }
        assert!(states.lookup("icicle", "1.26.50").is_none());
        assert!(states
            .lookup("icicle", "1.26.60")
            .unwrap()
            .contains_key("hanging"));
        assert!(states.lookup("chorus_plant", "1.26.50").unwrap().is_empty());
        assert!(states
            .lookup("chorus_plant", "1.26.60")
            .unwrap()
            .contains_key("minecraft:connection_up"));
    }

    #[test]
    fn vanilla_domains_disclose_unknown_engine_coverage_instead_of_using_global_states() {
        let catalog = BedrockCatalog::bundled().unwrap();
        for (target, known) in [
            ("1.26.50", true),
            ("1.26.50.4", true),
            ("1.21.0", false),
            ("1.26.60", true),
            ("1.26.50.", false),
            ("1.26.50.4.0", false),
            ("1.26.500", false),
            ("latest", false),
        ] {
            let context = BedrockSchemaContext::new(
                BedrockProjectSettings {
                    target_version: Some(target.into()),
                    ..Default::default()
                },
                Default::default(),
                PackRoots::default(),
                None,
                Default::default(),
            );
            assert_eq!(
                catalog.block_state_domains("oak_log", &context).is_some(),
                known,
                "{target}"
            );
        }
    }
}
