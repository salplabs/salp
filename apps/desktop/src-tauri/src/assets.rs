//! Serve Bedrock worker data from the application resources instead of embedding it.
use std::{borrow::Cow, path::PathBuf, sync::OnceLock};
use tauri::{
    utils::assets::{AssetKey, AssetsIter, CspHash},
    Assets, Manager, Runtime,
};

struct EmptyAssets;
impl<R: Runtime> Assets<R> for EmptyAssets {
    fn get(&self, _: &AssetKey) -> Option<Cow<'_, [u8]>> {
        None
    }
    fn iter(&self) -> Box<AssetsIter<'_>> {
        Box::new(std::iter::empty())
    }
    fn csp_hashes(&self, _: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        Box::new(std::iter::empty())
    }
}

struct DesktopAssets<R: Runtime> {
    frontend: Box<dyn Assets<R>>,
    bundle_path: OnceLock<PathBuf>,
}

impl<R: Runtime> Assets<R> for DesktopAssets<R> {
    fn setup(&self, app: &tauri::App<R>) {
        self.frontend.setup(app);
        if let Ok(directory) = app.path().resource_dir() {
            let _ = self
                .bundle_path
                .set(directory.join(salp_bedrock_data::BEDROCK_BUNDLE_NAME));
        }
    }

    fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        let probe = crate::startup_timing::probe_enabled();
        let started = probe.then(std::time::Instant::now);
        // Vite adds a content hash to the URL; the release resource has a stable name.
        let result = if is_bedrock_asset(key.as_ref()) {
            self.bundle_path
                .get()
                .and_then(|path| std::fs::read(path).ok())
                .map(Cow::Owned)
        } else {
            self.frontend.get(key)
        };
        if let Some(started) = started {
            let bytes = result.as_ref().map_or(0, |data| data.len());
            crate::startup_timing::record_asset_get(key.as_ref(), started.elapsed(), bytes);
        }
        result
    }

    fn iter(&self) -> Box<AssetsIter<'_>> {
        self.frontend.iter()
    }
    fn csp_hashes(&self, key: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        self.frontend.csp_hashes(key)
    }
}

fn is_bedrock_asset(key: &str) -> bool {
    let Some(name) = key.strip_prefix("/assets/") else {
        return false;
    };
    let prefix = format!("salp-bedrock-{}", env!("CARGO_PKG_VERSION"));
    let Some(hash) = name
        .strip_prefix(&prefix)
        .and_then(|suffix| suffix.strip_suffix(".bin"))
        .and_then(|suffix| {
            suffix
                .strip_prefix('-')
                .or_else(|| suffix.strip_prefix('.'))
        })
    else {
        return false;
    };
    !hash.is_empty() && !name.contains('/')
}

pub fn install<R: Runtime>(context: &mut tauri::Context<R>) {
    let bundle_path = OnceLock::new();
    if let Ok(directory) =
        tauri::utils::platform::resource_dir(context.package_info(), &tauri::Env::default())
    {
        let _ = bundle_path.set(directory.join(salp_bedrock_data::BEDROCK_BUNDLE_NAME));
    }
    let frontend = context.set_assets(Box::new(EmptyAssets));
    context.set_assets(Box::new(DesktopAssets {
        frontend,
        bundle_path,
    }));
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::test::MockRuntime;

    #[test]
    fn worker_bundle_is_read_from_disk() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory
            .path()
            .join(salp_bedrock_data::BEDROCK_BUNDLE_NAME);
        std::fs::write(&path, b"external bytes").unwrap();
        let assets = DesktopAssets::<MockRuntime> {
            frontend: Box::new(EmptyAssets),
            bundle_path: OnceLock::from(path.clone()),
        };
        let key = AssetKey::from(format!(
            "/assets/salp-bedrock-{}-hash.bin",
            env!("CARGO_PKG_VERSION")
        ));
        let dotted_key = AssetKey::from(format!(
            "/assets/salp-bedrock-{}.hash.bin",
            env!("CARGO_PKG_VERSION")
        ));
        assert_eq!(assets.get(&key).unwrap().as_ref(), b"external bytes");
        assert_eq!(assets.get(&dotted_key).unwrap().as_ref(), b"external bytes");
        std::fs::write(&path, b"updated bytes").unwrap();
        assert_eq!(assets.get(&key).unwrap().as_ref(), b"updated bytes");
        assert_eq!(assets.get(&dotted_key).unwrap().as_ref(), b"updated bytes");
        for suffix in [
            ".bin",
            "-.bin",
            "..bin",
            "-hash.bin/extra",
            ".hash.bin/extra",
        ] {
            assert!(!is_bedrock_asset(&format!(
                "/assets/salp-bedrock-{}{suffix}",
                env!("CARGO_PKG_VERSION")
            )));
        }
        assert!(assets.iter().next().is_none());
        assert!(assets.get(&AssetKey::from("/index.html")).is_none());
        assert!(!is_bedrock_asset("/assets/salp-bedrock-9.0.0-hash.bin"));
        assert!(!is_bedrock_asset("/arbitrary/salp-bedrock-0.1.0-hash.bin"));
        // The Nuxt-era asset directory is gone.
        assert!(!is_bedrock_asset(&format!(
            "/_nuxt/salp-bedrock-{}-hash.bin",
            env!("CARGO_PKG_VERSION")
        )));
    }
}
