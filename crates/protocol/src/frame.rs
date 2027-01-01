//! Binary service frames shared by every host transport (WASM `dispatch`,
//! the desktop IPC command and workers).
//!
//! A frame is the JSON envelope followed by the byte payloads its [`Blob`]
//! fields reference, so bytes are never base64-encoded or escaped into JSON:
//!
//! ```text
//! u32 LE json length | JSON | u32 LE blob count | count × u32 LE length | blobs
//! ```
//!
//! Each blob starts at a multiple of [`BLOB_ALIGN`] from the frame start, with
//! zero padding before it, so typed-array views over blob bytes need no copy.
//!
//! Inside a frame a blob serializes as `{"$salp:blob": index}`. Outside one
//! (CLI `--json`, agent tools, logs) it serializes as a base64 string.

use std::cell::RefCell;
use std::fmt;
use std::sync::Arc;

use serde::de::{self, DeserializeOwned, MapAccess, Visitor};
use serde::ser::SerializeMap;
use serde::{Deserialize, Deserializer, Serialize, Serializer};

/// Object key that marks a frame blob reference.
pub const BLOB_KEY: &str = "$salp:blob";

/// Alignment of every blob's first byte within a frame.
pub const BLOB_ALIGN: usize = 8;

fn aligned(offset: usize) -> usize {
    offset.div_ceil(BLOB_ALIGN) * BLOB_ALIGN
}

/// Raw bytes in a protocol message. They are shared with the frame while it is
/// encoded, so the only copy is the one into the frame.
#[derive(Clone, Default, PartialEq, Eq, Hash)]
pub struct Blob(Arc<Vec<u8>>);

impl Blob {
    pub fn into_vec(self) -> Vec<u8> {
        Arc::unwrap_or_clone(self.0)
    }
}

impl fmt::Debug for Blob {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Blob({} bytes)", self.0.len())
    }
}

impl std::ops::Deref for Blob {
    type Target = [u8];
    fn deref(&self) -> &[u8] {
        &self.0
    }
}

impl AsRef<[u8]> for Blob {
    fn as_ref(&self) -> &[u8] {
        self
    }
}

impl From<Vec<u8>> for Blob {
    fn from(bytes: Vec<u8>) -> Self {
        Self(Arc::new(bytes))
    }
}

impl From<Blob> for Vec<u8> {
    fn from(blob: Blob) -> Self {
        blob.into_vec()
    }
}

thread_local! {
    /// Blob payloads of the frame being encoded on this thread.
    static OUTGOING: RefCell<Option<Vec<Blob>>> = const { RefCell::new(None) };
    /// Blob payloads of the frame being decoded on this thread.
    static INCOMING: RefCell<Option<Vec<Option<Vec<u8>>>>> = const { RefCell::new(None) };
}

impl Serialize for Blob {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let index = OUTGOING.with(|outgoing| {
            outgoing.borrow_mut().as_mut().map(|blobs| {
                blobs.push(self.clone());
                blobs.len() - 1
            })
        });
        match index {
            Some(index) => {
                let mut map = serializer.serialize_map(Some(1))?;
                map.serialize_entry(BLOB_KEY, &index)?;
                map.end()
            }
            None => {
                use base64::Engine;
                serializer.serialize_str(&base64::engine::general_purpose::STANDARD.encode(&**self))
            }
        }
    }
}

impl<'de> Deserialize<'de> for Blob {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct BlobVisitor;
        impl<'de> Visitor<'de> for BlobVisitor {
            type Value = Blob;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(f, "a frame blob reference or a base64 string")
            }

            fn visit_str<E: de::Error>(self, value: &str) -> Result<Blob, E> {
                use base64::Engine;
                base64::engine::general_purpose::STANDARD
                    .decode(value)
                    .map(Blob::from)
                    .map_err(|error| E::custom(format!("invalid base64 blob: {error}")))
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Blob, A::Error> {
                let mut index = None;
                while let Some(key) = map.next_key::<String>()? {
                    if key == BLOB_KEY {
                        index = Some(map.next_value::<usize>()?);
                    } else {
                        map.next_value::<de::IgnoredAny>()?;
                    }
                }
                let index = index.ok_or_else(|| de::Error::missing_field(BLOB_KEY))?;
                INCOMING
                    .with(|incoming| {
                        incoming
                            .borrow_mut()
                            .as_mut()
                            .and_then(|blobs| blobs.get_mut(index))
                            .and_then(Option::take)
                    })
                    .map(Blob::from)
                    .ok_or_else(|| de::Error::custom(format!("frame has no blob {index}")))
            }
        }
        if INCOMING.with(|incoming| incoming.borrow().is_some()) {
            deserializer.deserialize_map(BlobVisitor)
        } else {
            deserializer.deserialize_str(BlobVisitor)
        }
    }
}

/// Frame encoding or decoding failure.
#[derive(Debug)]
pub struct FrameError(String);

impl fmt::Display for FrameError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for FrameError {}

/// Restores the previous thread-local state even if serde panics.
struct Scope<T: 'static> {
    key: &'static std::thread::LocalKey<RefCell<Option<T>>>,
    previous: Option<T>,
}

impl<T: 'static> Scope<T> {
    fn enter(key: &'static std::thread::LocalKey<RefCell<Option<T>>>, value: T) -> Self {
        let previous = key.with(|cell| cell.borrow_mut().replace(value));
        Self { key, previous }
    }

    fn take(mut self) -> Option<T> {
        let previous = self.previous.take();
        self.key
            .with(|cell| std::mem::replace(&mut *cell.borrow_mut(), previous))
    }
}

impl<T: 'static> Drop for Scope<T> {
    fn drop(&mut self) {
        let previous = self.previous.take();
        self.key.with(|cell| *cell.borrow_mut() = previous);
    }
}

/// Encode `value` as a frame.
pub fn encode<T: Serialize + ?Sized>(value: &T) -> Result<Vec<u8>, FrameError> {
    let scope = Scope::enter(&OUTGOING, Vec::new());
    let mut out = vec![0; 4];
    let serialized = serde_json::to_writer(&mut out, value);
    let blobs = scope.take().unwrap_or_default();
    serialized.map_err(|error| FrameError(format!("encode frame: {error}")))?;
    let json_len = out.len() - 4;
    let blob_bytes: usize = blobs.iter().map(|blob| blob.len() + BLOB_ALIGN).sum();
    out.reserve(4 + 4 * blobs.len() + blob_bytes);
    out[..4].copy_from_slice(&length(json_len)?.to_le_bytes());
    out.extend_from_slice(&length(blobs.len())?.to_le_bytes());
    for blob in &blobs {
        out.extend_from_slice(&length(blob.len())?.to_le_bytes());
    }
    for blob in &blobs {
        out.resize(aligned(out.len()), 0);
        out.extend_from_slice(blob);
    }
    Ok(out)
}

/// Decode a frame produced by [`encode`] or the TypeScript `encodeFrame`.
pub fn decode<T: DeserializeOwned>(frame: &[u8]) -> Result<T, FrameError> {
    let mut reader = Reader { frame, offset: 0 };
    let json_len = reader.u32()?;
    let json = reader.bytes(json_len)?;
    let count = reader.u32()?;
    let lengths = (0..count)
        .map(|_| reader.u32())
        .collect::<Result<Vec<_>, _>>()?;
    let blobs = lengths
        .into_iter()
        .map(|len| {
            reader.bytes(aligned(reader.offset) - reader.offset)?;
            reader.bytes(len).map(|bytes| Some(bytes.to_vec()))
        })
        .collect::<Result<Vec<_>, _>>()?;
    if reader.offset != frame.len() {
        return Err(FrameError("frame has trailing bytes".into()));
    }
    let _scope = Scope::enter(&INCOMING, blobs);
    serde_json::from_slice(json).map_err(|error| FrameError(format!("decode frame: {error}")))
}

fn length(len: usize) -> Result<u32, FrameError> {
    u32::try_from(len).map_err(|_| FrameError("frame section exceeds 4 GiB".into()))
}

struct Reader<'a> {
    frame: &'a [u8],
    offset: usize,
}

impl<'a> Reader<'a> {
    fn bytes(&mut self, len: usize) -> Result<&'a [u8], FrameError> {
        let end = self
            .offset
            .checked_add(len)
            .filter(|end| *end <= self.frame.len())
            .ok_or_else(|| FrameError("truncated frame".into()))?;
        let bytes = &self.frame[self.offset..end];
        self.offset = end;
        Ok(bytes)
    }

    fn u32(&mut self) -> Result<usize, FrameError> {
        let bytes = self.bytes(4)?;
        Ok(u32::from_le_bytes(bytes.try_into().expect("four bytes")) as usize)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug, PartialEq, Serialize, Deserialize)]
    #[serde(tag = "type", rename_all = "camelCase")]
    enum Message {
        Write { path: String, contents: Blob },
        Pair { first: Blob, second: Blob },
    }

    #[test]
    fn blobs_travel_beside_the_json_envelope() {
        let message = Message::Pair {
            first: Blob::from(vec![0, 1, 2]),
            second: Blob::from(vec![0xff; 5]),
        };
        let frame = encode(&message).unwrap();
        let json_len = u32::from_le_bytes(frame[..4].try_into().unwrap()) as usize;
        let json = std::str::from_utf8(&frame[4..4 + json_len]).unwrap();
        assert_eq!(
            json,
            r#"{"type":"pair","first":{"$salp:blob":0},"second":{"$salp:blob":1}}"#
        );
        assert!(frame.ends_with(&[0xff; 5]));
        let first = frame.len() - 5 - 8;
        assert_eq!(first % BLOB_ALIGN, 0, "blobs start aligned");
        assert_eq!(&frame[first..first + 3], &[0, 1, 2]);
        assert_eq!(decode::<Message>(&frame).unwrap(), message);
    }

    #[test]
    fn plain_json_keeps_base64_blobs() {
        let message = Message::Write {
            path: "a.png".into(),
            contents: Blob::from(vec![0]),
        };
        let json = serde_json::to_string(&message).unwrap();
        assert_eq!(json, r#"{"type":"write","path":"a.png","contents":"AA=="}"#);
        assert_eq!(serde_json::from_str::<Message>(&json).unwrap(), message);
        let mut frame = (json.len() as u32).to_le_bytes().to_vec();
        frame.extend_from_slice(json.as_bytes());
        frame.extend_from_slice(&0u32.to_le_bytes());
        assert!(decode::<Message>(&frame).is_err());
    }

    #[test]
    fn malformed_frames_are_rejected() {
        assert!(decode::<Message>(&[1, 0]).is_err());
        let mut frame = encode(&Message::Write {
            path: String::new(),
            contents: Blob::from(vec![1, 2, 3]),
        })
        .unwrap();
        frame.pop();
        assert!(decode::<Message>(&frame).is_err());
        frame.extend_from_slice(&[3, 4]);
        assert!(decode::<Message>(&frame).is_err());
    }
}
