//! Rust-backed parsing for Bedrock texture-set documents.
//!
//! Texture sets are JSONC documents whose values can either point at a
//! terrain texture or provide a uniform value directly.  Keeping this small
//! typed view in the Bedrock crate lets native and browser editors share the
//! same parser and validation diagnostics.

use std::collections::BTreeMap;

use serde::Serialize;
use serde_json::Value;

use crate::{BedrockCatalog, BedrockSchemaDiagnostic, BedrockSchemaError};

const TEXTURE_SET_FIELDS: &[&str] = &[
    "color",
    "color_unlit",
    "normal",
    "heightmap",
    "metalness",
    "emissive",
    "roughness",
    "metalness_emissive_roughness",
    "metalness_emissive_roughness_subsurface",
];

/// Parsed texture-set document returned to editor hosts.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextureSetDocument {
    pub format_version: Option<String>,
    pub layers: BTreeMap<String, TextureSetLayer>,
    pub diagnostics: Vec<TextureSetDiagnostic>,
}

/// One texture-set layer, retaining its JSON value and an editor-friendly
/// classification for strings.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextureSetLayer {
    pub value: Value,
    pub kind: TextureSetLayerKind,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TextureSetLayerKind {
    Reference,
    Uniform,
}

/// A schema diagnostic in a serialization-friendly shape for the IDE.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextureSetDiagnostic {
    pub code: &'static str,
    pub instance_path: String,
    pub message: String,
    pub help: &'static str,
}

impl From<BedrockSchemaDiagnostic> for TextureSetDiagnostic {
    fn from(diagnostic: BedrockSchemaDiagnostic) -> Self {
        Self {
            code: diagnostic.code,
            instance_path: diagnostic.instance_path,
            message: diagnostic.message,
            help: diagnostic.help,
        }
    }
}

impl BedrockCatalog {
    /// Parse and validate a Bedrock texture-set JSONC document.
    pub fn parse_texture_set(
        &self,
        source: &str,
    ) -> Result<TextureSetDocument, BedrockSchemaError> {
        let document = salp_json::JsonDocument::parse_strict(source, None)
            .map_err(|error| BedrockSchemaError::Json(std::sync::Arc::new(error)))?;
        let root = document
            .root()
            .and_then(salp_json::JsonNode::as_object)
            .ok_or_else(|| {
                BedrockSchemaError::Data("texture set must contain a JSON object".into())
            })?;
        let texture_set = root
            .get("minecraft:texture_set")
            .and_then(salp_json::JsonNode::as_object);

        let layers = texture_set
            .into_iter()
            .flat_map(|object| object.members())
            .filter(|member| TEXTURE_SET_FIELDS.contains(&member.key.as_str()))
            .map(|member| {
                let kind = match member.value.as_str() {
                    Some(value) if !value.trim_start().starts_with('#') => {
                        TextureSetLayerKind::Reference
                    }
                    _ => TextureSetLayerKind::Uniform,
                };
                (
                    member.key.as_str().to_owned(),
                    TextureSetLayer {
                        value: member.value.to_value(),
                        kind,
                    },
                )
            })
            .collect();

        let diagnostics = self
            .validate("textureSet", root.node())?
            .into_iter()
            .map(TextureSetDiagnostic::from)
            .collect();

        Ok(TextureSetDocument {
            format_version: root
                .get("format_version")
                .and_then(salp_json::JsonNode::as_str)
                .map(str::to_owned),
            layers,
            diagnostics,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{BedrockCatalog, TextureSetLayerKind};

    #[test]
    fn parses_references_uniforms_and_combined_maps() {
        let source = r##"
        {
          "format_version": "1.21.30",
          "minecraft:texture_set": {
            "color": "textures/blocks/stone",
            "normal": "#8080ff",
            "metalness_emissive_roughness_subsurface": [0, 16, 32, 64]
          }
        }
        "##;
        let document = BedrockCatalog::bundled()
            .unwrap()
            .parse_texture_set(source)
            .unwrap();

        assert!(
            document.diagnostics.is_empty(),
            "{:#?}",
            document.diagnostics
        );
        assert_eq!(
            document.layers["color"].kind,
            TextureSetLayerKind::Reference
        );
        assert_eq!(document.layers["normal"].kind, TextureSetLayerKind::Uniform);
        assert!(document
            .layers
            .contains_key("metalness_emissive_roughness_subsurface"));
    }

    #[test]
    fn returns_schema_diagnostics_without_losing_layers() {
        let source = r#"
        {
          "format_version": "1.21.30",
          "minecraft:texture_set": {
            "color": "textures/blocks/stone",
            "not_a_layer": "ignored"
          }
        }
        "#;
        let document = BedrockCatalog::bundled()
            .unwrap()
            .parse_texture_set(source)
            .unwrap();

        assert!(document.layers.contains_key("color"));
        assert!(!document.diagnostics.is_empty());
    }

    #[test]
    fn parses_bare_color_and_mers_references() {
        let source = r#"
        {
          "format_version": "1.21.30",
          "minecraft:texture_set": {
            "color": "ashen_log_side",
            "metalness_emissive_roughness_subsurface": "ashen_log_side_mers"
          }
        }
        "#;
        let document = BedrockCatalog::bundled()
            .unwrap()
            .parse_texture_set(source)
            .unwrap();

        assert!(
            document.diagnostics.is_empty(),
            "{:#?}",
            document.diagnostics
        );
        assert_eq!(
            document.layers["color"].kind,
            TextureSetLayerKind::Reference
        );
        assert_eq!(
            document.layers["metalness_emissive_roughness_subsurface"].kind,
            TextureSetLayerKind::Reference
        );
    }
}
