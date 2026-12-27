use salp_language_analysis::parse_lang;

// Entry values, all ranges, comment ranges and diagnostic codes/spans captured
// before replacing the owned parser. Includes Unicode, CRLF, BOM and recovery.
#[test]
fn parser_snapshot() {
    let mut sources = vec!["\u{feff}key=Value\r\n".to_owned(), "\u{feff}".into(), "bad line\n =value\ntile.a=One\ntile.a=Two\nbad key=x\n".into(), "## header\r\nkey=  😀 = #literal  \t### translator\r\nurl=https://example.test/#anchor\nempty=\t# note\n".into()];
    for key in ["", "key", " spaced ", "a\u{a0}b", "😀", "\u{feff}"] {
        for value in ["", "one=two", "#hash", "\t# note", " 😀 "] {
            for newline in ["", "\n", "\r", "\r\n"] {
                sources.push(format!("{key}={value}{newline}{key}=second{newline}"));
            }
        }
    }
    let mut hash = 0xcbf29ce484222325u64;
    let mut record = |text: &str| {
        for byte in text.bytes() {
            hash = (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3);
        }
    };
    for source in &sources {
        record(source);
        let doc = parse_lang(source);
        for entry in doc.entries() {
            record(&format!("{entry:?}\n"));
        }
        for comment in doc.trivia().comments() {
            record(&format!("{:?}\n", comment.span.range()));
        }
        for issue in doc.issues() {
            record(&format!("{}@{:?}\n", issue.code(), issue.span.range()));
        }
    }
    println!("Lang sources={} hash={hash:#x}", sources.len());
    assert_eq!((sources.len(), hash), (124, 0xe44d34f1b4b8c453));
}
