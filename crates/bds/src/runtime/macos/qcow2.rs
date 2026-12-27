//! Convert the standalone QCOW2 images Ubuntu publishes into the sparse raw
//! disks Virtualization.framework boots. Only the features those images use
//! are supported: no backing files, encryption or extended L2 entries.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;

use flate2::{Decompress, FlushDecompress};

use crate::{BdsError, Result};

const MAGIC: u32 = 0x5146_49fb;
const COMPRESSED: u64 = 1 << 62;
const ZERO: u64 = 1;
const OFFSET_MASK: u64 = 0x00ff_ffff_ffff_fe00;

fn invalid(message: impl Into<String>) -> BdsError {
    BdsError::Runtime(format!("Ubuntu guest image: {}", message.into()))
}

fn read_at(file: &mut File, offset: u64, length: usize) -> Result<Vec<u8>> {
    let mut buffer = vec![0; length];
    file.seek(SeekFrom::Start(offset))
        .and_then(|_| file.read_exact(&mut buffer))
        .map_err(BdsError::io("Could not read the guest image"))?;
    Ok(buffer)
}

fn be_u32(bytes: &[u8], at: usize) -> u32 {
    u32::from_be_bytes(bytes[at..at + 4].try_into().unwrap())
}

fn be_u64(bytes: &[u8], at: usize) -> u64 {
    u64::from_be_bytes(bytes[at..at + 8].try_into().unwrap())
}

pub(super) fn convert_to_raw(source: &Path, destination: &Path, minimum_size: u64) -> Result<()> {
    let mut input = File::open(source).map_err(BdsError::io("Could not open the guest image"))?;
    let header = read_at(&mut input, 0, 104)?;
    if be_u32(&header, 0) != MAGIC {
        return Err(invalid("not a QCOW2 file"));
    }
    let version = be_u32(&header, 4);
    if version != 2 && version != 3 {
        return Err(invalid(format!("unsupported QCOW2 version {version}")));
    }
    if version == 3 && be_u64(&header, 72) != 0 {
        return Err(invalid("unsupported QCOW2 incompatible features"));
    }
    if be_u64(&header, 8) != 0 || be_u32(&header, 32) != 0 {
        return Err(invalid("backing files and encryption are not supported"));
    }
    let cluster_bits = be_u32(&header, 20);
    if !(9..=21).contains(&cluster_bits) {
        return Err(invalid(format!(
            "unsupported cluster size 2^{cluster_bits}"
        )));
    }
    let virtual_size = be_u64(&header, 24);
    let l1_size = be_u32(&header, 36) as usize;
    let l1_offset = be_u64(&header, 40);
    if l1_size == 0 || l1_size > 1_000_000 {
        return Err(invalid("invalid L1 table"));
    }
    let cluster_size = 1u64 << cluster_bits;
    let entries_per_table = cluster_size / 8;

    let mut output =
        File::create(destination).map_err(BdsError::io("Could not create the guest disk"))?;
    output
        .set_len(virtual_size.max(minimum_size))
        .map_err(BdsError::io("Could not size the guest disk"))?;
    let l1 = read_at(&mut input, l1_offset, l1_size * 8)?;
    let mut compressed_buffer = Vec::new();
    let mut cluster = vec![0u8; cluster_size as usize];

    for (l1_index, l1_entry) in l1.as_chunks::<8>().0.iter().enumerate() {
        let l2_offset = u64::from_be_bytes(*l1_entry) & OFFSET_MASK;
        if l2_offset == 0 {
            continue;
        }
        let l2 = read_at(&mut input, l2_offset, cluster_size as usize)?;
        for (l2_index, entry) in l2.as_chunks::<8>().0.iter().enumerate() {
            let guest_offset =
                (l1_index as u64 * entries_per_table + l2_index as u64) * cluster_size;
            if guest_offset >= virtual_size {
                break;
            }
            let entry = u64::from_be_bytes(*entry);
            if entry & COMPRESSED != 0 {
                let sector_bits = cluster_bits - 8;
                let size_shift = 62 - sector_bits;
                let host_offset = entry & ((1u64 << size_shift) - 1);
                let sectors = ((entry >> size_shift) & ((1u64 << sector_bits) - 1)) + 1;
                let length = (sectors * 512 - (host_offset & 511)) as usize;
                compressed_buffer.resize(length, 0);
                input
                    .seek(SeekFrom::Start(host_offset))
                    .map_err(BdsError::io("Could not read the guest image"))?;
                // The final compressed cluster may end before the sector-rounded length.
                let mut filled = 0;
                while filled < length {
                    match input.read(&mut compressed_buffer[filled..]) {
                        Ok(0) => break,
                        Ok(read) => filled += read,
                        Err(error) => {
                            return Err(BdsError::io("Could not read the guest image")(error))
                        }
                    }
                }
                let mut inflater = Decompress::new(false);
                cluster.fill(0);
                inflater
                    .decompress(
                        &compressed_buffer[..filled],
                        &mut cluster,
                        FlushDecompress::Finish,
                    )
                    .map_err(|error| invalid(format!("corrupt compressed cluster: {error}")))?;
            } else {
                let host_offset = entry & OFFSET_MASK;
                if host_offset == 0 || entry & ZERO != 0 {
                    continue;
                }
                input
                    .seek(SeekFrom::Start(host_offset))
                    .and_then(|_| input.read_exact(&mut cluster))
                    .map_err(BdsError::io("Could not read the guest image"))?;
            }
            if cluster.iter().all(|byte| *byte == 0) {
                continue;
            }
            let length = cluster_size.min(virtual_size - guest_offset) as usize;
            output
                .seek(SeekFrom::Start(guest_offset))
                .and_then(|_| output.write_all(&cluster[..length]))
                .map_err(BdsError::io("Could not write the guest disk"))?;
        }
    }
    output
        .sync_all()
        .map_err(BdsError::io("Could not write the guest disk"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A one-cluster-per-table image with one raw and one compressed cluster.
    fn tiny_image(path: &Path) {
        let cluster_bits = 9u32;
        let cluster = 512usize;
        let mut file = vec![0u8; cluster * 6];
        file[0..4].copy_from_slice(&MAGIC.to_be_bytes());
        file[4..8].copy_from_slice(&2u32.to_be_bytes());
        file[20..24].copy_from_slice(&cluster_bits.to_be_bytes());
        file[24..32].copy_from_slice(&(cluster as u64 * 2).to_be_bytes());
        file[36..40].copy_from_slice(&1u32.to_be_bytes());
        file[40..48].copy_from_slice(&(cluster as u64).to_be_bytes());
        // L1 → L2 at cluster 2.
        file[cluster..cluster + 8].copy_from_slice(&(2 * cluster as u64).to_be_bytes());
        // Guest cluster 0: raw data at cluster 3.
        file[2 * cluster..2 * cluster + 8].copy_from_slice(&(3 * cluster as u64).to_be_bytes());
        file[3 * cluster..4 * cluster].fill(7);
        // Guest cluster 1: compressed data at cluster 4.
        let mut compressor =
            flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
        compressor.write_all(&[9u8; 512]).unwrap();
        let compressed = compressor.finish().unwrap();
        let host = 4 * cluster as u64;
        file[host as usize..host as usize + compressed.len()].copy_from_slice(&compressed);
        // A zero sector-count field means one 512-byte sector.
        let entry = COMPRESSED | host;
        file[2 * cluster + 8..2 * cluster + 16].copy_from_slice(&entry.to_be_bytes());
        std::fs::write(path, file).unwrap();
    }

    #[test]
    fn converts_raw_and_compressed_clusters() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("image.qcow2");
        let destination = dir.path().join("disk.img");
        tiny_image(&source);
        convert_to_raw(&source, &destination, 4096).unwrap();
        let disk = std::fs::read(&destination).unwrap();
        assert_eq!(disk.len(), 4096);
        assert!(disk[..512].iter().all(|byte| *byte == 7));
        assert!(disk[512..1024].iter().all(|byte| *byte == 9));
        assert!(disk[1024..].iter().all(|byte| *byte == 0));
    }
}
