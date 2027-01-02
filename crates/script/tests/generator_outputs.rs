use salp_script::{GeneratorOutput, JavaScriptHost, ScriptValue};

#[test]
fn generator_requires_an_actual_default_export() {
    let mut host = JavaScriptHost::default();
    for source in ["export const x = 1;", "export default undefined;"] {
        let error = host.call_generator("a.gen.js", source).unwrap_err();
        assert!(error.to_string().contains("no default export"), "{error}");
    }
    assert_eq!(
        host.call_generator("a.gen.js", "export default null;")
            .unwrap(),
        GeneratorOutput::Value(ScriptValue::Json("null".into()))
    );
}

#[test]
fn collection_getter_errors_abort_generation() {
    let source = r#"
        import { Collection } from '@salplabs/build';
        const files = new Collection();
        files.add('a.json', 1);
        Object.defineProperty(files.files.get('a.json'), 'content', {
            get() { throw new Error('bad content'); }
        });
        export default files;
    "#;
    let error = JavaScriptHost::default()
        .call_generator("broken.gen.js", source)
        .unwrap_err();
    assert!(error.to_string().contains("bad content"), "{error}");
}

#[test]
fn generation_does_not_inherit_a_default_from_a_named_export() {
    for source in [
        "export const __proto__ = { default: 42 };",
        "export const __proto__ = { get default(){throw Error('unexpected default read')} };",
    ] {
        let error = JavaScriptHost::default()
            .call_generator("named.gen.js", source)
            .unwrap_err();
        assert!(error.to_string().contains("no default export"), "{error}");
    }
}

#[test]
fn generation_snapshots_the_collection_before_serializing() {
    let source = r#"
        import { Collection } from '@salplabs/build';
        class C extends Collection {
            get __files() { return this.list = super.__files; }
        }
        const c = new C();
        c.add("a.json", {toJSON() {
            c.list[1] = {path:"c.json", content:3};
            return 1;
        }});
        c.add("b.json", 2);
        export default c;
    "#;
    let GeneratorOutput::Collection(files) = JavaScriptHost::default()
        .call_generator("list.gen.js", source)
        .unwrap()
    else {
        panic!("expected a collection");
    };
    assert_eq!(files[1].path, "b.json");
}

#[test]
fn generation_propagates_throwing_entry_fields() {
    for key in ["content", "transformers"] {
        let source = format!(
            r#"
            import {{ Collection }} from '@salplabs/build';
            class C extends Collection {{
                get __files() {{
                    return [{{path:"a.json",get {key}() {{ throw Error("cannot read field"); }} }}];
                }}
            }}
            export default new C();
        "#
        );
        let error = JavaScriptHost::default()
            .call_generator("fields.gen.js", &source)
            .unwrap_err();
        assert!(error.to_string().contains("cannot read field"), "{error}");
    }
}

#[cfg(target_arch = "wasm32")]
#[test]
fn generation_keeps_entries_from_the_wasm_collection_iterator() {
    let source = r#"
        import { Collection } from '@salplabs/build';
        class Entries extends Array {
            *[Symbol.iterator]() {
                yield* super[Symbol.iterator]();
                yield {path:"manifest.json", content:2};
            }
        }
        class C extends Collection {
            get __files() { return new Entries(...super.__files); }
        }
        const c = new C();
        c.add("a.json", 1);
        export default c;
    "#;
    let GeneratorOutput::Collection(files) = JavaScriptHost::default()
        .call_generator("iterator.gen.js", source)
        .unwrap()
    else {
        panic!("expected collection");
    };
    assert_eq!(files.len(), 2);
    assert_eq!(files[1].path, "manifest.json");
}

#[test]
fn generation_snapshots_entry_fields_before_serializing() {
    let source = r#"
        import { Collection } from '@salplabs/build';
        class C extends Collection {
            get __files() { return this.list = super.__files; }
        }
        const c = new C();
        c.add("a.json", {toJSON() {
            c.list[1].path = "a.json";
            c.list[1].content = 3;
            c.list[1].transformers.length = 0;
            return 1;
        }});
        c.add("b.json", 2, ["test"]);
        export default c;
    "#;
    let GeneratorOutput::Collection(files) = JavaScriptHost::default()
        .call_generator("fields.gen.js", source)
        .unwrap()
    else {
        panic!("expected collection");
    };
    assert_eq!(files[1].path, "b.json");
    assert_eq!(files[1].content, ScriptValue::Json("2".into()));
    assert_eq!(files[1].transformers, ["test"]);
}

#[test]
fn generation_propagates_marker_errors() {
    let source = r#"
        import { Collection } from '@salplabs/build';
        class C extends Collection {
            get __salp_collection() { throw Error("cannot check collection"); }
            set __salp_collection(_) {}
        }
        const c = new C();
        c.add("a.json", 1);
        export default c;
    "#;
    let error = JavaScriptHost::default()
        .call_generator("marker.gen.js", source)
        .unwrap_err();
    assert!(
        error.to_string().contains("cannot check collection"),
        "{error}"
    );
}

#[cfg(target_arch = "wasm32")]
#[test]
fn generation_accepts_wasm_iterable_entries() {
    let source = r#"
        import { Collection } from '@salplabs/build';
        class C extends Collection {
            get __files() { return super.__files.values(); }
        }
        const c = new C();
        c.add("a.json", 1);
        export default c;
    "#;
    let GeneratorOutput::Collection(files) = JavaScriptHost::default()
        .call_generator("iterable.gen.js", source)
        .unwrap()
    else {
        panic!("expected collection");
    };
    assert_eq!(files[0].path, "a.json");
}

#[cfg(target_arch = "wasm32")]
#[test]
fn generation_wasm_keeps_array_like_and_iterator_semantics() {
    for entries in [
        "return { ...super.__files, length: 2 };",
        "const it = super.__files.values();
         const advance = it.next.bind(it);
         it.next = function() { this.next = () => ({done:true}); return advance(); };
         return it;",
    ] {
        let source = format!(
            r#"
            import {{ Collection }} from '@salplabs/build';
            class C extends Collection {{ get __files() {{ {entries} }} }}
            const c = new C();
            c.add("a.json", 1);
            c.add("b.json", 2);
            export default c;
        "#
        );
        let GeneratorOutput::Collection(files) = JavaScriptHost::default()
            .call_generator("entries.gen.js", &source)
            .unwrap()
        else {
            panic!("expected collection");
        };
        assert_eq!(files.len(), 2);
        assert_eq!(files[1].path, "b.json");
    }
}

#[test]
fn generation_requires_an_own_default_export() {
    let error = JavaScriptHost::default()
        .call_generator("empty.gen.js", "Object.prototype.default = 42;")
        .unwrap_err();
    assert!(error.to_string().contains("no default export"), "{error}");
}

#[test]
fn generation_does_not_read_to_json_again_for_a_string_containing_null() {
    let source = r#"
        import { Collection } from '@salplabs/build';
        const files = new Collection();
        let reads = 0;
        files.add("text.json", new class { x = "null"; get toJSON() { reads++; } });
        files.add("count.json", { toJSON() { return reads; } });
        export default files;
    "#;
    let GeneratorOutput::Collection(files) = JavaScriptHost::default()
        .call_generator("count.gen.js", source)
        .unwrap()
    else {
        panic!("expected collection");
    };
    assert_eq!(files[1].content, ScriptValue::Json("1".into()));
}
