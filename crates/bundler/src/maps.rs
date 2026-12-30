//! Source-map composition for transpilation, linking edits and final minification.
use crate::BundleError;
use oxc_sourcemap::{ConcatSourceMapBuilder, SourceMap, SourceMapBuilder};
use salp_syntax::Order as _;
use std::hash::{Hash, Hasher};
use std::sync::{Arc, OnceLock};

#[derive(Debug)]
struct SharedSourceMapInner {
    map: SourceMap<'static>,
    pre_encoded: OnceLock<Option<PreEncodedMap>>,
}

/// Shared, cheaply cloneable source map with O(1) pointer-equality, hash,
/// and lazily cached pre-encoded VLQ/JSON fragment for fast bundle splicing.
///
/// Avoids JSON serialization and VLQ re-decoding between compilation, graph
/// retention, normalization, linking, and bundle emission; JSON is only
/// produced once at the final output boundary.
#[derive(Debug, Clone)]
pub struct SharedSourceMap {
    inner: Arc<SharedSourceMapInner>,
    hash: u64,
}

impl Default for SharedSourceMap {
    fn default() -> Self {
        static EMPTY: OnceLock<SharedSourceMap> = OnceLock::new();
        EMPTY
            .get_or_init(|| Self::from_sourcemap(SourceMap::default()))
            .clone()
    }
}

impl SharedSourceMap {
    pub fn from_sourcemap(map: SourceMap<'static>) -> Self {
        let hash = hash_sourcemap(&map);
        Self {
            inner: Arc::new(SharedSourceMapInner {
                map,
                pre_encoded: OnceLock::new(),
            }),
            hash,
        }
    }

    pub fn from_json_string(json: &str) -> Result<Self, BundleError> {
        let map = SourceMap::from_json_string(json)
            .map_err(|e| BundleError::other(e.to_string()))?
            .into_owned();
        Ok(Self::from_sourcemap(map))
    }

    pub fn as_sourcemap(&self) -> &SourceMap<'static> {
        &self.inner.map
    }

    pub fn to_json_string(&self) -> String {
        self.inner.map.to_json_string()
    }

    /// Roughly the memory the map keeps alive.
    pub(crate) fn payload_bytes(&self) -> usize {
        let map = &self.inner.map;
        let contents: usize = map.get_source_contents().flatten().map(str::len).sum();
        contents + map.get_tokens().len() * size_of::<oxc_sourcemap::Token>()
    }

    pub fn is_empty(&self) -> bool {
        self.inner.map.get_tokens().next().is_none()
            && self.inner.map.get_sources().next().is_none()
            && self.inner.map.get_file().is_none()
            && self.inner.map.get_source_root().is_none()
    }

    /// Pre-compute the VLQ + JSON-escaped fragment (called inside per-module
    /// linking so parallel link workers also parallelize map encoding).
    pub(crate) fn warm_pre_encoded(&self) {
        let _ = self.pre_encoded();
    }

    pub(crate) fn pre_encoded(&self) -> Option<&PreEncodedMap> {
        self.inner
            .pre_encoded
            .get_or_init(|| PreEncodedMap::from_sourcemap(&self.inner.map))
            .as_ref()
    }
}

impl PartialEq for SharedSourceMap {
    fn eq(&self, other: &Self) -> bool {
        if Arc::ptr_eq(&self.inner, &other.inner) {
            return true;
        }
        if self.hash != other.hash {
            return false;
        }
        same_sourcemap(&self.inner.map, &other.inner.map)
    }
}

impl Eq for SharedSourceMap {}

impl Hash for SharedSourceMap {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.hash.hash(state);
    }
}

/// Fast deterministic 64-bit mixer (FxHash-style) to avoid extra dependencies.
struct FastHash(u64);

impl FastHash {
    const K: u64 = 0x517c_c1b7_2722_0a95;

    #[inline]
    fn write_u64(&mut self, value: u64) {
        self.0 = (self.0.rotate_left(5) ^ value).wrapping_mul(Self::K);
    }

    #[inline]
    fn write_bytes(&mut self, bytes: &[u8]) {
        self.write_u64(bytes.len() as u64);
        let (chunks, rem) = bytes.as_chunks::<8>();
        for &chunk in chunks {
            self.write_u64(u64::from_le_bytes(chunk));
        }
        if !rem.is_empty() {
            let mut tail = [0u8; 8];
            tail[..rem.len()].copy_from_slice(rem);
            self.write_u64(u64::from_le_bytes(tail));
        }
    }

    #[inline]
    fn write_opt_str(&mut self, value: Option<&str>) {
        match value {
            Some(s) => {
                self.write_u64(1);
                self.write_bytes(s.as_bytes());
            }
            None => self.write_u64(0),
        }
    }
}

fn hash_sourcemap(map: &SourceMap<'_>) -> u64 {
    let mut h = FastHash(0);
    h.write_opt_str(map.get_file());
    h.write_opt_str(map.get_source_root());
    h.write_opt_str(map.get_debug_id());
    if let Some(ignore) = map.get_ignore_list() {
        h.write_u64(ignore.len() as u64);
        for &id in ignore {
            h.write_u64(u64::from(id));
        }
    } else {
        h.write_u64(u64::MAX);
    }
    let mut count = 0u64;
    for source in map.get_sources() {
        h.write_opt_str(source);
        count += 1;
    }
    h.write_u64(count);
    count = 0;
    for content in map.get_source_contents() {
        h.write_opt_str(content);
        count += 1;
    }
    h.write_u64(count);
    count = 0;
    for name in map.get_names() {
        h.write_bytes(name.as_bytes());
        count += 1;
    }
    h.write_u64(count);
    count = 0;
    for token in map.get_tokens() {
        let a = (u64::from(token.get_dst_line()) << 32) | u64::from(token.get_dst_col());
        let b = (u64::from(token.get_src_line()) << 32) | u64::from(token.get_src_col());
        let c = (u64::from(token.get_source_id().unwrap_or(u32::MAX)) << 32)
            | u64::from(token.get_name_id().unwrap_or(u32::MAX));
        h.write_u64(a);
        h.write_u64(b);
        h.write_u64(c);
        count += 1;
    }
    h.write_u64(count);
    h.0
}

fn same_sourcemap(a: &SourceMap<'_>, b: &SourceMap<'_>) -> bool {
    a.get_file() == b.get_file()
        && a.get_source_root() == b.get_source_root()
        && a.get_debug_id() == b.get_debug_id()
        && a.get_ignore_list() == b.get_ignore_list()
        && a.get_sources().eq(b.get_sources())
        && a.get_source_contents().eq(b.get_source_contents())
        && a.get_names().eq(b.get_names())
        && a.get_tokens().eq(b.get_tokens())
}

pub(super) fn compose(outer: &SourceMap<'_>, inner: &SourceMap<'_>) -> SourceMap<'static> {
    let mut cursor = inner.lookup_cursor();
    let mut builder = SourceMapBuilder::default();
    let sources: Vec<_> = inner
        .get_sources()
        .zip(inner.get_source_contents())
        .map(|(source, content)| {
            builder.add_source_and_content(source.unwrap_or(""), content.unwrap_or(""))
        })
        .collect();
    for token in outer.get_tokens() {
        if token.get_source_id().is_none() {
            continue;
        }
        if let Some(original) = cursor.lookup_token(token.get_src_line(), token.get_src_col()) {
            builder.add_token(
                token.get_dst_line(),
                token.get_dst_col(),
                original.get_src_line(),
                original.get_src_col(),
                original.get_source_id().map(|id| sources[id as usize]),
                None,
            );
        }
    }
    // Own the strings before the borrowed input maps leave this call.
    builder.into_sourcemap().into_owned()
}

/// Pre-encoded Source Map v3 fragment for one linked module.
///
/// Splicing `N` modules into a standard flat Source Map v3 JSON string copies
/// `sources_json`, `sources_content_json`, and `mappings` verbatim while only
/// re-encoding each module's first mapped VLQ segment to bridge the running
/// `(source_id, src_line, src_col)` state from the previous module.
#[derive(Debug)]
pub(crate) struct PreEncodedMap {
    sources_count: u32,
    sources_json: Box<[String]>,
    sources_content_json: Box<[String]>,
    has_any_source_content: bool,
    mappings: String,
    mapping_lines: u32,
    splice: Option<SpliceBridge>,
}

#[derive(Debug, Clone, Copy)]
struct SpliceBridge {
    first_start: usize,
    first_end: usize,
    first_dst_col_delta: i64,
    first_source_id: u32,
    first_src_line: u32,
    first_src_col: u32,
    last_source_id: u32,
    last_src_line: u32,
    last_src_col: u32,
}

const B64_CHARS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

#[inline]
fn encode_vlq(value: i64, out: &mut String) {
    let mut vlq: u64 = if value < 0 {
        ((-value as u64) << 1) | 1
    } else {
        (value as u64) << 1
    };
    loop {
        let mut digit = (vlq & 0x1f) as usize;
        vlq >>= 5;
        if vlq > 0 {
            digit |= 0x20;
        }
        out.push(B64_CHARS[digit] as char);
        if vlq == 0 {
            break;
        }
    }
}

impl PreEncodedMap {
    fn from_sourcemap(map: &SourceMap<'_>) -> Option<Self> {
        // Fast splice handles the standard nameless composed map; modules with
        // names, ignore lists, or scopes fall back to ConcatSourceMapBuilder.
        if map.get_names().next().is_some() || map.get_ignore_list().is_some() {
            return None;
        }
        let sources_json: Vec<String> = map
            .get_sources()
            .map(|src| match src {
                Some(s) => serde_json::to_string(s).unwrap(),
                None => "null".to_owned(),
            })
            .collect();
        let mut has_any_source_content = false;
        let sources_content_json: Vec<String> = map
            .get_source_contents()
            .map(|content| match content {
                Some(c) => {
                    has_any_source_content = true;
                    serde_json::to_string(c).unwrap()
                }
                None => "null".to_owned(),
            })
            .collect();
        let sources_count = sources_json.len() as u32;
        if sources_content_json.len() != sources_json.len() {
            return None;
        }

        let mut mappings = String::new();
        let mut dst_line = 0u32;
        let mut prev_dst_col = 0i64;
        let mut prev_src_id = 0i64;
        let mut prev_src_line = 0i64;
        let mut prev_src_col = 0i64;
        let mut first_on_line = true;
        let mut splice: Option<SpliceBridge> = None;

        for token in map.get_tokens() {
            let line = token.get_dst_line();
            if line < dst_line {
                return None;
            }
            while dst_line < line {
                mappings.push(';');
                dst_line += 1;
                prev_dst_col = 0;
                first_on_line = true;
            }
            if !first_on_line {
                mappings.push(',');
            }
            first_on_line = false;
            let seg_start = mappings.len();
            let dst_col_delta = i64::from(token.get_dst_col()) - prev_dst_col;
            encode_vlq(dst_col_delta, &mut mappings);
            prev_dst_col = i64::from(token.get_dst_col());

            if let Some(src_id) = token.get_source_id() {
                if token.get_name_id().is_some() {
                    return None;
                }
                let src_line = token.get_src_line();
                let src_col = token.get_src_col();
                encode_vlq(i64::from(src_id) - prev_src_id, &mut mappings);
                encode_vlq(i64::from(src_line) - prev_src_line, &mut mappings);
                encode_vlq(i64::from(src_col) - prev_src_col, &mut mappings);
                let seg_end = mappings.len();
                match &mut splice {
                    None => {
                        splice = Some(SpliceBridge {
                            first_start: seg_start,
                            first_end: seg_end,
                            first_dst_col_delta: dst_col_delta,
                            first_source_id: src_id,
                            first_src_line: src_line,
                            first_src_col: src_col,
                            last_source_id: src_id,
                            last_src_line: src_line,
                            last_src_col: src_col,
                        });
                    }
                    Some(b) => {
                        b.last_source_id = src_id;
                        b.last_src_line = src_line;
                        b.last_src_col = src_col;
                    }
                }
                prev_src_id = i64::from(src_id);
                prev_src_line = i64::from(src_line);
                prev_src_col = i64::from(src_col);
            }
        }

        Some(Self {
            sources_count,
            sources_json: sources_json.into_boxed_slice(),
            sources_content_json: sources_content_json.into_boxed_slice(),
            has_any_source_content,
            mappings,
            mapping_lines: dst_line,
            splice,
        })
    }
}

/// Splice per-module linked maps into a standard Source Map v3 JSON string
/// (matching `ConcatSourceMapBuilder::into_sourcemap().to_json_string()`).
///
/// Copies pre-escaped `sources`/`sourcesContent` and pre-encoded VLQ slices
/// verbatim, only re-encoding each module's first mapped VLQ segment.
pub(crate) fn splice_sourcemap_json(
    file: Option<&str>,
    source_root: &str,
    header_lines: u32,
    segments: &[(u32, &SharedSourceMap)],
) -> String {
    // Verify every segment can use the fast splice path.
    let mut pre_segments: Vec<(u32, &PreEncodedMap)> = Vec::with_capacity(segments.len());
    let mut total_sources_bytes = 0usize;
    let mut total_contents_bytes = 0usize;
    let mut total_mappings_bytes = header_lines as usize;
    let mut has_any_source_content = false;
    let mut can_splice = true;

    for &(line_count, shared) in segments {
        let Some(pre) = shared.pre_encoded() else {
            can_splice = false;
            break;
        };
        if !pre.mappings.is_empty() && pre.mapping_lines >= line_count {
            can_splice = false;
            break;
        }
        has_any_source_content |= pre.has_any_source_content;
        for s in &pre.sources_json {
            total_sources_bytes += s.len() + 1;
        }
        for c in &pre.sources_content_json {
            total_contents_bytes += c.len() + 1;
        }
        total_mappings_bytes += pre.mappings.len() + (line_count as usize) + 16;
        pre_segments.push((line_count, pre));
    }

    if !can_splice {
        let mut builder = ConcatSourceMapBuilder::default();
        let mut line = header_lines;
        for &(line_count, shared) in segments {
            builder.add_sourcemap(shared.as_sourcemap(), line);
            line += line_count;
        }
        let mut parts = builder.into_sourcemap().into_parts();
        parts.file = file.map(|name| name.to_owned().into());
        parts.source_root = Some(source_root.to_owned().into());
        return SourceMap::from_parts(parts).to_json_string();
    }

    let capacity = 128
        + file.map_or(0, |f| f.len() + 16)
        + source_root.len()
        + total_sources_bytes
        + if has_any_source_content {
            total_contents_bytes + 24
        } else {
            0
        }
        + total_mappings_bytes;
    let mut out = String::with_capacity(capacity);

    out.push_str("{\"version\":3,");
    if let Some(file) = file {
        out.push_str("\"file\":");
        out.push_str(&serde_json::to_string(file).unwrap());
        out.push(',');
    }
    out.push_str("\"sourceRoot\":");
    out.push_str(&serde_json::to_string(source_root).unwrap());
    out.push_str(",\"names\":[],\"sources\":[");

    let mut first_source = true;
    for &(_, pre) in &pre_segments {
        for s in &pre.sources_json {
            if !first_source {
                out.push(',');
            }
            first_source = false;
            out.push_str(s);
        }
    }

    if has_any_source_content {
        out.push_str("],\"sourcesContent\":[");
        let mut first_content = true;
        for &(_, pre) in &pre_segments {
            for c in &pre.sources_content_json {
                if !first_content {
                    out.push(',');
                }
                first_content = false;
                out.push_str(c);
            }
        }
    }

    out.push_str("],\"mappings\":\"");
    let mut pending_semis = header_lines;
    let mut source_offset = 0u32;
    let mut prev_src_id = 0i64;
    let mut prev_src_line = 0i64;
    let mut prev_src_col = 0i64;

    for &(line_count, pre) in &pre_segments {
        if pre.mappings.is_empty() {
            pending_semis += line_count;
            source_offset += pre.sources_count;
            continue;
        }
        if pending_semis > 0 {
            out.extend(std::iter::repeat_n(';', pending_semis as usize));
        }
        if let Some(b) = pre.splice {
            out.push_str(&pre.mappings[..b.first_start]);
            encode_vlq(b.first_dst_col_delta, &mut out);
            encode_vlq(
                i64::from(source_offset + b.first_source_id) - prev_src_id,
                &mut out,
            );
            encode_vlq(i64::from(b.first_src_line) - prev_src_line, &mut out);
            encode_vlq(i64::from(b.first_src_col) - prev_src_col, &mut out);
            out.push_str(&pre.mappings[b.first_end..]);
            prev_src_id = i64::from(source_offset + b.last_source_id);
            prev_src_line = i64::from(b.last_src_line);
            prev_src_col = i64::from(b.last_src_col);
        } else {
            out.push_str(&pre.mappings);
        }
        pending_semis = line_count - pre.mapping_lines;
        source_offset += pre.sources_count;
    }

    out.push_str("\"}");
    out
}

#[derive(Clone)]
pub(super) struct Edit {
    pub start: usize,
    pub end: usize,
    pub replacement: String,
}
impl Edit {
    pub fn new(start: u32, end: u32, replacement: impl Into<String>) -> Self {
        Self {
            start: start as usize,
            end: end as usize,
            replacement: replacement.into(),
        }
    }
}

/// Edit a module's code and carry its map to the original source along.
pub(super) fn edit_module(
    code: &str,
    path: &str,
    map: &SharedSourceMap,
    edits: Vec<Edit>,
) -> (String, SharedSourceMap) {
    if edits.is_empty() {
        return (code.to_owned(), map.clone());
    }
    let (code, edited) = edit(code, path, edits, !map.is_empty());
    let map = edited
        .map(|edited| SharedSourceMap::from_sourcemap(compose(&edited, map.as_sourcemap())))
        .unwrap_or_default();
    (code, map)
}

/// Apply nonoverlapping span edits and map emitted token boundaries to the input.
/// Removed module syntax wins over contained identifier edits.
pub(super) fn edit(
    source: &str,
    path: &str,
    mut edits: Vec<Edit>,
    mapped: bool,
) -> (String, Option<SourceMap<'static>>) {
    // Emit insertions at a replacement's opening boundary before it consumes the span.
    edits.order_by_key(|e| (e.start, e.start != e.end, std::cmp::Reverse(e.end)));
    if !mapped {
        let mut code = String::with_capacity(source.len());
        let mut cursor = 0;
        for edit in edits {
            if edit.start >= cursor {
                code.push_str(&source[cursor..edit.start]);
                code.push_str(&edit.replacement);
                cursor = edit.end;
            }
        }
        code.push_str(&source[cursor..]);
        return (code, None);
    }
    let mut builder = SourceMapBuilder::default();
    let id = builder.add_source_and_content(path, source);
    let mut code = String::new();
    let mut dst = (0u32, 0u32);
    let mut src = (0u32, 0u32);
    let mut cursor = 0;
    for e in edits {
        if e.start < cursor {
            continue;
        }
        append(
            &source[cursor..e.start],
            &mut code,
            &mut dst,
            &mut src,
            &mut builder,
            id,
            false,
        );
        let mut replacement_origin = src;
        append(
            &e.replacement,
            &mut code,
            &mut dst,
            &mut replacement_origin,
            &mut builder,
            id,
            true,
        );
        advance(&source[e.start..e.end], &mut src);
        cursor = e.end;
    }
    append(
        &source[cursor..],
        &mut code,
        &mut dst,
        &mut src,
        &mut builder,
        id,
        false,
    );
    (code, Some(builder.into_sourcemap().into_owned()))
}
fn advance(text: &str, pos: &mut (u32, u32)) {
    for c in text.chars() {
        if c == '\n' {
            pos.0 += 1;
            pos.1 = 0;
        } else {
            pos.1 += c.len_utf16() as u32;
        }
    }
}
fn append(
    text: &str,
    code: &mut String,
    dst: &mut (u32, u32),
    src: &mut (u32, u32),
    builder: &mut SourceMapBuilder<'_>,
    id: u32,
    synthetic: bool,
) {
    let mut in_word = false;
    for c in text.chars() {
        let word = c.is_alphanumeric() || c == '_' || c == '$';
        if !c.is_whitespace() && (!word || !in_word) {
            builder.add_token(dst.0, dst.1, src.0, src.1, Some(id), None);
        }
        code.push(c);
        if c == '\n' {
            dst.0 += 1;
            dst.1 = 0;
        } else {
            dst.1 += c.len_utf16() as u32;
        }
        if !synthetic {
            if c == '\n' {
                src.0 += 1;
                src.1 = 0;
            } else {
                src.1 += c.len_utf16() as u32;
            }
        }
        in_word = word;
    }
}
