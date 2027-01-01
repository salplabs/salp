use salp_analysis::WorkspaceFileEntry;
use std::sync::Arc;

pub(super) struct Files {
    pub index_binaries: bool,
    pub skip_git: bool,
}

impl Files {
    pub(super) fn collect(
        &self,
        root: &std::path::Path,
        dir: &std::path::Path,
        out: &mut Vec<WorkspaceFileEntry>,
    ) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if self.skip_git && path.file_name().is_some_and(|name| name == ".git") {
                continue;
            }
            if path.is_dir() {
                self.collect(root, &path, out);
            } else {
                let bytes = std::fs::read(&path).unwrap();
                let rel = path
                    .strip_prefix(root)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/");
                // Hosts load the bytes of binaries the index reads, as here.
                let (source, bytes) = if self.index_binaries
                    && salp_analysis::WorkspaceInput::builtin(rel.as_str().into())
                        == salp_analysis::WorkspaceInput::Bytes
                {
                    (Default::default(), Some(Arc::from(bytes)))
                } else {
                    (String::from_utf8(bytes).unwrap_or_default().into(), None)
                };
                out.push(WorkspaceFileEntry {
                    bytes,
                    path: rel,
                    source,
                });
            }
        }
    }
}
