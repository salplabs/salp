use super::common::*;

#[test]
fn framed_messages_round_trip() {
    let payload = json!({ "jsonrpc": "2.0", "method": "initialized" });
    let mut output = Vec::new();
    write_message(&mut output, &payload).unwrap();
    let decoded = read_message(&mut Cursor::new(output)).unwrap();
    assert_eq!(decoded, Some(payload));
}
