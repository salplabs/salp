pub(crate) fn corpus() -> Vec<String> {
    let root = salp_bedrock_data::checkout::source_directory().unwrap();
    let mut files = Vec::new();
    let mut stack = vec![root];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if path
                .extension()
                .is_some_and(|ext| ext == "json" || ext == "jsonc")
            {
                files.extend(std::fs::read_to_string(&path));
            }
        }
    }
    files.sort();
    files
}
