//! The reader this module had before [`super::document`]: a recursive descent
//! that builds the owned tree directly. Tests compare the document reader
//! against it on generated and corrupted input; it is not compiled otherwise.

use super::{
    NbtCompound, NbtError, NbtList, NbtTag, NbtTagType, MAX_NBT_BYTES, MAX_NBT_DEPTH, MAX_NBT_ITEMS,
};

struct Reader<'a> {
    bytes: &'a [u8],
    offset: usize,
    items: usize,
    depth: usize,
}

impl<'a> Reader<'a> {
    fn new(bytes: &'a [u8]) -> Result<Self, NbtError> {
        if bytes.is_empty() {
            return Err(NbtError::Empty);
        }
        if bytes.len() > MAX_NBT_BYTES {
            return Err(NbtError::EncodeTooLarge);
        }
        Ok(Self {
            bytes,
            offset: 0,
            items: 0,
            depth: 0,
        })
    }

    fn take(&mut self, length: usize, what: &'static str) -> Result<&'a [u8], NbtError> {
        let end = self
            .offset
            .checked_add(length)
            .ok_or(NbtError::UnexpectedEof(what))?;
        if end > self.bytes.len() {
            return Err(NbtError::UnexpectedEof(what));
        }
        let value = &self.bytes[self.offset..end];
        self.offset = end;
        Ok(value)
    }
    fn byte(&mut self) -> Result<u8, NbtError> {
        Ok(self.take(1, "a byte")?[0])
    }
    fn i16(&mut self) -> Result<i16, NbtError> {
        Ok(i16::from_le_bytes(
            self.take(2, "an i16")?.try_into().unwrap(),
        ))
    }
    fn i32(&mut self) -> Result<i32, NbtError> {
        Ok(i32::from_le_bytes(
            self.take(4, "an i32")?.try_into().unwrap(),
        ))
    }
    fn i64(&mut self) -> Result<i64, NbtError> {
        Ok(i64::from_le_bytes(
            self.take(8, "an i64")?.try_into().unwrap(),
        ))
    }
    fn f32(&mut self) -> Result<f32, NbtError> {
        Ok(f32::from_le_bytes(
            self.take(4, "an f32")?.try_into().unwrap(),
        ))
    }
    fn f64(&mut self) -> Result<f64, NbtError> {
        Ok(f64::from_le_bytes(
            self.take(8, "an f64")?.try_into().unwrap(),
        ))
    }

    fn string(&mut self) -> Result<String, NbtError> {
        // Bedrock NBT strings use an unsigned short length. Keeping this
        // unsigned is important for valid names/text above 32 KiB while the
        // input and overall byte limits still bound allocation.
        let length =
            u16::from_le_bytes(self.take(2, "a string length")?.try_into().unwrap()) as usize;
        String::from_utf8(self.take(length, "a string")?.to_vec())
            .map_err(|_| NbtError::InvalidUtf8)
    }

    fn count(&mut self) -> Result<(), NbtError> {
        self.items = self
            .items
            .checked_add(1)
            .ok_or(NbtError::CollectionTooLarge(usize::MAX))?;
        if self.items > MAX_NBT_ITEMS {
            return Err(NbtError::CollectionTooLarge(self.items));
        }
        Ok(())
    }

    fn length(&mut self) -> Result<usize, NbtError> {
        let length = self.i32()?;
        if length < 0 {
            return Err(NbtError::NegativeLength(length));
        }
        let length = length as usize;
        if length > MAX_NBT_ITEMS {
            return Err(NbtError::CollectionTooLarge(length));
        }
        Ok(length)
    }

    fn named_root(&mut self) -> Result<NbtCompound, NbtError> {
        let tag_type = NbtTagType::try_from(self.byte()?)?;
        if tag_type != NbtTagType::Compound {
            return Err(NbtError::RootNotCompound(tag_type));
        }
        let _name = self.string()?;
        match self.value(tag_type)? {
            NbtTag::Compound(value) => Ok(value),
            _ => unreachable!(),
        }
    }

    fn value(&mut self, tag_type: NbtTagType) -> Result<NbtTag, NbtError> {
        self.count()?;
        match tag_type {
            NbtTagType::End => Err(NbtError::UnknownTag(0)),
            NbtTagType::Byte => Ok(NbtTag::Byte(self.byte()? as i8)),
            NbtTagType::Short => Ok(NbtTag::Short(self.i16()?)),
            NbtTagType::Int => Ok(NbtTag::Int(self.i32()?)),
            NbtTagType::Long => Ok(NbtTag::Long(self.i64()?)),
            NbtTagType::Float => Ok(NbtTag::Float(self.f32()?)),
            NbtTagType::Double => Ok(NbtTag::Double(self.f64()?)),
            NbtTagType::ByteArray => {
                let length = self.length()?;
                Ok(NbtTag::ByteArray(
                    self.take(length, "a byte array")?
                        .iter()
                        .map(|v| *v as i8)
                        .collect(),
                ))
            }
            NbtTagType::String => {
                let length =
                    u16::from_le_bytes(self.take(2, "a string length")?.try_into().unwrap())
                        as usize;
                let bytes = self.take(length, "a string")?.to_vec();
                Ok(match String::from_utf8(bytes) {
                    Ok(value) => NbtTag::String(value),
                    Err(error) => NbtTag::RawString(error.into_bytes()),
                })
            }
            NbtTagType::List => {
                let element_type = NbtTagType::try_from(self.byte()?)?;
                let length = self.length()?;
                if element_type == NbtTagType::End && length != 0 {
                    return Err(NbtError::EndListNotEmpty);
                }
                let previous_depth = self.depth;
                self.depth = self.depth.checked_add(1).ok_or(NbtError::DepthExceeded)?;
                if self.depth > MAX_NBT_DEPTH {
                    return Err(NbtError::DepthExceeded);
                }
                let mut values = Vec::with_capacity(length.min(4096));
                for _ in 0..length {
                    values.push(self.value(element_type)?);
                }
                self.depth = previous_depth;
                Ok(NbtTag::List(NbtList {
                    element_type,
                    values,
                }))
            }
            NbtTagType::Compound => {
                let previous_depth = self.depth;
                self.depth = self.depth.checked_add(1).ok_or(NbtError::DepthExceeded)?;
                if self.depth > MAX_NBT_DEPTH {
                    return Err(NbtError::DepthExceeded);
                }
                let mut values = NbtCompound::default();
                loop {
                    let child_type = NbtTagType::try_from(self.byte()?)?;
                    if child_type == NbtTagType::End {
                        break;
                    }
                    let name = self.string()?;
                    values.insert(name, self.value(child_type)?);
                }
                self.depth = previous_depth;
                Ok(NbtTag::Compound(values))
            }
            // Taking the whole payload first bounds the allocation by the
            // input, so arrays decode in one pass at their exact size.
            NbtTagType::IntArray => {
                let length = self.length()?;
                let bytes = self.take(length * 4, "an int array")?;
                Ok(NbtTag::IntArray(
                    bytes
                        .as_chunks::<4>()
                        .0
                        .iter()
                        .map(|value| i32::from_le_bytes(*value))
                        .collect(),
                ))
            }
            NbtTagType::LongArray => {
                let length = self.length()?;
                let bytes = self.take(length * 8, "a long array")?;
                Ok(NbtTag::LongArray(
                    bytes
                        .as_chunks::<8>()
                        .0
                        .iter()
                        .map(|value| i64::from_le_bytes(*value))
                        .collect(),
                ))
            }
        }
    }
}

pub(super) fn read_nbt(bytes: &[u8]) -> Result<NbtCompound, NbtError> {
    let mut reader = Reader::new(bytes)?;
    let root = reader.named_root()?;
    if reader.offset != bytes.len() {
        return Err(NbtError::UnexpectedEof("the complete NBT payload"));
    }
    Ok(root)
}

/// Read at most `count` consecutive NBT compounds from the front of `bytes`,
/// returning them with the total bytes consumed.
pub(super) fn read_nbt_sequence(
    bytes: &[u8],
    count: usize,
) -> Result<(Vec<NbtCompound>, usize), NbtError> {
    let mut reader = Reader::new(bytes)?;
    let start = reader.offset;
    let mut compounds = Vec::with_capacity(count.min(4096));
    for _ in 0..count {
        compounds.push(reader.named_root()?);
    }
    Ok((compounds, reader.offset - start))
}
