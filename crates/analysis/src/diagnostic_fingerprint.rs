//! Structural fingerprints for published workspace diagnostics.
//!
//! Used to skip republishing an unchanged closed-file diagnostic set. Hash the
//! borrowed wire form a publish is about to write, field by field —
//! JSON-serializing it is far more expensive than the comparison itself.
//! Every struct is destructured exhaustively, so a new published field fails
//! to compile here until it is hashed.

use std::hash::{Hash, Hasher};

use serde_json::Value;

use crate::lsp_findings::{WireData, WireDiagnostic, WireLocation, WireRelated};

/// Stable fingerprint of the wire diagnostics a publish would write.
pub(crate) fn fingerprint_wire_diagnostics(diagnostics: &[WireDiagnostic<'_>]) -> u64 {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    diagnostics.len().hash(&mut hasher);
    for diagnostic in diagnostics {
        hash_diagnostic(diagnostic, &mut hasher);
    }
    hasher.finish()
}

fn hash_diagnostic(diagnostic: &WireDiagnostic<'_>, hasher: &mut impl Hasher) {
    let WireDiagnostic {
        range,
        severity,
        code,
        source,
        message,
        related_information,
        data,
    } = diagnostic;
    range.hash(hasher);
    (*severity as u8).hash(hasher);
    code.hash(hasher);
    source.hash(hasher);
    message.hash(hasher);
    match related_information {
        Some(related) => {
            1u8.hash(hasher);
            related.len().hash(hasher);
            for item in related {
                let WireRelated {
                    location: WireLocation { uri, range },
                    message,
                } = item;
                uri.as_str().hash(hasher);
                range.hash(hasher);
                message.hash(hasher);
            }
        }
        None => 0u8.hash(hasher),
    }
    hash_data(data, hasher);
}

fn hash_data(data: &WireData<'_>, hasher: &mut impl Hasher) {
    let WireData {
        rule,
        help,
        pointer,
        path,
        definition,
        subcode,
        code,
        transformer,
        undeclared,
        fixes,
    } = data;
    rule.hash(hasher);
    (help, pointer, path, definition).hash(hasher);
    (subcode, code, transformer, undeclared).hash(hasher);
    fixes.len().hash(hasher);
    for fix in *fixes {
        let salp_bedrock_catalog::BedrockSchemaFix {
            title,
            pointer,
            value,
            rename,
            target: _,
        } = fix;
        title.hash(hasher);
        pointer.hash(hasher);
        rename.hash(hasher);
        match value {
            Some(value) => {
                1u8.hash(hasher);
                hash_json(value, hasher);
            }
            None => 0u8.hash(hasher),
        }
    }
}

fn hash_json(value: &Value, hasher: &mut impl Hasher) {
    match value {
        Value::Null => 0u8.hash(hasher),
        Value::Bool(flag) => {
            1u8.hash(hasher);
            flag.hash(hasher);
        }
        Value::Number(number) => {
            2u8.hash(hasher);
            number.to_string().hash(hasher);
        }
        Value::String(text) => {
            3u8.hash(hasher);
            text.hash(hasher);
        }
        Value::Array(items) => {
            4u8.hash(hasher);
            items.len().hash(hasher);
            for item in items {
                hash_json(item, hasher);
            }
        }
        Value::Object(map) => {
            5u8.hash(hasher);
            map.len().hash(hasher);
            for (key, item) in map {
                key.hash(hasher);
                hash_json(item, hasher);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::{Finding, FindingRelated, PublishDiagnostics, Severity};
    use serde_json::json;

    #[test]
    fn fingerprint_tracks_published_fields() {
        let source = "{\n  \"a\": 1\n}\n";
        let base = Finding {
            rule: "schema.unknown".into(),
            message: "Unknown property".into(),
            range: 4..7,
            related: vec![FindingRelated {
                uri: "file:///other.json".into(),
                source: std::sync::Arc::from("x\ny"),
                range: 2..3,
                message: "here".into(),
            }],
            ..Default::default()
        };
        let fingerprint =
            |findings: &[Finding]| PublishDiagnostics::new(source, findings).fingerprint();
        let same = fingerprint(std::slice::from_ref(&base));
        assert_eq!(same, fingerprint(std::slice::from_ref(&base)));
        let fix = |value| salp_bedrock_catalog::BedrockSchemaFix {
            title: "Remove".into(),
            pointer: "/a".into(),
            value,
            rename: None,
            target: None,
        };
        let changes: [&dyn Fn(&mut Finding); 9] = [
            &|finding| finding.range = 5..7,
            &|finding| finding.severity = Severity::Hint,
            &|finding| finding.message.push('!'),
            &|finding| finding.help = Some("Remove it.".into()),
            &|finding| finding.context.transformer = Some("bridge".into()),
            &|finding| finding.related[0].range = 0..1,
            &|finding| finding.related.clear(),
            &|finding| finding.context.schema_fixes.push(fix(None)),
            &|finding| finding.context.schema_fixes.push(fix(Some(json!(1)))),
        ];
        let mut seen = vec![same];
        for change in changes {
            let mut changed = base.clone();
            change(&mut changed);
            let fingerprint = fingerprint(&[changed]);
            assert!(!seen.contains(&fingerprint));
            seen.push(fingerprint);
        }
        // The same fields under different keys hash differently.
        let mut help = base.clone();
        help.help = Some("x".into());
        let mut pointer = base.clone();
        pointer.context.pointer = Some("x".into());
        assert_ne!(fingerprint(&[help]), fingerprint(&[pointer]));
    }
}
