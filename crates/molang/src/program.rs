//! Portable preview instructions compiled by the shared Molang parser.
//!
//! The browser links these instructions to JavaScript closures once, outside
//! animation/particle loops. No source evaluation or per-frame worker RPC is used.
use crate::ast::{Kind, ListRange};
use crate::parser::PREVIEW_MAX_DEPTH;
use crate::{BinaryOp, MolangDocument, NodeId, UnaryOp};

/// Compile authoring source without editor metadata. Invalid programs stay errors;
/// preview callers decide whether to expose a diagnostic or the safe zero result.
pub fn compile_preview(source: &str) -> Result<String, String> {
    compile::<false>(source)
}

/// The browser linker already converts numeric operands with Number(). Send
/// authored decimals directly and avoid two redundant decimal conversions.
pub fn compile_for_js(source: &str) -> Result<String, String> {
    compile::<true>(source)
}

fn compile<const JS: bool>(source: &str) -> Result<String, String> {
    if source.len() > 256 * 1024 {
        return Err("preview source exceeds 256 KiB".into());
    }
    let ast = crate::parser::parse_preview_expression::<JS>(source);
    if let Some(error) = ast.issues().first() {
        if JS {
            return Err(String::new());
        }
        return Err(format!(
            "{} at byte {}",
            crate::parser::diagnostic_message(source, error),
            error.span.start
        ));
    }
    let mut writer = Writer::<JS> {
        ast: &ast,
        out: Vec::with_capacity(source.len() * 2 + 48),
    };
    writer.text("{\"version\":1,\"node\":");
    writer.instruction(ast.root, 0)?;
    writer.text("}");
    Ok(String::from_utf8(writer.out).expect("instructions are UTF-8"))
}

/// Writes instructions as JSON arrays that start with their code.
struct Writer<'a, const JS: bool> {
    ast: &'a MolangDocument,
    out: Vec<u8>,
}

impl<const JS: bool> Writer<'_, JS> {
    fn text(&mut self, json: &str) {
        self.out.extend_from_slice(json.as_bytes());
    }
    fn string(&mut self, value: &str) {
        serde_json::to_writer(&mut self.out, value).expect("a string is valid JSON");
    }
    fn number(&mut self, value: f64) {
        if value.is_finite() {
            serde_json::to_writer(&mut self.out, &value).expect("a finite number is valid JSON");
        } else if value.is_nan() {
            self.text("\"NaN\"");
        } else {
            self.text(if value > 0.0 {
                "\"Infinity\""
            } else {
                "\"-Infinity\""
            });
        }
    }
    /// `code` followed by the instructions of `operands`; the array stays open.
    fn operands(&mut self, code: &str, operands: &[NodeId], depth: usize) -> Result<(), String> {
        self.text(code);
        for &operand in operands {
            self.text(",");
            self.instruction(operand, depth)?;
        }
        Ok(())
    }
    fn list(&mut self, range: ListRange, depth: usize) -> Result<(), String> {
        let ast = self.ast;
        self.text(",[");
        for (index, &id) in ast.edges[range.range()].iter().enumerate() {
            if index > 0 {
                self.text(",");
            }
            self.instruction(id, depth)?;
        }
        self.text("]");
        Ok(())
    }
    fn instruction(&mut self, id: NodeId, depth: usize) -> Result<(), String> {
        if depth > PREVIEW_MAX_DEPTH {
            return Err(format!(
                "preview instruction nesting exceeds {PREVIEW_MAX_DEPTH} levels"
            ));
        }
        let ast = self.ast;
        let next = depth + 1;
        match ast.nodes[id].kind {
            Kind::Number(value) => {
                self.text("[0,");
                if JS {
                    if value.is_nan() {
                        let literal =
                            ast.source()[ast.nodes[id].span.range()].trim_end_matches(['f', 'F']);
                        if let Some(tail) = literal.strip_prefix('.') {
                            self.string(&format!(".{}", tail.trim_start()));
                        } else {
                            self.string(literal);
                        }
                    } else {
                        // Boolean and null keywords are already numeric.
                        self.text(if value == 1.0 { "1" } else { "0" });
                    }
                } else {
                    self.number(value);
                }
            }
            Kind::String(value) => {
                self.text("[2,");
                self.string(ast.text_value(value));
            }
            Kind::Path(path) => {
                self.text("[3,[");
                for (index, segment) in ast.path_view(path).iter().enumerate() {
                    if index > 0 {
                        self.text(",");
                    }
                    self.string(segment);
                }
                self.text("]");
            }
            Kind::Array(values) => {
                self.text("[4");
                self.list(values, next)?;
            }
            Kind::Unary { op, value } => {
                let code = match op {
                    UnaryOp::Negate => "[5,0",
                    UnaryOp::Not => "[5,1",
                };
                self.operands(code, &[value], next)?;
            }
            Kind::Binary { op, left, right } => self.operands(binary(op), &[left, right], next)?,
            Kind::Ternary { condition, yes, no } => {
                self.operands("[7", &[condition, yes, no], next)?;
            }
            Kind::Assign { target, value } => self.operands("[8", &[target, value], next)?,
            Kind::Call { callee, args } => {
                self.operands("[9", &[callee], next)?;
                self.list(args, next)?;
            }
            Kind::MathCall { func, args } => {
                self.text("[9,[3,[\"math\",\"");
                self.text(func.name());
                self.text("\"]]");
                self.list(args, next)?;
            }
            Kind::Index { base, index } => self.operands("[10", &[base, index], next)?,
            // The JavaScript linker resolves paths inside `expression` against the
            // subject object at execution time, never against the host environment.
            Kind::Redirect {
                subject,
                expression,
            } => self.operands("[20", &[subject, expression], next)?,
            Kind::Member { base, member } => {
                self.operands("[11", &[base], next)?;
                self.text(",");
                self.string(ast.text_value(member));
            }
            Kind::Block(values) => {
                self.text("[12");
                self.list(values, next)?;
            }
            // Keep the child for eager host-path binding even when its return value
            // is suppressed by preview semicolon semantics. The child is not executed.
            Kind::Return(value) => {
                self.operands("[13", &[value], next)?;
                let rest = &ast.source()[ast.nodes[value].span.end as usize..];
                // The colon ends a return in the first arm of a conditional.
                self.text(if rest.trim_start().starts_with([';', ':']) {
                    ",true"
                } else {
                    ",false"
                });
            }
            Kind::Break => self.text("[14"),
            Kind::Continue => self.text("[15"),
            Kind::Loop { count, body } => self.operands("[16", &[count, body], next)?,
            Kind::ForEach {
                target,
                array,
                body,
            } => self.operands("[17", &[target, array, body], next)?,
            Kind::Void => self.text("[18"),
            Kind::Group(value) => return self.instruction(value, next),
            // Bedrock rejects `++`/`--`; previews keep them as invalid source.
            Kind::Postfix { .. } => {
                return Err("postfix operators are not supported in previews".into());
            }
        }
        self.text("]");
        Ok(())
    }
}

/// The start of a binary instruction.
fn binary(operator: BinaryOp) -> &'static str {
    match operator {
        BinaryOp::Add => "[6,0",
        BinaryOp::Subtract => "[6,1",
        BinaryOp::Multiply => "[6,2",
        BinaryOp::Divide => "[6,3",
        BinaryOp::Equal => "[6,4",
        BinaryOp::NotEqual => "[6,5",
        BinaryOp::Less => "[6,6",
        BinaryOp::LessEqual => "[6,7",
        BinaryOp::Greater => "[6,8",
        BinaryOp::GreaterEqual => "[6,9",
        BinaryOp::And => "[6,10",
        BinaryOp::Or => "[6,11",
        BinaryOp::Coalesce => "[6,12",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    #[test]
    fn preview_members_preserve_call_then_property_and_original_math_names() {
        let program: Value = serde_json::from_str(
            &compile_preview("c.position().x + math.lerprotate(0, 90, 1)").unwrap(),
        )
        .unwrap();
        assert_eq!(program["node"][2][0], 11);
        assert_eq!(program["node"][2][1][0], 9);
        assert_eq!(program["node"][3][1][1][1], "lerprotate");
    }
    #[test]
    fn preview_bounds_pathological_input_and_retains_unterminated_return_binding() {
        assert!(compile_preview(&"!".repeat(1000)).is_err());
        assert!(compile_preview(&"1+".repeat(10000)).is_err());
        assert!(compile_preview(&"1+".repeat(1000)).is_err());
        assert!(compile_preview(&("1+".repeat(8190) + "1")).is_err());
        assert!(compile_preview(&("v.x".to_owned() + &"()".repeat(5000))).is_err());
        assert!(compile_preview(&("v.x".to_owned() + &"[0]".repeat(4000))).is_err());
        assert!(compile_preview("2+3").is_ok());
        assert!(compile_preview(&"1".repeat(262145)).is_err());
        let program: Value =
            serde_json::from_str(&compile_preview("return v.nested.value").unwrap()).unwrap();
        assert_eq!(program["node"][0], 13);
        assert_eq!(program["node"][1][0], 3);
        assert_eq!(program["node"][2], false);
    }
    #[test]
    fn preview_parser_preserves_empty_statements_and_numeric_normalization() {
        assert!(compile_preview(";; v.x = 2;; return v.x;").is_ok());
        let number: Value = serde_json::from_str(&compile_preview("1.2.3").unwrap()).unwrap();
        assert_eq!(number["node"], json!([0, "NaN"]));
        let leading: Value = serde_json::from_str(&compile_preview(".1.2").unwrap()).unwrap();
        assert_eq!(leading["node"], json!([0, "NaN"]));
        assert!(compile_preview("1-- 2").is_ok());
        assert!(compile_preview("v.x=@").is_err());
        assert!(compile_preview("v.x++").is_err());
    }
    #[test]
    fn preview_redirect_keeps_subject_and_right_associative_scope() {
        let program: Value =
            serde_json::from_str(&compile_preview("c.other->q.test * c.other->q.test").unwrap())
                .unwrap();
        assert_eq!(program["node"][0], 6);
        assert_eq!(
            program["node"][2],
            json!([20, [3, ["c", "other"]], [3, ["q", "test"]]])
        );
        assert_eq!(program["node"][3][0], 20);
    }
}
