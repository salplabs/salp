//! Face-to-face connectivity of one render section, for occlusion culling.
//!
//! A renderer walks sections outward from the camera and enters a neighbor
//! only through a face it can see out of: a path of non-occluding cells must
//! join the face it entered by to the face it leaves by. Solid ground, which
//! makes up most of a world's volume, then hides everything behind it without
//! drawing it.
//!
//! Faces use [`salp_bedrock_formats::FaceDirection`] order: west, east, down,
//! up, north, south. Bit [`face_pair_bit`] of the mask is set when the two
//! faces connect.

/// Every face sees every other face: empty sections, and sections whose
/// connectivity is unknown.
pub(crate) const ALL_FACES_CONNECTED: u16 = (1 << 15) - 1;

/// Bit index of an unordered pair of distinct faces `0..6`.
pub(crate) const fn face_pair_bit(a: usize, b: usize) -> u32 {
    let (low, high) = if a < b { (a, b) } else { (b, a) };
    // Pairs (0,1)..(0,5) take bits 0..5, (1,2)..(1,5) the next four, ….
    (low * (11 - low) / 2 + high - low - 1) as u32
}

#[derive(Default)]
struct VisibilityScratch {
    open: Vec<u64>,
    visited: Vec<u64>,
    stack: Vec<(u32, u32, u64)>,
}

thread_local! {
    static VISIBILITY_SCRATCH: std::cell::RefCell<VisibilityScratch> =
        std::cell::RefCell::new(VisibilityScratch::default());
}

/// Connectivity of a `width × height × depth` section. `solid(x, z)` returns
/// the occluding rows of column `(x, z)`, bit `y` for row `y`; `height` is at
/// most 64.
pub(crate) fn section_visibility(
    width: usize,
    height: usize,
    depth: usize,
    solid: impl Fn(usize, usize) -> u64,
) -> u16 {
    debug_assert!(height > 0 && height <= 64);
    let rows = u64::MAX >> (64 - height);
    let top = 1u64 << (height - 1);
    let columns = width * depth;
    VISIBILITY_SCRATCH.with(|cell| {
        let mut scratch = cell.borrow_mut();
        scratch.open.clear();
        scratch.open.reserve(columns);
        let mut all_open = true;
        let mut any_open = false;
        for x in 0..width {
            for z in 0..depth {
                let bits = !solid(x, z) & rows;
                all_open &= bits == rows;
                any_open |= bits != 0;
                scratch.open.push(bits);
            }
        }
        if all_open {
            return ALL_FACES_CONNECTED;
        }
        if !any_open {
            return 0;
        }
        if scratch.visited.len() < columns {
            scratch.visited.resize(columns, 0);
        }
        let VisibilityScratch {
            open,
            visited,
            stack,
        } = &mut *scratch;
        let open = &open[..columns];
        let visited = &mut visited[..columns];
        visited.fill(0);
        stack.clear();
        let top_bottom = 1u64 | top;
        let mut connected = 0u16;
        for sx in 0..width {
            let x_boundary = sx == 0 || sx + 1 == width;
            let row_base = sx * depth;
            for sz in 0..depth {
                let start = row_base + sz;
                // Only components touching at least one section face can
                // connect two faces, so seed only from boundary cells.
                let boundary = if x_boundary || sz == 0 || sz + 1 == depth {
                    open[start]
                } else {
                    open[start] & top_bottom
                };
                loop {
                    let seeds = boundary & !visited[start];
                    if seeds == 0 {
                        break;
                    }
                    // One component per unvisited boundary cell: flood it and
                    // record the faces it touches.
                    let mut faces = 0u8;
                    let start_fill = flood_rows(seeds.isolate_lowest_one(), open[start]);
                    visited[start] |= start_fill;
                    stack.push((sx as u32, sz as u32, start_fill));
                    while let Some((x_u32, z_u32, fill)) = stack.pop() {
                        let (x, z) = (x_u32 as usize, z_u32 as usize);
                        let column = x * depth + z;
                        if x == 0 {
                            faces |= 1 << 0;
                        }
                        if x + 1 == width {
                            faces |= 1 << 1;
                        }
                        if fill & 1 != 0 {
                            faces |= 1 << 2;
                        }
                        if fill & top != 0 {
                            faces |= 1 << 3;
                        }
                        if z == 0 {
                            faces |= 1 << 4;
                        }
                        if z + 1 == depth {
                            faces |= 1 << 5;
                        }
                        let mut push = |nx: usize, nz: usize, neighbor: usize| {
                            let next = fill & open[neighbor] & !visited[neighbor];
                            if next != 0 {
                                let nfill = flood_rows(next, open[neighbor]);
                                visited[neighbor] |= nfill;
                                stack.push((nx as u32, nz as u32, nfill));
                            }
                        };
                        if x > 0 {
                            push(x - 1, z, column - depth);
                        }
                        if x + 1 < width {
                            push(x + 1, z, column + depth);
                        }
                        if z > 0 {
                            push(x, z - 1, column - 1);
                        }
                        if z + 1 < depth {
                            push(x, z + 1, column + 1);
                        }
                    }
                    if faces.count_ones() >= 2 {
                        for a in 0..6 {
                            if faces & (1 << a) == 0 {
                                continue;
                            }
                            for b in a + 1..6 {
                                if faces & (1 << b) != 0 {
                                    connected |= 1 << face_pair_bit(a, b);
                                }
                            }
                        }
                        if connected == ALL_FACES_CONNECTED {
                            return connected;
                        }
                    }
                }
            }
        }
        connected
    })
}

/// The runs of `open` that contain a bit of `seeds`.
#[inline]
fn flood_rows(seeds: u64, open: u64) -> u64 {
    let s = seeds & open;
    // Carry-propagate upward through contiguous 1-runs of `open`, and downward
    // via bit reversal. Zero bits in `open` have zero in both operands and
    // absorb carries, so distinct runs never leak into each other.
    let up = (open.wrapping_add(s) ^ open) | s;
    let r_open = open.reverse_bits();
    let r_s = s.reverse_bits();
    let down = ((r_open.wrapping_add(r_s) ^ r_open) | r_s).reverse_bits();
    (up | down) & open
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pair_bits_are_distinct_and_dense() {
        let mut seen = 0u16;
        for a in 0..6 {
            for b in a + 1..6 {
                let bit = face_pair_bit(a, b);
                assert!(bit < 15);
                assert_eq!(face_pair_bit(b, a), bit);
                assert_eq!(seen & (1 << bit), 0);
                seen |= 1 << bit;
            }
        }
        assert_eq!(seen, ALL_FACES_CONNECTED);
    }

    #[test]
    fn empty_and_solid_sections() {
        assert_eq!(section_visibility(4, 4, 4, |_, _| 0), ALL_FACES_CONNECTED);
        assert_eq!(section_visibility(4, 4, 4, |_, _| u64::MAX), 0);
    }

    #[test]
    fn a_floor_separates_the_bottom_from_the_top() {
        // Row 2 of 4 is solid everywhere.
        let mask = section_visibility(4, 4, 4, |_, _| 0b0100);
        assert_eq!(mask & (1 << face_pair_bit(2, 3)), 0);
        // Sides still connect above and below the floor, and to each face.
        assert_ne!(mask & (1 << face_pair_bit(0, 1)), 0);
        assert_ne!(mask & (1 << face_pair_bit(2, 0)), 0);
        assert_ne!(mask & (1 << face_pair_bit(3, 5)), 0);
    }

    #[test]
    fn a_tunnel_connects_only_its_ends() {
        // Solid everything except a tunnel along x at z = 1, y = 1.
        let mask = section_visibility(4, 4, 4, |_, z| if z == 1 { !0b10 } else { u64::MAX });
        assert_eq!(mask, 1 << face_pair_bit(0, 1));
    }

    #[test]
    fn a_bent_tunnel_joins_two_faces() {
        // x tunnel at z = 0 for x < 2, then a z tunnel at x = 1 towards +z.
        let mask = section_visibility(4, 4, 4, |x, z| {
            if (z == 0 && x < 2) || (x == 1) {
                !0b10
            } else {
                u64::MAX
            }
        });
        // West face (x = 0) joins north (z = 0) and south (z = 3).
        assert_ne!(mask & (1 << face_pair_bit(0, 5)), 0);
        assert_eq!(mask & (1 << face_pair_bit(1, 2)), 0);
        assert_eq!(mask & (1 << face_pair_bit(2, 3)), 0);
    }

    #[test]
    fn carry_flood_matches_iterative_reference() {
        fn reference(seeds: u64, open: u64) -> u64 {
            let mut fill = seeds & open;
            loop {
                let next = (fill | fill << 1 | fill >> 1) & open;
                if next == fill {
                    return fill;
                }
                fill = next;
            }
        }
        let edges = [
            0u64,
            1,
            1 << 63,
            u64::MAX,
            0x5555_5555_5555_5555,
            0xaaaa_aaaa_aaaa_aaaa,
            0xffff_0000_ffff_0000,
            0x00ff_ff00_00ff_ff00,
            0x8000_0000_0000_0001,
        ];
        for &open in &edges {
            for &seeds in &edges {
                assert_eq!(flood_rows(seeds, open), reference(seeds, open));
            }
        }
        let mut state = 0x9e37_79b9_7f4a_7c15u64;
        let mut next = || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        for _ in 0..10_000 {
            let open = next();
            let seeds = next();
            assert_eq!(flood_rows(seeds, open), reference(seeds, open));
        }
    }
}
