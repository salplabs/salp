//! The latest Minecraft versions Salp's data covers, for projects that name none.

use serde::{Deserialize, Deserializer};

/// The latest stable Minecraft version the data covers. It counts where nobody
/// chose a version. `None` only while the data cannot be loaded, which is an
/// error wherever something reads it.
pub fn latest_stable() -> Option<&'static str> {
    salp_bedrock_data::minecraft_versions()
        .ok()
        .map(|versions| versions.stable.as_str())
}

/// A `targetVersion`. A blank one chooses nothing, just like a missing one.
pub(crate) fn target_version<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    let version = Option::<String>::deserialize(deserializer)?;
    Ok(version.filter(|version| !version.trim().is_empty()))
}
