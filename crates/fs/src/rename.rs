//! `std::fs::rename` replaces what it finds. `std::fs::rename_noreplace` is
//! still unstable, so this asks the system directly.

use std::path::Path;

/// Rename a file or folder, or fail with `AlreadyExists` if anything has the
/// new name, even an empty folder. The system checks and renames in one step;
/// where the disk can't, this fails with `Unsupported` or `InvalidInput`.
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub fn rename_exclusive(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::ffi::{c_char, c_int, c_uint, CString};
    use std::os::unix::ffi::OsStrExt;

    unsafe extern "C" {
        #[cfg(target_os = "macos")]
        fn renamex_np(from: *const c_char, to: *const c_char, flags: c_uint) -> c_int;
        #[cfg(target_os = "linux")]
        fn renameat2(
            from_folder: c_int,
            from: *const c_char,
            to_folder: c_int,
            to: *const c_char,
            flags: c_uint,
        ) -> c_int;
    }

    let from = CString::new(from.as_os_str().as_bytes())?;
    let to = CString::new(to.as_os_str().as_bytes())?;
    // SAFETY: both paths are NUL-terminated and live through the call.
    let result = unsafe {
        #[cfg(target_os = "macos")]
        {
            const RENAME_EXCL: c_uint = 4;
            renamex_np(from.as_ptr(), to.as_ptr(), RENAME_EXCL)
        }
        #[cfg(target_os = "linux")]
        {
            const AT_FDCWD: c_int = -100;
            const RENAME_NOREPLACE: c_uint = 1;
            renameat2(
                AT_FDCWD,
                from.as_ptr(),
                AT_FDCWD,
                to.as_ptr(),
                RENAME_NOREPLACE,
            )
        }
    };
    if result == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

/// Rename a file or folder, or fail with `AlreadyExists` if anything has the
/// new name.
#[cfg(windows)]
pub fn rename_exclusive(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileW(from: *const u16, to: *const u16) -> i32;
    }

    let wide = |path: &Path| -> std::io::Result<Vec<u16>> {
        let mut units: Vec<_> = path.as_os_str().encode_wide().collect();
        if units.contains(&0) {
            return Err(std::io::ErrorKind::InvalidInput.into());
        }
        units.push(0);
        Ok(units)
    };
    let from = wide(from)?;
    let to = wide(to)?;
    // SAFETY: both UTF-16 paths are terminated and live through the call.
    if unsafe { MoveFileW(from.as_ptr(), to.as_ptr()) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
pub fn rename_exclusive(_from: &Path, _to: &Path) -> std::io::Result<()> {
    Err(std::io::ErrorKind::Unsupported.into())
}
