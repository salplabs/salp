#![no_main]

use std::io::Cursor;

use libfuzzer_sys::fuzz_target;
use zip::ZipArchive;

fuzz_target!(|bytes: &[u8]| {
    if let Ok(mut archive) = ZipArchive::new(Cursor::new(bytes)) {
        for index in 0..archive.len().min(32) {
            let _ = archive.by_index(index).map(|mut file| {
                let mut sink = Vec::new();
                let _ = std::io::Read::read_to_end(&mut file, &mut sink);
            });
        }
    }
});
