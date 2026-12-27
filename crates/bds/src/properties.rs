//! `server.properties` updates that keep comments and user-set keys intact.

/// Replace or append `managed` keys; other lines keep their order and text.
pub(crate) fn merge(source: &str, managed: &[(&str, String)]) -> String {
    let mut written = vec![false; managed.len()];
    let mut output: Vec<String> = Vec::new();
    for line in source.lines() {
        let key = line
            .split_once('=')
            .map(|(key, _)| key.trim())
            .filter(|key| !key.starts_with('#'));
        match key.and_then(|key| managed.iter().position(|(name, _)| *name == key)) {
            Some(index) if written[index] => {}
            Some(index) => {
                written[index] = true;
                output.push(format!("{}={}", managed[index].0, managed[index].1));
            }
            None => output.push(line.to_owned()),
        }
    }
    for (index, (key, value)) in managed.iter().enumerate() {
        if !written[index] {
            output.push(format!("{key}={value}"));
        }
    }
    let mut text = output.join("\n");
    text.push('\n');
    text
}

pub(crate) fn get<'a>(source: &'a str, key: &str) -> Option<&'a str> {
    source.lines().rev().find_map(|line| {
        let (name, value) = line.split_once('=')?;
        (name.trim() == key).then(|| value.trim())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merges_managed_keys_and_preserves_the_rest() {
        let source =
            "# comment\nserver-name=Mine\nlevel-name=Old\nlevel-name=Dup\nmax-players=10\n";
        let merged = merge(
            source,
            &[
                ("level-name", "New".into()),
                ("server-port", "19140".into()),
            ],
        );
        assert_eq!(
            merged,
            "# comment\nserver-name=Mine\nlevel-name=New\nmax-players=10\nserver-port=19140\n"
        );
        assert_eq!(get(&merged, "server-port"), Some("19140"));
        assert_eq!(get(&merged, "missing"), None);
    }
}
