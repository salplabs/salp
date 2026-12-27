//! Framing of a world's `level.dat`: an eight-byte little-endian header, the
//! storage version and the payload's length, before one NBT compound.

use super::{read_nbt, write_nbt, NbtCompound, NbtError};

const HEADER_BYTES: usize = 8;

/// Read a `level.dat`: its storage version and its data.
pub fn read_level_dat(bytes: &[u8]) -> Result<(i32, NbtCompound), NbtError> {
    let Some((header, rest)) = bytes.split_first_chunk::<HEADER_BYTES>() else {
        return Err(NbtError::UnexpectedEof("level.dat header"));
    };
    let [a, b, c, d, length @ ..] = *header;
    let payload = rest
        .get(..u32::from_le_bytes(length) as usize)
        .ok_or(NbtError::UnexpectedEof("level.dat payload"))?;
    Ok((i32::from_le_bytes([a, b, c, d]), read_nbt(payload)?))
}

/// Write a `level.dat` that [`read_level_dat`] reads.
pub fn write_level_dat(version: i32, root: &NbtCompound) -> Result<Vec<u8>, NbtError> {
    let payload = write_nbt(root)?;
    let length = u32::try_from(payload.len()).map_err(|_| NbtError::EncodeTooLarge)?;
    let mut bytes = Vec::with_capacity(HEADER_BYTES + payload.len());
    bytes.extend_from_slice(&version.to_le_bytes());
    bytes.extend_from_slice(&length.to_le_bytes());
    bytes.extend_from_slice(&payload);
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nbt::NbtTag;

    #[test]
    fn round_trips_and_rejects_truncated_files() {
        let root = NbtCompound::from([("LevelName".to_owned(), NbtTag::String("World".into()))]);
        let bytes = write_level_dat(10, &root).unwrap();
        assert_eq!(read_level_dat(&bytes).unwrap(), (10, root));
        assert!(read_level_dat(&bytes[..bytes.len() - 1]).is_err());
        assert!(read_level_dat(&bytes[..7]).is_err());
    }
}
