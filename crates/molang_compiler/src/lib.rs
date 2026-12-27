//! Minimal, synchronous preview compiler ABI. The module has no host imports.
//! JavaScript owns input/output allocations and releases both after each call.
#![cfg(target_arch = "wasm32")]

#[no_mangle]
pub extern "C" fn allocate(length: usize) -> *mut u8 {
    Box::into_raw(vec![0_u8; length].into_boxed_slice()).cast::<u8>()
}

/// # Safety
/// `pointer` must refer to an allocation returned by this module with `length` bytes.
#[no_mangle]
pub unsafe extern "C" fn release(pointer: *mut u8, length: usize) {
    drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(
        pointer, length,
    )));
}

/// # Safety
/// `pointer` must refer to a live allocation with `length` bytes from this module.
/// Returns a new allocation: four little-endian length bytes followed by UTF-8 JSON.
#[no_mangle]
pub unsafe extern "C" fn compile(pointer: *const u8, length: usize) -> *mut u8 {
    let source = std::str::from_utf8(std::slice::from_raw_parts(pointer, length));
    let result = source
        .map_err(|error| error.to_string())
        .and_then(salp_molang::program::compile_preview);
    let bytes = match result {
        Ok(program) => program.into_bytes(),
        Err(_) => b"null".to_vec(),
    };
    let mut output = Vec::with_capacity(bytes.len() + 4);
    output.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
    output.extend_from_slice(&bytes);
    Box::into_raw(output.into_boxed_slice()).cast::<u8>()
}
