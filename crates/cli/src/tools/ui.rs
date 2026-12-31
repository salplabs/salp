//! Small terminal presentation helpers. Output stays plain when piped or when
//! users opt out through the standard `NO_COLOR` environment variable.

use std::io::IsTerminal;
use std::sync::LazyLock;

static COLOR: LazyLock<bool> =
    LazyLock::new(|| std::io::stdout().is_terminal() && std::env::var_os("NO_COLOR").is_none());

fn paint(code: &str, value: impl AsRef<str>) -> String {
    let value = value.as_ref();
    if *COLOR {
        format!("\x1b[{code}m{value}\x1b[0m")
    } else {
        value.to_owned()
    }
}

pub(crate) fn heading(value: impl AsRef<str>) -> String {
    paint("1;36", value)
}

pub(crate) fn label(value: impl AsRef<str>) -> String {
    paint("2", value)
}

pub(crate) fn success(value: impl AsRef<str>) -> String {
    format!("{} {}", paint("1;32", "✓"), value.as_ref())
}

pub(crate) fn warning(value: impl AsRef<str>) -> String {
    format!("{} {}", paint("1;33", "⚠"), value.as_ref())
}

pub(crate) fn error(value: impl AsRef<str>) -> String {
    format!("{} {}", paint("1;31", "✗"), value.as_ref())
}

pub(crate) fn path(value: impl AsRef<str>) -> String {
    paint("36", value)
}
