use super::{BedrockSchemaConstraints, Schema};

pub(super) trait SchemaConstraintsExt {
    fn collect(&mut self, schema: Schema<'_>);
    fn merge(&mut self, incoming: Self);
}

impl SchemaConstraintsExt for BedrockSchemaConstraints {
    /// Record every keyword of `schema` that is still unset.
    fn collect(&mut self, schema: Schema<'_>) {
        fn number(schema: Schema<'_>, key: &str, slot: &mut Option<serde_json::Number>) {
            if slot.is_none() {
                *slot = schema.get(key).and_then(Schema::as_number);
            }
        }
        fn count(schema: Schema<'_>, key: &str, slot: &mut Option<u64>) {
            if slot.is_none() {
                *slot = schema.get(key).and_then(count_limit);
            }
        }
        fn text(schema: Schema<'_>, key: &str, slot: &mut Option<String>) {
            if slot.is_none() {
                *slot = schema.get(key).and_then(Schema::as_str).map(str::to_owned);
            }
        }
        number(schema, "minimum", &mut self.minimum);
        number(schema, "maximum", &mut self.maximum);
        // Draft-04 spells exclusive bounds as booleans next to `minimum`.
        match schema.get("exclusiveMinimum").and_then(Schema::as_bool) {
            Some(true) if self.exclusive_minimum.is_none() => {
                self.exclusive_minimum = self.minimum.take();
            }
            _ => number(schema, "exclusiveMinimum", &mut self.exclusive_minimum),
        }
        match schema.get("exclusiveMaximum").and_then(Schema::as_bool) {
            Some(true) if self.exclusive_maximum.is_none() => {
                self.exclusive_maximum = self.maximum.take();
            }
            _ => number(schema, "exclusiveMaximum", &mut self.exclusive_maximum),
        }
        if self.multiple_of.is_none() {
            self.multiple_of = schema.get("multipleOf").and_then(divisor);
        }
        count(schema, "minLength", &mut self.min_length);
        count(schema, "maxLength", &mut self.max_length);
        text(schema, "pattern", &mut self.pattern);
        text(schema, "format", &mut self.format);
        count(schema, "minItems", &mut self.min_items);
        count(schema, "maxItems", &mut self.max_items);
        self.unique_items |= schema.get("uniqueItems").and_then(Schema::as_bool) == Some(true);
        count(schema, "minProperties", &mut self.min_properties);
        count(schema, "maxProperties", &mut self.max_properties);
    }

    fn merge(&mut self, incoming: Self) {
        macro_rules! fill {
            ($($field:ident),*) => {$(
                if self.$field.is_none() {
                    self.$field = incoming.$field;
                }
            )*};
        }
        fill!(
            minimum,
            maximum,
            exclusive_minimum,
            exclusive_maximum,
            multiple_of,
            min_length,
            max_length,
            pattern,
            format,
            min_items,
            max_items,
            min_properties,
            max_properties
        );
        self.unique_items |= incoming.unique_items;
    }
}

// A count larger than u64::MAX exceeds every possible instance size.
// Keep the original minimum for diagnostics even when the comparison saturates.
pub(super) fn count_limit(value: Schema<'_>) -> Option<u64> {
    value.as_u64().or_else(|| {
        value
            .as_f64()
            .filter(|n| *n >= 0.0 && n.fract() == 0.0)
            .map(|n| n as u64)
    })
}

pub(super) fn divisor(value: Schema<'_>) -> Option<serde_json::Number> {
    value
        .as_number()
        .filter(|n| n.as_f64().is_some_and(|n| n > 0.0))
}
