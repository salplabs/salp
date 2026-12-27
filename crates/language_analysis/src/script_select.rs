//! Shared selectors for script literal queries and production emission.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum ScriptSelect {
    Argument(u16),
    /// A string property of an object literal argument:
    /// `arguments.2.spawnEvent.value` reads `{ spawnEvent: '…' }`.
    ArgumentProperty(u16, Box<str>),
    Source,
}

impl ScriptSelect {
    pub fn parse(select: &str) -> Result<Self, String> {
        let mut parts = select.split('.');
        let index = |s: &str| {
            s.parse::<u16>().map_err(|_| {
                format!("script.query select argument index must be an integer, got {s}")
            })
        };
        match (parts.next(), parts.next(), parts.next(), parts.next()) {
            (Some("arguments"), Some(i), Some("value"), None) => Ok(Self::Argument(index(i)?)),
            (Some("source"), Some("value"), None, None) => Ok(Self::Source),
            (Some("arguments"), Some(i), Some(property), Some("value"))
                if parts.next().is_none() && !property.is_empty() =>
            {
                Ok(Self::ArgumentProperty(index(i)?, property.into()))
            }
            _ => Err(format!(
                "unsupported script.query select {select}; expected arguments.<index>.value, \
                 arguments.<index>.<property>.value or source.value"
            )),
        }
    }
}
