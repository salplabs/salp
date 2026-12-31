//! Checks on a geometry file's UVs the schema cannot express:
//!
//! - a `uv_rotation` that is not a quarter turn, or one in a file older than
//!   format 1.21.0, which does not read it (`std/geometry/uv-rotation`; the
//!   second offers raising `format_version`, see `UV_ROTATION_FORMAT_SUBCODE`);
//! - a face with a zero `uv_size`, which shows no texture
//!   (`std/geometry/empty-face`);
//! - a face or box unwrap reading texels outside `texture_width` ×
//!   `texture_height` (`std/geometry/uv-outside-texture`);
//! - a face naming a material instance that no block drawing the geometry
//!   declares (`std/geometry/unknown-material-instance`).

use crate::{Finding, Severity};
use salp_bedrock::BedrockProjectIndex;
use serde_json::Value;
use std::collections::BTreeSet;

use super::diagnostics::SourcePointers;

/// The subcode of a `uv_rotation` in a file too old to read it, telling its
/// quick fix apart from other `uv-rotation` findings.
pub(crate) const UV_ROTATION_FORMAT_SUBCODE: &str = "uv-rotation-format";

/// The geometry format that reads `uv_rotation`.
const UV_ROTATION_FORMAT: [u32; 3] = [1, 21, 0];
const FACES: [&str; 6] = ["north", "south", "east", "west", "up", "down"];

/// Whether files of `definition` have geometry checks.
pub(crate) fn checks(definition: &str) -> bool {
    definition == "geometry"
}

/// Each geometry of the file with its JSON pointer.
fn geometries(root: &Value) -> Vec<(String, &Value)> {
    match root.get("minecraft:geometry") {
        Some(Value::Array(entries)) => entries
            .iter()
            .enumerate()
            .map(|(index, geometry)| (format!("/minecraft:geometry/{index}"), geometry))
            .collect(),
        _ => Vec::new(),
    }
}

/// Each cube of a geometry with its JSON pointer.
fn cubes<'a>(base: &str, geometry: &'a Value) -> Vec<(String, &'a Value)> {
    let mut found = Vec::new();
    for (bone_index, bone) in geometry
        .get("bones")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .enumerate()
    {
        for (cube_index, cube) in bone
            .get("cubes")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .enumerate()
        {
            found.push((
                format!("{base}/bones/{bone_index}/cubes/{cube_index}"),
                cube,
            ));
        }
    }
    found
}

fn numbers<const N: usize>(value: Option<&Value>) -> Option<[f64; N]> {
    let items = value?.as_array()?;
    let mut out = [0.0; N];
    for (index, slot) in out.iter_mut().enumerate() {
        *slot = items.get(index)?.as_f64()?;
    }
    Some(out)
}

fn version(text: &str) -> [u32; 3] {
    let mut parts = text.split('.').map(|part| part.parse::<u32>().unwrap_or(0));
    [
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
    ]
}

/// A face's size on a cube of `size`, as a per-face mapping without `uv_size` takes it.
fn face_size(face: &str, size: [f64; 3]) -> [f64; 2] {
    match face {
        "east" | "west" => [size[2].abs(), size[1].abs()],
        "up" | "down" => [size[0].abs(), size[2].abs()],
        _ => [size[0].abs(), size[1].abs()],
    }
}

/// Findings read from the geometry file alone.
pub(crate) fn geometry_findings(root: &Value, pointers: &SourcePointers<'_>) -> Vec<Finding> {
    let mut findings = Vec::new();
    // `name` is the rule; a `rule:variant` name gives the finding a subcode.
    let mut report = |pointer: String, name: &str, message: String| {
        let (rule, subcode) = match name.split_once(':') {
            Some((rule, subcode)) => (rule, Some(subcode)),
            None => (name, None),
        };
        findings.push(Finding {
            range: pointers.range(&pointer),
            severity: Severity::Warning,
            code: Some(format!("salp.geometry.{}", subcode.unwrap_or(rule)).into()),
            source: Some("salp".into()),
            rule: format!("std/geometry/{rule}").into(),
            message,
            context: crate::FindingContext {
                subcode: subcode.map(|subcode| subcode.to_owned().into()),
                ..Default::default()
            },
            ..Default::default()
        })
    };
    let format = root.get("format_version").and_then(Value::as_str);
    for (base, geometry) in geometries(root) {
        let description = geometry.get("description");
        let texture = (
            description
                .and_then(|description| description.get("texture_width"))
                .and_then(Value::as_f64),
            description
                .and_then(|description| description.get("texture_height"))
                .and_then(Value::as_f64),
        );
        for (pointer, cube) in cubes(&base, geometry) {
            let size = numbers::<3>(cube.get("size")).unwrap_or([0.0; 3]);
            match cube.get("uv") {
                Some(Value::Object(faces)) => {
                    for face in FACES {
                        // A face that is not an object (left out, or null) is not drawn.
                        let Some(entry) = faces.get(face).filter(|entry| entry.is_object()) else {
                            continue;
                        };
                        let at = format!("{pointer}/uv/{face}");
                        if let Some(rotation) = entry.get("uv_rotation").and_then(Value::as_f64) {
                            let turns = rotation / 90.0;
                            if (turns - turns.round()).abs() > 1e-9 {
                                report(
                                    format!("{at}/uv_rotation"),
                                    "uv-rotation",
                                    "uv_rotation turns a face in steps of 90 degrees.".into(),
                                );
                            } else if rotation.rem_euclid(360.0) != 0.0
                                && format.is_some_and(|format| version(format) < UV_ROTATION_FORMAT)
                            {
                                report(
                                    format!("{at}/uv_rotation"),
                                    // Its subcode offers raising the file's format.
                                    "uv-rotation:uv-rotation-format",
                                    format!(
                                        "uv_rotation is read from format_version 1.21.0; this file is {}.",
                                        format.unwrap_or_default()
                                    ),
                                );
                            }
                        }
                        let uv = numbers::<2>(entry.get("uv")).unwrap_or([0.0; 2]);
                        let span = numbers::<2>(entry.get("uv_size"));
                        if span.is_some_and(|span| span[0] == 0.0 || span[1] == 0.0) {
                            report(
                                format!("{at}/uv_size"),
                                "empty-face",
                                "A face with a zero uv_size shows no texture.".into(),
                            );
                            continue;
                        }
                        let span = span.unwrap_or_else(|| face_size(face, size));
                        let (Some(width), Some(height)) = texture else {
                            continue;
                        };
                        let (left, right) =
                            (uv[0].min(uv[0] + span[0]), uv[0].max(uv[0] + span[0]));
                        let (top, bottom) =
                            (uv[1].min(uv[1] + span[1]), uv[1].max(uv[1] + span[1]));
                        if left < 0.0 || top < 0.0 || right > width || bottom > height {
                            report(
                                if entry.get("uv").is_some() {
                                    format!("{at}/uv")
                                } else {
                                    at
                                },
                                "uv-outside-texture",
                                format!(
                                    "The {face} face reads texels outside the {width}×{height} texture."
                                ),
                            );
                        }
                    }
                }
                Some(value) => {
                    let (Some(start), (Some(width), Some(height))) =
                        (numbers::<2>(Some(value)), texture)
                    else {
                        continue;
                    };
                    let [w, h, d] = size.map(|axis| axis.abs().floor());
                    let span = [2.0 * (w + d), d + h];
                    if start[0] < 0.0
                        || start[1] < 0.0
                        || start[0] + span[0] > width
                        || start[1] + span[1] > height
                    {
                        report(
                            format!("{pointer}/uv"),
                            "uv-outside-texture",
                            format!(
                                "This cube's box UV unwrap ({}×{}) runs outside the {width}×{height} texture.",
                                span[0], span[1]
                            ),
                        );
                    }
                }
                None => {}
            }
        }
    }
    findings
}

/// Faces naming a material instance no block that draws the geometry declares.
pub(crate) fn owner_findings(
    root: &Value,
    pointers: &SourcePointers<'_>,
    index: &BedrockProjectIndex,
) -> Vec<Finding> {
    let mut findings = Vec::new();
    // A build may add blocks and their material instances.
    if index.may_change("block") {
        return findings;
    }
    for (base, geometry) in geometries(root) {
        let Some(identifier) = geometry
            .get("description")
            .and_then(|description| description.get("identifier"))
            .and_then(Value::as_str)
        else {
            continue;
        };
        let blocks = index.lightning_find(
            "block",
            "geometryIdentifier",
            &[identifier.to_owned()],
            true,
        );
        if blocks.is_empty() {
            continue;
        }
        let declared: BTreeSet<String> = blocks
            .iter()
            .flat_map(|block| {
                index
                    .lightning_cache_data_for("block", Some(block), Some("materialInstance"))
                    .remove("materialInstance")
                    .unwrap_or_default()
            })
            .collect();
        for (pointer, cube) in cubes(&base, geometry) {
            let Some(faces) = cube.get("uv").and_then(Value::as_object) else {
                continue;
            };
            for face in FACES {
                let Some(name) = faces
                    .get(face)
                    .and_then(|entry| entry.get("material_instance"))
                    .and_then(Value::as_str)
                else {
                    continue;
                };
                if declared.contains(name) {
                    continue;
                }
                findings.push(Finding {
                    range: pointers.range(&format!("{pointer}/uv/{face}/material_instance")),
                    severity: Severity::Warning,
                    code: Some("salp.geometry.unknown-material-instance".into()),
                    source: Some("salp".into()),
                    rule: "std/geometry/unknown-material-instance".into(),
                    message: format!(
                        "No block drawing {identifier} declares the material instance \"{name}\" in minecraft:material_instances."
                    ),
                    ..Default::default()
                });
            }
        }
    }
    findings
}
