mod complete;
mod language;
mod parse;
mod quick_fix;

const INDENT_WIDTH: usize = 2;

salp_extension::export_language!(language::Yaml);
