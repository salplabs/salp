import { dependency, omitDependency, omitFile, passthrough, setTransformers } from '@salplabs/build';
export function load(path, source) {
    if (path.endsWith('/hidden.stage')) {
        passthrough();
        omitFile();
        return;
    }
    setTransformers(['@mix(./input.alias,./hidden.stage)']);
    return source;
}
export function resolve(path, argument) {
    if (argument.endsWith('.alias')) return argument.replace(/\.alias$/, '.txt');
}
export function apply(path, content, [argument]) {
    const bytes = dependency(argument);
    if (!(bytes instanceof Uint8Array)) throw new Error('missing dependency');
    const hidden = dependency('BP/hidden.stage');
    if (!(hidden instanceof Uint8Array) || hidden.length !== 2 || hidden[0] !== 255 || hidden[1] !== 0)
        throw new Error('missing hidden input');
    if (content === 'bad omit') {
        omitDependency('BP/undeclared.txt');
        return;
    }
    omitDependency(argument);
    if (typeof content === 'string') return content + String.fromCharCode(...bytes);
    return new Uint8Array([...content, ...bytes]);
}
export function encode(path, content, mode) {
    if (path.endsWith('/encoded.stage')) {
        return new Uint8Array([255, mode === 'production' ? 2 : 1, ...content]);
    }
}
