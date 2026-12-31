//! Synchronous ABI for `packages/image-codec`. The module has no host imports.
//!
//! The caller writes to `allocate(length)` and passes that on. The answer is a
//! pointer to `[pointer, length, width, height]`. Width zero is an error, with
//! its message as the bytes. The next `allocate` takes all memory back.
#![cfg(target_arch = "wasm32")]
#![no_std]

extern crate alloc;

use alloc::{boxed::Box, vec::Vec};
use core::alloc::{GlobalAlloc, Layout};
use core::arch::wasm32;
use core::sync::atomic::{AtomicUsize, Ordering::Relaxed};

use salp_image_codec::{png, tga, Error, Image, MAX_SIDE};

/// Memory is handed out in order. The last allocation grows in place, which is
/// all that a file being written needs.
struct Arena;

#[global_allocator]
static ARENA: Arena = Arena;
/// Where free memory starts.
static NEXT: AtomicUsize = AtomicUsize::new(0);

/// Take the memory up to `end`.
fn reach(end: usize) -> bool {
    let pages = end.div_ceil(65536);
    let missing = pages.saturating_sub(wasm32::memory_size(0));
    let reached = missing == 0 || wasm32::memory_grow(0, missing) != usize::MAX;
    if reached {
        NEXT.store(end, Relaxed);
    }
    reached
}

// SAFETY: each block starts at or behind the end of every other live one.
unsafe impl GlobalAlloc for Arena {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let start = NEXT.load(Relaxed).next_multiple_of(layout.align());
        match start.checked_add(layout.size()) {
            Some(end) if reach(end) => start as *mut u8,
            _ => core::ptr::null_mut(),
        }
    }

    unsafe fn dealloc(&self, block: *mut u8, layout: Layout) {
        if block as usize + layout.size() == NEXT.load(Relaxed) {
            NEXT.store(block as usize, Relaxed);
        }
    }

    unsafe fn realloc(&self, block: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        if block as usize + layout.size() == NEXT.load(Relaxed) {
            return match (block as usize).checked_add(size) {
                Some(end) if reach(end) => block,
                _ => core::ptr::null_mut(),
            };
        }
        let moved = self.alloc(Layout::from_size_align_unchecked(size, layout.align()));
        if !moved.is_null() {
            block.copy_to_nonoverlapping(moved, layout.size().min(size));
        }
        moved
    }
}

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    wasm32::unreachable()
}

fn answer(image: Result<Image, Error>) -> *const usize {
    let (width, height, bytes) = match image {
        Ok(image) => (image.width, image.height, image.rgba),
        Err(error) => (0, 0, Vec::from(error.message())),
    };
    let bytes = bytes.leak();
    let result = [
        bytes.as_ptr() as usize,
        bytes.len(),
        width as usize,
        height as usize,
    ];
    Box::leak(Box::new(result)).as_ptr()
}

/// Room for the input of the next call, or null.
#[no_mangle]
pub extern "C" fn allocate(length: usize) -> *mut u8 {
    extern "C" {
        static __heap_base: u8;
    }
    NEXT.store(&raw const __heap_base as usize, Relaxed);
    // SAFETY: the arena takes any size, and bytes have a valid layout.
    unsafe { ARENA.alloc(Layout::from_size_align_unchecked(length, 1)) }
}

/// Encode `width`-wide rows of RGBA.
///
/// # Safety
/// `input` must be from the last `allocate`, with the `length` it was given.
#[no_mangle]
pub unsafe extern "C" fn encode(
    input: *const u8,
    length: usize,
    width: u32,
    tga: bool,
) -> *const usize {
    let rgba = core::slice::from_raw_parts(input, length);
    let rgba = if tga {
        tga::encode(width, rgba)
    } else {
        png::encode(width, rgba)
    };
    answer(Ok(Image {
        width,
        height: 1,
        rgba,
    }))
}

/// Decode a file.
///
/// # Safety
/// `input` must be from the last `allocate`, with the `length` it was given.
#[no_mangle]
pub unsafe extern "C" fn decode(input: *const u8, length: usize, tga: bool) -> *const usize {
    let file = core::slice::from_raw_parts(input, length);
    let size = if tga {
        tga::size(file)
    } else {
        png::Header::read(file).map(|header| (header.width, header.height))
    };
    answer(size.and_then(|(width, height)| {
        if width.max(height) > MAX_SIDE {
            Err(Error::TooLarge)
        } else if tga {
            tga::decode(file)
        } else {
            png::Decoder::default().decode(file)
        }
    }))
}
