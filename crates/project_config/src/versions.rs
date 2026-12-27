//! The latest Minecraft versions Salp's data covers.

use std::sync::LazyLock;

use serde::{Deserialize, Deserializer};

/// `minecraftVersions.json`, the only place that names them.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MinecraftVersions {
    /// What counts where nobody chose a version.
    pub stable: String,
    /// The newest version the data knows anything about.
    pub preview: String,
}

/// Compiled in, unlike the rest of the Bedrock data: rules need a version
/// even where no data is loaded.
static LATEST: LazyLock<MinecraftVersions> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../bedrock/bedrock_data/minecraftVersions.json"
    ))
    .expect("minecraftVersions.json names a stable and a preview version")
});

/// A `targetVersion`. A blank one chooses nothing, just like a missing one.
pub(crate) fn target_version<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    let version = Option::<String>::deserialize(deserializer)?;
    Ok(version.filter(|version| !version.trim().is_empty()))
}

impl MinecraftVersions {
    pub fn latest() -> &'static Self {
        &LATEST
    }
}
