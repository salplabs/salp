// Regenerate the literal in src/billboards.ts from this directory:
// rustc --target wasm32-unknown-unknown -C opt-level=z -C target-feature=+simd128,+bulk-memory -C panic=abort -C strip=symbols -C link-arg=-zstack-size=0 -C link-arg=--import-memory -C link-arg=--no-entry --crate-type cdylib pack.rs -o "$TMPDIR/pack.wasm"
// base64 < "$TMPDIR/pack.wasm"
#![no_std]
#![no_main]
use core::arch::wasm32::*;
#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    unreachable()
}

// The host reserves count 68-byte records, a 56-byte header and
// count 12-byte centers plus one unused lane. Unaligned loads and
// overlapping stores are intentional. The final store uses the spare lane.
#[no_mangle]
pub unsafe extern "C" fn pack(mut src: *const u8, mut out: *mut u8, count: usize) -> i32 {
    let load = |p: *const u8, offset| v128_load(p.add(offset).cast());
    let a = load(src, 12);
    let b = load(src, 28);
    let c = load(src, 36);
    let d = load(src, 52);
    let mut changed = i32x4_splat(0);
    let mut fixed = changed;
    core::ptr::copy_nonoverlapping(src.add(12), out, 56);
    out = out.add(56);
    for _ in 0..count {
        let x = v128_or(v128_xor(a, load(src, 12)), v128_xor(d, load(src, 52)));
        let y = v128_or(v128_xor(c, load(src, 36)), v128_xor(b, load(src, 28)));
        changed = v128_or(changed, y);
        fixed = v128_or(fixed, x);
        v128_store(out.cast(), load(src, 0));
        src = src.add(68);
        out = out.add(12)
    }
    if v128_any_true(fixed) {
        0
    } else if v128_any_true(changed) {
        1
    } else {
        2
    }
}
