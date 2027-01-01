//! Build this integration test with --target wasm32-unknown-unknown
//! --no-default-features --features build --no-run. Run wasm-bindgen --target
//! web on its .wasm, initialize it, then call checkDirectories with an empty
//! temporary OPFS directory. Each probe uses a separate path.
#![cfg(target_arch = "wasm32")]

use camino::Utf8Path;
use salp_fs::{FsError, ProjectFs};
use salp_wasm::FsaFs;
use wasm_bindgen::prelude::*;
use web_sys::FileSystemDirectoryHandle;

#[wasm_bindgen(js_name = checkDirectories)]
pub async fn check_directories(root: FileSystemDirectoryHandle) -> Result<(), JsValue> {
    let fs = FsaFs::new(root.clone());
    let other = FsaFs::new(root.clone());
    for probe in ["exists", "is_dir", "metadata", "create"] {
        let path = Utf8Path::new(probe).join("tmp");
        other.create_dir_all(&path).await.unwrap();
        assert!(fs.is_dir(&path).await.unwrap());
        other.remove_dir_all(&path).await.unwrap();
        let ok = match probe {
            "exists" => !fs.exists(&path).await.unwrap(),
            "is_dir" => !fs.is_dir(&path).await.unwrap(),
            "metadata" => matches!(fs.metadata(&path).await, Err(FsError::NotFound { .. })),
            _ => {
                other.remove_dir_all(Utf8Path::new(probe)).await.unwrap();
                fs.create_dir_all(&path).await.unwrap();
                assert!(FsaFs::new(root.clone()).is_dir(&path).await.unwrap());
                fs.write(&path.join("file"), b"new").await.unwrap();
                other.read(&path.join("file")).await.unwrap() == b"new"
            }
        };
        if !ok {
            return Err(format!("stale directory in {probe}").into());
        }
    }
    // read_dir(".") returns paths with the current-directory prefix.
    let dotted = Utf8Path::new("./BP/tmp");
    fs.create_dir_all(dotted)
        .await
        .map_err(|error| JsValue::from_str(&format!("create ./BP/tmp: {error}")))?;
    assert!(fs.is_dir(dotted).await.unwrap());
    assert!(other.is_dir(Utf8Path::new("BP/tmp")).await.unwrap());
    fs.remove_dir_all(dotted).await.unwrap();
    fs.write(&dotted.join("file"), b"again")
        .await
        .map_err(|error| JsValue::from_str(&format!("write after removing ./BP/tmp: {error}")))?;
    assert_eq!(
        FsaFs::new(root)
            .read(Utf8Path::new("BP/tmp/file"))
            .await
            .unwrap(),
        b"again"
    );
    // A dotted lookup must not leave the plain path pointing to a
    // directory that a second owner has since removed.
    let dotted = Utf8Path::new("./RP/tmp");
    fs.create_dir_all(dotted).await.unwrap();
    other.remove_dir_all(Utf8Path::new("RP/tmp")).await.unwrap();
    fs.write(Utf8Path::new("RP/tmp/file"), b"mixed")
        .await
        .map_err(|error| {
            JsValue::from_str(&format!("mixed paths after external removal: {error}"))
        })?;
    for (parent, file) in [("one", "one/file"), ("two", "two/nested/file")] {
        let path = Utf8Path::new(parent);
        fs.create_dir_all(path).await.unwrap();
        other.remove_dir_all(path).await.unwrap();
        let file = Utf8Path::new(file);
        fs.write(file, b"restored").await.map_err(|error| {
            JsValue::from_str(&format!("implicit parent creation for {file}: {error}"))
        })?;
        assert_eq!(other.read(file).await.unwrap(), b"restored");
    }
    let folder = Utf8Path::new("full");
    let file = folder.join("file");
    fs.write(&file, b"kept").await.unwrap();
    assert!(fs.remove_empty_dir(folder).await.is_err());
    assert_eq!(other.read(&file).await.unwrap(), b"kept");
    fs.remove_file(&file).await.unwrap();
    fs.remove_empty_dir(folder).await.unwrap();
    assert!(!other.exists(folder).await.unwrap());
    Ok(())
}
