// The glob dialect of picomatch, which Dash matches files and JSON paths with:
// `*` stays within a segment, `**` spans segments, and neither matches a
// leading dot.
const __salp_bundle_m2_1 = "(?!\\.)(?=.)";
const __salp_bundle_m2_5 = "(?:(?!(?:/|^)\\.).)*?";
const __salp_bundle_m2_3 = new Map();
function __salp_bundle_m2_4(glob) {
	let source = "";
	let index = 0;
	const groups = [];
	const atSegmentStart = () => index === 0 || glob[index - 1] === "/";
	while (index < glob.length) {
		const char = glob[index];
		const next = glob[index + 1];
		if (next === "(" && "@+*?!".includes(char)) {
			groups.push(char === "!" ? ")$)[^/]*?)" : char === "@" ? ")" : ")" + char);
			source += char === "!" ? "(?:(?!(?:" : "(?:";
			index += 2;
		} else if (char === "*" && next === "*" && atSegmentStart()) {
			let end = index;
			while (glob[end] === "*") end++;
			if (glob[end] === "/") {
				source += `(?:${__salp_bundle_m2_5}/|)`;
				index = end + 1;
			} else if (end === glob.length) {
				// `a/**` also matches `a`.
				source = source.endsWith("/") ? source.slice(0, -1) + `(?:/(?!\\.)${__salp_bundle_m2_5}|$)` : source + `(?!\\.)${__salp_bundle_m2_5}`;
				index = end;
			} else {
				source += `${__salp_bundle_m2_1}[^/]*?`;
				index = end;
			}
		} else if (char === "*") {
			const start = atSegmentStart();
			while (glob[index] === "*") index++;
			source += (start ? __salp_bundle_m2_1 : "") + "[^/]*?";
		} else if (char === "?") {
			source += (atSegmentStart() ? "(?!\\.)" : "") + "[^/]";
			index++;
		} else if (char === "[" && glob.indexOf("]", index + 2) !== -1) {
			const end = glob.indexOf("]", index + 2);
			source += "[" + glob.slice(index + 1, end).replaceAll("\\", "\\\\") + "]";
			index = end + 1;
		} else if (char === "{" && /^\{[^{}]*,[^{}]*\}/.test(glob.slice(index))) {
			groups.push("}");
			source += "(?:";
			index++;
		} else if (char === "(" && glob.indexOf(")", index) !== -1) {
			groups.push(")");
			source += "(?:";
			index++;
		} else if (groups.length > 0 && char === (groups[groups.length - 1] === "}" ? "}" : ")")) {
			const close = groups.pop();
			source += close === "}" ? ")" : close;
			index++;
		} else if (groups.length > 0 && (char === "|" || char === "," && groups.includes("}"))) {
			source += "|";
			index++;
		} else {
			if (char === "\\" && next !== undefined) index++;
			source += glob[index].replace(/[\\^$.*+?()[\]{}|]/, "\\$&");
			index++;
		}
	}
	return source;
}
/** Compile `glob` once; every later use shares the result. */
function __salp_bundle_m2_0(glob) {
	let matches = __salp_bundle_m2_3.get(glob);
	if (!matches) {
		const negated = glob[0] === "!" && glob[1] !== "(";
		const expression = new RegExp(`^(?:${__salp_bundle_m2_4(negated ? glob.slice(1) : glob)})$`);
		matches = (path) => path === glob || expression.test(path) !== negated;
		__salp_bundle_m2_3.set(glob, matches);
	}
	return matches;
}
function __salp_bundle_m2_6(path, glob) {
	return Array.isArray(glob) ? glob.some((one) => __salp_bundle_m2_0(one)(path)) : __salp_bundle_m2_0(glob)(path);
}
function __salp_bundle_m2_2(path) {
	return /[*?{}()[\]!]/.test(path);
}
// Dash's compiler: which files there are, what happens to them, and in which order.
const __salp_bundle_m1_1 = [
	"buildStart",
	"include",
	"ignore",
	"transformPath",
	"read",
	"load",
	"registerAliases",
	"require",
	"transform",
	"finalizeBuild",
	"buildEnd"
];
class __salp_bundle_m1_3 {
	path;
	virtual;
	files;
	/** Where the file lands in its pack, or `null` if it is omitted. */
	output;
	done = false;
	data;
	requires = new Set();
	aliases = new Set();
	metadata = new Map();
	ignoredBy = new Set();
	file;
	constructor(path, virtual, files) {
		this.path = path;
		this.virtual = virtual;
		this.files = files;
		this.output = path;
	}
	get handle() {
		if (this.virtual) return;
		return { getFile: () => this.file ??= this.files.readFile(this.path).catch(() => null) };
	}
	reset() {
		this.done = false;
		this.data = null;
		this.file = undefined;
		this.requires.clear();
		this.aliases.clear();
	}
}
function __salp_bundle_m1_7(data) {
	return typeof data === "string" || data instanceof Blob || data instanceof ArrayBuffer || ArrayBuffer.isView(data);
}
function __salp_bundle_m1_0(value) {
	return value === undefined || value === null ? [] : Array.isArray(value) ? value : [value];
}
/** Files and hooks are many and most answer at once, so waiting is the exception. */
function __salp_bundle_m1_2(value) {
	return typeof value?.then === "function";
}
class __salp_bundle_m1_4 {
	request;
	project;
	compiled;
	log;
	hooks = new Map();
	files = new Map();
	aliases = new Map();
	globs = new Map();
	constructor(request, project, compiled, log) {
		this.request = request;
		this.project = project;
		this.compiled = compiled;
		this.log = log;
	}
	use(id, plugin) {
		const named = {
			id,
			plugin
		};
		for (const hook of __salp_bundle_m1_1) {
			if (typeof plugin[hook] !== "function") continue;
			const plugins = this.hooks.get(hook);
			if (plugins) plugins.push(named);
			else this.hooks.set(hook, [named]);
		}
	}
	/** The plugins with `hook`, without those that ignore `file`. */
	having(hook, file) {
		const plugins = this.hooks.get(hook) ?? [];
		return file?.ignoredBy.size ? plugins.filter((named) => !file.ignoredBy.has(named)) : plugins;
	}
	async build() {
		for (const named of this.having("buildStart")) await this.run(named, "buildStart");
		const included = [];
		for (const named of this.having("include")) {
			included.push(...__salp_bundle_m1_0(await this.run(named, "include")));
		}
		for (const file of included) {
			if (Array.isArray(file)) this.add(file[0], !!file[1]?.isVirtual);
		}
		for (const path of this.request.files) this.add(path);
		for (const path of included) if (typeof path === "string") this.add(path);
		await this.compile([...this.files.values()]);
		for (const named of this.having("buildEnd")) await this.run(named, "buildEnd");
	}
	/** What plugins can ask about the build. */
	services() {
		const known = (path) => {
			const file = this.get(path);
			if (!file) throw new Error(`${path} is not part of the build`);
			return file;
		};
		return {
			compileFiles: async (paths, virtual = true) => {
				const files = paths.map((path) => this.add(path, virtual));
				for (const file of files) {
					for (const alias of file.aliases) {
						if (this.aliases.get(alias) === file) this.aliases.delete(alias);
					}
					file.reset();
				}
				await this.compile(files);
			},
			getAliases: (path) => [...this.get(path)?.aliases ?? []],
			getAliasesWhere: (keep) => [...this.aliases.keys()].filter(keep),
			getFileMetadata: (path) => {
				// File-local metadata belongs to the exact path even if another
				// file has registered that path as an alias.
				const { metadata } = this.files.get(path) ?? known(path);
				return {
					get: (key) => metadata.get(key),
					set: (key, value) => void metadata.set(key, value),
					delete: (key) => void metadata.delete(key)
				};
			},
			addFileDependencies: (path, paths, clear = false) => {
				const file = known(path);
				if (clear) file.requires = new Set();
				for (const required of paths) file.requires.add(required);
			},
			getOutputPath: async (path) => await this.outputPath(path) ?? undefined,
			unlinkOutputFiles: async (paths) => {
				for (const path of paths) {
					const output = await this.outputPath(path);
					if (output) await this.compiled.unlink(output);
				}
			}
		};
	}
	get(id) {
		return this.aliases.get(id) ?? this.files.get(id);
	}
	add(path, virtual = false) {
		let file = this.files.get(path);
		if (!file) {
			file = new __salp_bundle_m1_3(path, virtual, this.project);
			this.files.set(path, file);
			this.globs.clear();
		}
		return file;
	}
	/** The files an alias, a path or a glob names. */
	query(id) {
		const file = this.get(id);
		if (file) return [file];
		if (!__salp_bundle_m2_2(id)) return [];
		let files = this.globs.get(id);
		if (!files) {
			files = [...this.files.values()].filter(({ path }) => __salp_bundle_m2_6(path, id));
			this.globs.set(id, files);
		}
		return files;
	}
	/** One hook of one plugin. Dash carries on without the result if it throws. */
	run({ id, plugin }, hook, ...args) {
		const failed = (error) => {
			const file = typeof args[0] === "string" ? ` for ${args[0]}` : "";
			this.log.error(`plugin "${id}" failed in "${hook}"${file}: ${error}`);
		};
		try {
			const result = plugin[hook](...args);
			return __salp_bundle_m1_2(result) ? result.then(undefined, failed) : result;
		} catch (error) {
			failed(error);
		}
	}
	async outputPath(path) {
		for (const named of this.having("transformPath", this.files.get(path))) {
			let next = this.run(named, "transformPath", path);
			if (__salp_bundle_m1_2(next)) next = await next;
			if (next === null) return null;
			if (next !== undefined) path = next;
		}
		return path;
	}
	async compile(files) {
		await Promise.all(files.map((file) => file.done || this.load(file)));
		// Requirements may name aliases, which only exist once everything loaded.
		for (const file of files) {
			for (const named of this.having("require", file)) {
				let requires = this.run(named, "require", file.path, file.data);
				if (__salp_bundle_m1_2(requires)) requires = await requires;
				for (const id of __salp_bundle_m1_0(requires)) file.requires.add(id);
			}
		}
		for (const file of this.inOrder(files)) {
			if (!file.done) await this.transform(file);
		}
	}
	async load(file) {
		const { path } = file;
		file.ignoredBy.clear();
		for (const named of this.having("ignore")) {
			let ignored = this.run(named, "ignore", path);
			if (__salp_bundle_m1_2(ignored)) ignored = await ignored;
			if (ignored) file.ignoredBy.add(named);
		}
		file.output = await this.outputPath(path);
		for (const named of this.having("read", file)) {
			file.data = await this.run(named, "read", path, file.handle);
			if (file.data !== undefined && file.data !== null) break;
		}
		if (file.data === undefined || file.data === null) {
			file.done = true;
			if (!file.virtual && this.isWritten(file)) this.compiled.copy(path, file.output);
			return;
		}
		let data = file.data;
		for (const named of this.having("load", file)) {
			const loaded = await this.run(named, "load", path, data);
			if (loaded !== undefined) data = loaded;
		}
		file.data = data ?? file.data;
		for (const named of this.having("registerAliases", file)) {
			const aliases = __salp_bundle_m1_0(await this.run(named, "registerAliases", path, file.data));
			for (const alias of aliases) {
				file.aliases.add(alias);
				this.aliases.set(alias, file);
			}
		}
	}
	/** A file outside the packs that no plugin moves into one is only an input. */
	isWritten({ path, output }) {
		return output !== null && (output !== path || this.compiled.accepts(path));
	}
	/** Every file after the files it requires. */
	inOrder(files) {
		const ordered = new Set();
		const open = new Set();
		const visit = (file) => {
			open.add(file);
			for (const id of file.requires) {
				for (const required of this.query(id)) {
					if (ordered.has(required)) continue;
					if (!open.has(required)) visit(required);
					else if (required !== file) {
						this.log.error(`${file.path} and ${required.path} require each other`);
					}
				}
			}
			open.delete(file);
			ordered.add(file);
		};
		for (const file of files) if (!file.done && !ordered.has(file)) visit(file);
		return ordered;
	}
	async transform(file) {
		const { path } = file;
		const dependencies = {};
		for (const id of file.requires) {
			for (const required of this.query(id)) {
				dependencies[required.path] = required.data;
				for (const alias of required.aliases) dependencies[alias] = required.data;
			}
		}
		let data = file.data;
		for (const named of this.having("transform", file)) {
			const next = await this.run(named, "transform", path, data, dependencies);
			if (next !== undefined) data = next;
		}
		file.data = data ?? file.data;
		let content;
		for (const named of this.having("finalizeBuild", file)) {
			content = await this.run(named, "finalizeBuild", path, file.data);
			if (content !== undefined) break;
		}
		if (content === undefined) content = file.data;
		file.done = true;
		if (content === undefined || content === null || !this.isWritten(file)) return;
		const text = __salp_bundle_m1_7(content) ? content : JSON.stringify(content);
		await this.compiled.compiled(path, file.output, text);
	}
}
/**
* JSON for the host. Its text is Unicode, so half of a surrogate pair, which
* JavaScript strings can hold, becomes U+FFFD.
*/
function __salp_bundle_m4_0(value) {
	return JSON.stringify(value, (_key, item) => typeof item === "string" ? item.toWellFormed() : item);
}
/** Collects what Dash would only log, once per message. */
class __salp_bundle_m4_1 {
	messages = new Set();
	/** Problems that leave the packs unusable, which fail the build. */
	failures = new Set();
	fail(message) {
		this.failures.add(message);
	}
	error = (...values) => {
		this.messages.add(values.map(String).join(" "));
	};
	warn = this.error;
	log = () => {};
	info = () => {};
	debug = () => {};
	time = () => {};
	timeEnd = () => {};
}
// JSON5, which Dash reads every JSON file as. Most files are plain JSON, or
// JSONC (comments and trailing commas), which the host strips in Rust so the
// engine can parse the result natively.
const __salp_bundle_m5_1 = /(?:\s|\/\/[^\n\r\u2028\u2029]*|\/\*[^]*?\*\/)*/y;
const __salp_bundle_m5_3 = /[+-]?(?:0[xX][\da-fA-F]+|Infinity|NaN|(?:(?:0|[1-9]\d*)(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)/y;
const __salp_bundle_m5_4 = /[\p{L}\p{Nl}$_][\p{L}\p{Nl}\p{Mn}\p{Mc}\p{Nd}\p{Pc}$\u200c\u200d]*/uy;
const __salp_bundle_m5_2 = {
	"\"": /[^"\\\n\r]*/y,
	"'": /[^'\\\n\r]*/y
};
const __salp_bundle_m5_8 = {
	b: "\b",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "	",
	v: "\v",
	"0": "\0"
};
let __salp_bundle_m5_0;
/** Use the host to strip comments and trailing commas before `JSON.parse`. */
function __salp_bundle_m5_6(normalize) {
	const previous = __salp_bundle_m5_0;
	__salp_bundle_m5_0 = normalize;
	return previous;
}
function __salp_bundle_m5_5(text) {
	try {
		return JSON.parse(text);
	} catch {}
	if (__salp_bundle_m5_0) {
		try {
			const plain = __salp_bundle_m5_0(text);
			if (plain) return JSON.parse(plain);
		} catch {}
	}
	return new __salp_bundle_m5_7(text).document();
}
class __salp_bundle_m5_7 {
	text;
	at = 0;
	constructor(text) {
		this.text = text;
	}
	document() {
		const value = this.value();
		this.space();
		if (this.at < this.text.length) this.fail();
		return value;
	}
	take(pattern) {
		pattern.lastIndex = this.at;
		const match = pattern.exec(this.text);
		if (!match) return;
		this.at += match[0].length;
		return match[0];
	}
	space() {
		this.take(__salp_bundle_m5_1);
	}
	fail() {
		const before = this.text.slice(0, this.at).split("\n");
		const char = this.text[this.at];
		const found = char === undefined ? "end of file" : `'${char}'`;
		const column = before[before.length - 1].length + 1;
		throw new SyntaxError(`unexpected ${found} at ${before.length}:${column}`);
	}
	/** Whether the next character is `char`, which it then passes. */
	accept(char) {
		this.space();
		if (this.text[this.at] !== char) return false;
		this.at++;
		return true;
	}
	value() {
		if (this.accept("{")) return this.object();
		if (this.accept("[")) return this.array();
		const quote = this.text[this.at];
		if (quote === "\"" || quote === "'") return this.string(quote);
		const number = this.take(__salp_bundle_m5_3);
		if (number !== undefined) {
			const sign = number[0] === "-" ? -1 : 1;
			return sign * Number(number.replace(/^[+-]/, ""));
		}
		const start = this.at;
		const word = this.take(__salp_bundle_m5_4);
		if (word === "true") return true;
		if (word === "false") return false;
		if (word === "null") return null;
		this.at = start;
		this.fail();
	}
	object() {
		const object = {};
		while (!this.accept("}")) {
			const quote = this.text[this.at];
			const key = quote === "\"" || quote === "'" ? this.string(quote) : this.take(__salp_bundle_m5_4);
			if (key === undefined || !this.accept(":")) this.fail();
			object[key] = this.value();
			if (!this.accept(",") && this.text[this.at] !== "}") this.fail();
		}
		return object;
	}
	array() {
		const array = [];
		while (!this.accept("]")) {
			array.push(this.value());
			if (!this.accept(",") && this.text[this.at] !== "]") this.fail();
		}
		return array;
	}
	string(quote) {
		this.at++;
		let value = "";
		for (;;) {
			value += this.take(__salp_bundle_m5_2[quote]);
			const char = this.text[this.at];
			if (char === quote) {
				this.at++;
				return value;
			}
			if (char !== "\\") this.fail();
			const escaped = this.text[this.at + 1];
			const digits = escaped === "u" ? 4 : escaped === "x" ? 2 : 0;
			if (digits > 0) {
				const code = this.text.slice(this.at + 2, this.at + 2 + digits);
				if (code.length < digits || /[^\da-fA-F]/.test(code)) this.fail();
				value += String.fromCharCode(parseInt(code, 16));
			} else if (escaped === undefined) {
				this.fail();
			} else if (!/[\n\r\u2028\u2029]/.test(escaped)) {
				value += __salp_bundle_m5_8[escaped] ?? escaped;
			}
			this.at += 2 + digits;
			if (escaped === "\r" && this.text[this.at] === "\n") this.at++;
		}
	}
}
// Project-relative `/` paths, with the behaviour of the `pathe` functions
// Dash plugins were written against.
function __salp_bundle_m6_0(path) {
	const source = path.replaceAll("\\", "/");
	const absolute = source.startsWith("/");
	const parts = [];
	for (const part of source.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === ".." && parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
		else if (part !== ".." || !absolute) parts.push(part);
	}
	const joined = parts.join("/");
	if (joined === "") return absolute ? "/" : source.endsWith("/") ? "./" : ".";
	return (absolute ? "/" : "") + joined + (source.endsWith("/") ? "/" : "");
}
function __salp_bundle_m6_5(...parts) {
	return __salp_bundle_m6_0(parts.filter((part) => part).join("/"));
}
function __salp_bundle_m6_4(path) {
	const end = path.lastIndexOf("/");
	if (end === -1) return ".";
	return path.slice(0, end) || "/";
}
function __salp_bundle_m6_2(path, extension = "") {
	const name = path.slice(path.lastIndexOf("/") + 1);
	return extension && name.endsWith(extension) ? name.slice(0, -extension.length) : name;
}
function __salp_bundle_m6_3(path) {
	const name = __salp_bundle_m6_2(path);
	const dot = name.lastIndexOf(".");
	return dot > 0 ? name.slice(dot) : "";
}
/** Whether `path` is `directory` or below it. An empty directory is the project. */
function __salp_bundle_m6_1(path, directory) {
	return directory === "" || path === directory || path.startsWith(directory + "/");
}
/** The part of `path` below `directory`, which it is inside of. */
function __salp_bundle_m6_6(path, directory) {
	return directory === "" ? path : path.slice(directory.length + 1);
}
function __salp_bundle_m6_7(from, to) {
	const parts = (path) => __salp_bundle_m6_0(path).split("/").filter((part) => part && part !== ".");
	const source = parts(from);
	const target = parts(to);
	let shared = 0;
	while (shared < source.length && source[shared] === target[shared]) shared++;
	return [...source.slice(shared).map(() => ".."), ...target.slice(shared)].join("/");
}
// The two file systems plugins see: the authored project, and the packs
// being compiled. Outputs keep their path in the pack; Salp's profiles decide
// where packs end up.
function __salp_bundle_m3_3(raw) {
	const path = __salp_bundle_m6_0(raw).replace(/\/$/, "");
	if (path.startsWith("/") || path === ".." || path.startsWith("../")) {
		throw new Error(`${raw} is outside the project`);
	}
	return path === "." ? "" : path;
}
class __salp_bundle_m3_10 {
	async mkdir(_path) {}
	async lastModified(_path) {
		return 0;
	}
	watchDirectory() {}
	async allFiles(path) {
		const files = [];
		for (const { name, kind } of await this.readdir(path)) {
			if (kind === "file") files.push(__salp_bundle_m6_5(path, name));
			else files.push(...await this.allFiles(__salp_bundle_m6_5(path, name)));
		}
		return files;
	}
	async directoryHasAnyFile(path) {
		return (await this.readdir(path).catch(() => [])).length > 0;
	}
	async copyFile(from, to, output = this) {
		await output.writeFile(to, await this.readFile(from));
	}
	async writeJson(path, content, beautify = true) {
		await this.writeFile(path, JSON.stringify(content, null, beautify ? "	" : 0));
	}
	async readJson(path) {
		const text = await (await this.readFile(path)).text();
		try {
			return __salp_bundle_m5_5(text);
		} catch (error) {
			throw new Error(`${path} is not valid JSON: ${error.message}`);
		}
	}
}
/** The authored project. Builds never change it. */
class __salp_bundle_m3_11 extends __salp_bundle_m3_10 {
	host;
	waiting = [];
	constructor(host) {
		super();
		this.host = host;
	}
	/** Reads requested together are answered by one request to the host. */
	read(path) {
		return new Promise((resolve, reject) => {
			this.waiting.push({
				path,
				resolve,
				reject
			});
			if (this.waiting.length === 1) void Promise.resolve().then(() => this.flush());
		});
	}
	async flush() {
		const batch = this.waiting;
		this.waiting = [];
		try {
			const values = await this.host.load("read", __salp_bundle_m4_0(batch.map(({ path }) => path)));
			batch.forEach(({ resolve }, index) => resolve(values[index]));
		} catch (error) {
			for (const { reject } of batch) reject(error);
		}
	}
	async readFile(raw) {
		const path = __salp_bundle_m3_3(raw);
		const value = await this.read(path);
		if (value === undefined) throw new Error(`${path} does not exist`);
		return new File([value], __salp_bundle_m6_2(path));
	}
	async readdir(raw) {
		const path = __salp_bundle_m3_3(raw);
		const [entries] = await this.host.load("list", path);
		if (entries === undefined) throw new Error(`${path} is not a folder`);
		return JSON.parse(entries);
	}
	async copyFile(from, to, output = this) {
		if (output instanceof __salp_bundle_m3_7) output.copy(__salp_bundle_m3_3(from), to, true);
		else await super.copyFile(from, to, output);
	}
	async writeFile(path) {
		throw new Error(`a build cannot change ${path}; write to outputFileSystem`);
	}
	async unlink(path) {
		return this.writeFile(path);
	}
}
/** Folders of com.mojang that Dash compiles packs into. */
const __salp_bundle_m3_12 = {
	behaviorPack: "development_behavior_packs",
	resourcePack: "development_resource_packs",
	skinPack: "skin_packs",
	worldTemplate: "minecraftWorlds"
};
async function __salp_bundle_m3_6(value) {
	if (typeof value === "string") return value;
	if (value instanceof Blob) return new Uint8Array(await value.arrayBuffer());
	if (ArrayBuffer.isView(value)) {
		return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	}
	return new Uint8Array(value);
}
/** The compiled packs. */
class __salp_bundle_m3_7 extends __salp_bundle_m3_10 {
	project;
	packs;
	log;
	files = new Map();
	constructor(project, packs, log) {
		super();
		this.project = project;
		this.packs = packs;
		this.log = log;
	}
	/**
	* The pack path a plugin means. Plugins that write their own outputs often
	* spell out where Dash would put a pack: `development_behavior_packs/<name>
	* BP/…`, `builds/dist/<name> BP/…` or `builds/dist/behaviorPack/…`.
	*/
	locate(raw) {
		const path = __salp_bundle_m3_3(raw);
		if (this.packs.some((pack) => __salp_bundle_m6_1(path, pack.root))) return path;
		const [top, ...rest] = path.split("/");
		const [folder, ...file] = top === "builds" ? rest.slice(1) : rest;
		const pack = this.packs.find(({ id, suffixes }) => top === "builds" ? folder === id || suffixes.some((suffix) => folder?.endsWith(` ${suffix}`)) : top === __salp_bundle_m3_12[id] && suffixes.some((suffix) => folder?.endsWith(` ${suffix}`)));
		return pack && __salp_bundle_m6_5(pack.root, ...file);
	}
	/** Whether a build can put a file at `path`. */
	accepts(path) {
		return this.locate(path) !== undefined;
	}
	put(raw, file) {
		const path = this.locate(raw);
		if (path === undefined) this.log.warn(`${raw} is outside the packs and was not written`);
		else this.files.set(path, file);
	}
	copy(source, to, explicitCopy = false) {
		this.put(to, {
			source,
			explicitCopy
		});
	}
	async compiled(source, to, content) {
		this.put(to, {
			source,
			value: await __salp_bundle_m3_6(content)
		});
	}
	async writeFile(path, content) {
		this.put(path, { value: await __salp_bundle_m3_6(content) });
	}
	/** Drop only outputs still owned by the omitted input, even after a rewrite. */
	omitSources(paths) {
		for (const [file, { source, explicitCopy }] of this.files) {
			if (!explicitCopy && source !== undefined && paths.has(source)) this.files.delete(file);
		}
	}
	async unlink(raw) {
		const path = this.locate(raw);
		if (path === undefined) return;
		for (const file of this.files.keys()) {
			if (__salp_bundle_m6_1(file, path)) this.files.delete(file);
		}
	}
	async readFile(raw) {
		const file = this.files.get(this.locate(raw) ?? "");
		if (!file) throw new Error(`${raw} has not been compiled`);
		if (file.value === undefined) return this.project.readFile(file.source);
		return new File([file.value], __salp_bundle_m6_2(raw));
	}
	async readdir(raw) {
		const path = this.locate(raw);
		const entries = new Map();
		for (const file of path === undefined ? [] : this.files.keys()) {
			if (file === path || !__salp_bundle_m6_1(file, path)) continue;
			const [name = "", ...rest] = __salp_bundle_m6_6(file, path).split("/");
			entries.set(name, {
				name,
				kind: rest.length > 0 ? "directory" : "file"
			});
		}
		return [...entries.values()];
	}
	finish(host) {
		return Array.from(this.files, ([path, { source, value }]) => ({
			path,
			source,
			value: value === undefined ? undefined : host.emit(value)
		}));
	}
}
// Edits of parsed JSON that Dash's plugins share.
/** Merge objects key by key, append arrays, and otherwise prefer `next`. */
function __salp_bundle_m7_5(base, next) {
	if (Array.isArray(base)) return base.concat(Array.isArray(next) ? next : [next]);
	if (Array.isArray(next)) return next.concat([base]);
	if (typeof next !== "object") return next;
	const merged = {};
	for (const key in base) {
		merged[key] = next[key] === undefined ? base[key] : __salp_bundle_m7_5(base[key], next[key]);
	}
	for (const key in next) {
		if (base[key] === undefined) merged[key] = next[key];
	}
	return merged;
}
function __salp_bundle_m7_6(value) {
	return JSON.parse(JSON.stringify(value));
}
/** Replace every defined value at `path`, whose keys may be `*`, `*{regex}` or `**`. */
function __salp_bundle_m7_4(path, root, set) {
	const keys = path === "" || path === "/" ? [] : path.split("/");
	const last = keys.pop();
	if (last === undefined) return;
	__salp_bundle_m7_1(keys, 0, root, (current) => {
		if (typeof current !== "object" || current === null) return;
		if (last === "*") {
			for (const key in current) current[key] = set(current[key]);
		} else if (current[last] !== undefined) {
			current[last] = set(current[last]);
		}
	});
}
function __salp_bundle_m7_1(keys, at, current, visit) {
	if (current === undefined) return;
	if (at === keys.length) return visit(current);
	if (typeof current !== "object" || current === null) return;
	const key = keys[at];
	if (key === "**") {
		let rest = at + 1;
		while (keys[rest] === "*") rest++;
		// Collected first: visiting a value may replace what is below it.
		const suffix = keys.slice(rest);
		const paths = __salp_bundle_m7_2(suffix, current);
		if (paths) {
			for (const path of paths) __salp_bundle_m7_1(path, 0, current, visit);
			return;
		}
		for (const path of __salp_bundle_m7_3(suffix, current)) {
			__salp_bundle_m7_1(path.split("/"), 0, current, visit);
		}
	} else if (key.startsWith("*")) {
		const pattern = key.length > 1 ? /\*\{(.+)\}/.exec(key)?.[1] : undefined;
		const filter = pattern === undefined ? undefined : new RegExp(pattern);
		for (const name in current) {
			if (!filter || filter.test(name)) __salp_bundle_m7_1(keys, at + 1, current[name], visit);
		}
	} else {
		__salp_bundle_m7_1(keys, at + 1, current[key], visit);
	}
}
// For ordinary keys, match suffixes directly on the traversal stack. Keep
// paths, not references: an earlier edit may replace a later match's parent.
function __salp_bundle_m7_2(suffix, root) {
	if (suffix.some((key) => key !== "*" && !/^[\w:-][\w:.-]*$/.test(key))) return;
	const path = [];
	const found = [];
	function collect(current) {
		for (const name in current) {
			const value = current[name];
			if (typeof value !== "object") continue;
			// The glob matcher interprets slashes as separators and walk replays
			// leading stars as patterns. Defer those cases before applying edits.
			if (!name || name.startsWith("*") || /[\/\n\r\u2028\u2029]/.test(name)) return false;
			if (value === null || name.startsWith(".")) continue;
			path.push(name);
			const start = path.length - suffix.length;
			if (start >= 0 && suffix.every((key, i) => key === "*" || key === path[start + i])) {
				found.push(path.slice());
			}
			if (!collect(value)) return false;
			path.pop();
		}
		return true;
	}
	return collect(root) ? found : undefined;
}
/** Every path below `root` that ends in `keys`, except to plain values, which hold nothing to set. */
function __salp_bundle_m7_3(keys, root) {
	const matches = __salp_bundle_m2_0(["**", ...keys].join("/"));
	const last = keys[keys.length - 1];
	// Few paths end in a name, and only those are worth matching.
	const end = last !== undefined && /^[\w:.-]+$/.test(last) ? last : "";
	const found = new Set();
	const above = [];
	const collect = (current) => {
		for (const key in current) {
			const value = current[key];
			if (typeof value !== "object") continue;
			above.push(key);
			if (key.endsWith(end)) {
				const path = above.join("/");
				if (matches(path)) found.add(path);
			}
			collect(value);
			above.pop();
		}
	};
	collect(root);
	return found;
}
const __salp_bundle_m9_2 = [
	{
		id: "behaviorPack",
		defaultPackPath: "BP"
	},
	{
		id: "resourcePack",
		defaultPackPath: "RP"
	},
	{
		id: "skinPack",
		defaultPackPath: "SP"
	},
	{
		id: "worldTemplate",
		defaultPackPath: "WT"
	}
];
function __salp_bundle_m9_1(id, packType, scope, fileExtensions = [".json"], rest = {}) {
	const { matcher, ...more } = rest;
	return {
		id,
		detect: {
			packType,
			scope,
			matcher,
			fileExtensions
		},
		...more
	};
}
const __salp_bundle_m9_0 = [".js", ".ts"];
/** In order: the first match decides. */
const __salp_bundle_m9_3 = [
	__salp_bundle_m9_1("aimAssistCategories", "behaviorPack", "aim_assist/categories/"),
	__salp_bundle_m9_1("aimAssistPreset", "behaviorPack", "aim_assist/presets/"),
	__salp_bundle_m9_1("animation", "behaviorPack", "animations/", [".json"], { meta: { commandsUseSlash: true } }),
	__salp_bundle_m9_1("animationController", "behaviorPack", "animation_controllers/", [".json"], { meta: { commandsUseSlash: true } }),
	__salp_bundle_m9_1("atmosphereSettings", "resourcePack", "atmospherics/"),
	__salp_bundle_m9_1("attachable", "resourcePack", "attachables/"),
	__salp_bundle_m9_1("biome", "behaviorPack", "biomes/"),
	__salp_bundle_m9_1("biomesClient", "resourcePack", "biomes_client.json"),
	__salp_bundle_m9_1("block", "behaviorPack", "blocks/", [".json"], { formatVersionMap: {
		"1.18.30": "1.18.0",
		"1.18.20": "1.18.0",
		"1.18.10": "1.18.0"
	} }),
	__salp_bundle_m9_1("customComponent", "behaviorPack", "components/block/", __salp_bundle_m9_0, { type: "text" }),
	__salp_bundle_m9_1("blockCulling", "resourcePack", "block_culling/"),
	__salp_bundle_m9_1("bridgeConfig", undefined, undefined, [".json"], { matcher: ["config.json"] }),
	__salp_bundle_m9_1("cameraPreset", "behaviorPack", "cameras/presets/"),
	__salp_bundle_m9_1("clientAnimation", "resourcePack", "animations/"),
	__salp_bundle_m9_1("clientAnimationController", "resourcePack", "animation_controllers/"),
	__salp_bundle_m9_1("clientBiome", "resourcePack", "biomes/"),
	__salp_bundle_m9_1("clientBlock", "resourcePack", "blocks.json"),
	__salp_bundle_m9_1("clientEntity", "resourcePack", "entity/"),
	__salp_bundle_m9_1("clientItem", "resourcePack", "items/"),
	__salp_bundle_m9_1("clientLang", "resourcePack", "texts/", [".lang"], { type: "text" }),
	__salp_bundle_m9_1("clientManifest", "resourcePack", "manifest.json"),
	__salp_bundle_m9_1("clientSound", "resourcePack", "sounds.json"),
	__salp_bundle_m9_1("colorGradingSettings", "resourcePack", "color_grading/"),
	__salp_bundle_m9_1("craftingItemCatalog", "behaviorPack", "item_catalog/crafting_item_catalog.json"),
	__salp_bundle_m9_1("cubemapSettings", "resourcePack", "cubemaps/"),
	__salp_bundle_m9_1("customCommand", "behaviorPack", "commands/", __salp_bundle_m9_0, { type: "text" }),
	__salp_bundle_m9_1("dialogue", "behaviorPack", "dialogue/", [".json"], { meta: { commandsUseSlash: true } }),
	__salp_bundle_m9_1("dimension", "behaviorPack", "dimensions/"),
	__salp_bundle_m9_1("entity", "behaviorPack", "entities/"),
	__salp_bundle_m9_1("customComponent", "behaviorPack", "components/entity/", __salp_bundle_m9_0, { type: "text" }),
	__salp_bundle_m9_1("extensionManifest", undefined, undefined, [".json"], { matcher: ".bridge/extensions/*/manifest.json" }),
	__salp_bundle_m9_1("feature", "behaviorPack", "features/"),
	__salp_bundle_m9_1("featureRule", "behaviorPack", "feature_rules/"),
	__salp_bundle_m9_1("flipbookTexture", "resourcePack", "textures/flipbook_textures.json"),
	__salp_bundle_m9_1("fog", "resourcePack", "fogs/", [".json"], { formatVersionMap: {
		"1.16.200": "1.16.100",
		"1.16.210": "1.16.100",
		"1.16.220": "1.16.100",
		"1.17.0": "1.16.100",
		"1.17.10": "1.16.100",
		"1.17.20": "1.16.100",
		"1.17.30": "1.16.100",
		"1.17.40": "1.16.100",
		"1.18.10": "1.16.100",
		"1.18.20": "1.16.100",
		"1.18.30": "1.16.100",
		"1.19.0": "1.16.100",
		"1.19.10": "1.16.100",
		"1.19.20": "1.16.100",
		"1.19.30": "1.16.100",
		"1.19.40": "1.16.100"
	} }),
	__salp_bundle_m9_1("function", "behaviorPack", "functions/", [".mcfunction"], { type: "text" }),
	__salp_bundle_m9_1("functionTick", "behaviorPack", "functions/tick.json"),
	__salp_bundle_m9_1("gameTest", "behaviorPack", "scripts/", __salp_bundle_m9_0, { type: "text" }),
	__salp_bundle_m9_1("geometry", "resourcePack", "models/"),
	__salp_bundle_m9_1("item", "behaviorPack", "items/", [".json"], { formatVersionMap: {
		"1.19.0": "1.18.0",
		"1.18.30": "1.18.0",
		"1.18.20": "1.18.0",
		"1.18.10": "1.18.0"
	} }),
	__salp_bundle_m9_1("customComponent", "behaviorPack", "components/item/", __salp_bundle_m9_0, { type: "text" }),
	__salp_bundle_m9_1("itemTexture", "resourcePack", "textures/item_texture.json"),
	__salp_bundle_m9_1("jigsawStructure", "behaviorPack", "worldgen/structures/"),
	__salp_bundle_m9_1("lang", ["behaviorPack", "skinPack"], "texts/", [".lang"], { type: "text" }),
	__salp_bundle_m9_1("langDef", [
		"behaviorPack",
		"resourcePack",
		"skinPack"
	], "texts/languages.json"),
	__salp_bundle_m9_1("volume", "worldTemplate", "volumes/"),
	__salp_bundle_m9_1("lightingSettings", "resourcePack", "lighting/"),
	__salp_bundle_m9_1("pointLightSettings", "resourcePack", "local_lighting/local_lighting.json"),
	__salp_bundle_m9_1("lootTable", "behaviorPack", "loot_tables/"),
	__salp_bundle_m9_1("manifest", "behaviorPack", "manifest.json"),
	__salp_bundle_m9_1("material", "resourcePack", "materials/", [".material"], { meta: { language: "json" } }),
	__salp_bundle_m9_1("mcstructure", "behaviorPack", "structures/", [".mcstructure"], { type: "nbt" }),
	__salp_bundle_m9_1("molang", ["behaviorPack", "resourcePack"], "molang/", [".molang"], { type: "text" }),
	__salp_bundle_m9_1("molangAstScript", "behaviorPack", "scripts/molang/", __salp_bundle_m9_0, { type: "text" }),
	__salp_bundle_m9_1("musicDefinition", "resourcePack", "sounds/music_definitions.json"),
	__salp_bundle_m9_1("particle", "resourcePack", "particles/"),
	__salp_bundle_m9_1("pbrFallbackSettings", "resourcePack", "pbr/global.json"),
	__salp_bundle_m9_1("pointLightSettings", "resourcePack", "point_lights/global.json"),
	__salp_bundle_m9_1("presetManifest", undefined, undefined, [".json"], { matcher: ".bridge/extensions/*/presets/*/manifest.json" }),
	__salp_bundle_m9_1("processorList", "behaviorPack", "worldgen/processors/"),
	__salp_bundle_m9_1("recipe", "behaviorPack", "recipes/"),
	__salp_bundle_m9_1("renderController", "resourcePack", "render_controllers/"),
	__salp_bundle_m9_1("shadowSettings", "resourcePack", "shadows/global.json"),
	__salp_bundle_m9_1("skinManifest", "skinPack", "manifest.json"),
	__salp_bundle_m9_1("skins", "skinPack", "skins.json"),
	__salp_bundle_m9_1("sound", "resourcePack", "sounds/", [
		".ogg",
		".fsb",
		".mp3"
	]),
	__salp_bundle_m9_1("soundDefinition", "resourcePack", "sounds/sound_definitions.json"),
	__salp_bundle_m9_1("spawnRule", "behaviorPack", "spawn_rules/"),
	__salp_bundle_m9_1("splashes", "resourcePack", "splashes.json"),
	__salp_bundle_m9_1("structureSet", "behaviorPack", "worldgen/structure_sets/"),
	__salp_bundle_m9_1("templatePool", "behaviorPack", "worldgen/template_pools/"),
	__salp_bundle_m9_1("terrainTexture", "resourcePack", "textures/terrain_texture.json"),
	__salp_bundle_m9_1("texture", "resourcePack", "textures/", [
		".png",
		".jpeg",
		".jpg",
		".tga"
	]),
	__salp_bundle_m9_1("textureSet", "resourcePack", undefined, [".json"], { matcher: ["textures/blocks/**/*", "textures/blocks/*"] }),
	__salp_bundle_m9_1("theme", undefined, undefined, [".json"], { matcher: ".bridge/extensions/*/themes/*.json" }),
	__salp_bundle_m9_1("tradeTable", "behaviorPack", "trading/"),
	__salp_bundle_m9_1("ui", "resourcePack", "ui/"),
	__salp_bundle_m9_1("volume", "behaviorPack", "volumes/"),
	__salp_bundle_m9_1("voxelShape", "behaviorPack", "shapes/"),
	__salp_bundle_m9_1("waterSettings", "resourcePack", "water/"),
	__salp_bundle_m9_1("worldManifest", "worldTemplate", "manifest.json"),
	__salp_bundle_m9_1("generatorScript", [
		"behaviorPack",
		"resourcePack",
		"skinPack",
		"worldTemplate"
	], undefined, __salp_bundle_m9_0, {
		type: "text",
		matcher: [
			"**/*",
			"!scripts/**/*",
			"!scripts/*",
			"!components/**/*",
			"!components/*",
			"!commands/**/*",
			"!commands/*",
			"!preprocessor_scripts/**/*",
			"!preprocessor_scripts/*"
		]
	})
];
/** Where JSON files hold commands, by file type. */
const __salp_bundle_m9_4 = {
	"animation": ["animations/*/timeline/*"],
	"animationController": ["animation_controllers/*/states/*/on_entry", "animation_controllers/*/states/*/on_exit"],
	"block": ["minecraft:block/events/**/run_command/command"],
	"entity": ["minecraft:entity/events/**/run_command/command"],
	"item": ["minecraft:item/events/**/run_command/command"],
	"dialogue": [
		"minecraft:npc_dialogue/scenes/*/on_open_commands",
		"minecraft:npc_dialogue/scenes/*/on_close_commands",
		"minecraft:npc_dialogue/scenes/*/buttons/*/commands"
	]
};
/** Where JSON files hold Molang, by file type. */
const __salp_bundle_m9_5 = {
	"animationController": [
		"animation_controllers/*/states/*/transitions/*/*",
		"animation_controllers/*/states/*/on_entry/*",
		"animation_controllers/*/states/*/on_exit/*"
	],
	"biome": ["minecraft:biome/components/minecraft:forced_features/*/*/iterations"],
	"entity": [
		"minecraft:entity/permutations/*/condition",
		"minecraft:entity/events/*/**/set_actor_property/*",
		"minecraft:entity/description/scripts/animate/*/*",
		"minecraft:entity/components/minecraft:behavior.eat_block/success_chance",
		"minecraft:entity/component_groups/*/minecraft:behavior.eat_block/success_chance",
		"minecraft:entity/components/minecraft:experience_reward/on_bred",
		"minecraft:entity/component_groups/*/minecraft:experience_reward/on_bred",
		"minecraft:entity/components/minecraft:experience_reward/on_death",
		"minecraft:entity/component_groups/*/minecraft:experience_reward/on_death",
		"minecraft:entity/components/minecraft:projectile/on_hit/impact_damage/filter",
		"minecraft:entity/component_groups/*/minecraft:projectile/on_hit/impact_damage/filter",
		"minecraft:entity/components/minecraft:rideable/seats/*/rotate_rider_by",
		"minecraft:entity/component_groups/*/minecraft:rideable/seats/*/rotate_rider_by",
		"minecraft:entity/components/minecraft:rideable/seats/rotate_rider_by",
		"minecraft:entity/component_groups/*/minecraft:rideable/seats/rotate_rider_by",
		"minecraft:entity/components/minecraft:ambient_sound_interval/event_names/*/condition",
		"minecraft:entity/component_groups/*/minecraft:ambient_sound_interval/event_names/*/condition",
		"minecraft:entity/components/minecraft:anger_level/on_increase_sounds/*/condition",
		"minecraft:entity/component_groups/*/minecraft:anger_level/on_increase_sounds/*/condition",
		"minecraft:entity/components/minecraft:heartbeat/interval",
		"minecraft:entity/component_groups/*/minecraft:heartbeat/interval"
	],
	"block": [
		"minecraft:block/events/*/set_block_property/*",
		"minecraft:block/permutations/*/components/**/condition",
		"minecraft:block/components/**/condition",
		"minecraft:block/events/**/sequence/*/condition"
	],
	"item": [
		"minecraft:item/components/minecraft:repairable/repair_items/*/repair_amount",
		"minecraft:item/components/minecraft:icon/frame",
		"minecraft:item/components/**/condition",
		"minecraft:item/events/**/sequence/*/condition"
	],
	"feature": ["minecraft:growing_plant_feature/height_distribution/*/*", "minecraft:growing_plant_feature/age"],
	"recipe": ["*/result/data", "*/result/*/data"],
	"clientAnimation": [
		"animations/*/anim_time_update",
		"animations/*/bones/*/rotation/*",
		"animations/*/bones/*/rotation/*/*",
		"animations/*/bones/*/scale/*",
		"animations/*/bones/*/scale/*/*",
		"animations/*/bones/*/position/*",
		"animations/*/bones/*/position/*/*",
		"animations/*/timeline/*"
	],
	"clientAnimationController": [
		"animation_controllers/*/states/*/animations/*/*",
		"animation_controllers/*/states/*/transitions/*/*",
		"animation_controllers/*/states/*/on_entry/*",
		"animation_controllers/*/states/*/on_exit/*",
		"animation_controllers/*/states/*/parameters/*",
		"animation_controllers/*/states/*/variables/*/input"
	],
	"renderController": [
		"render_controllers/*/uv_anim/offset/*",
		"render_controllers/*/uv_anim/scale/*",
		"render_controllers/*/geometry",
		"render_controllers/*/part_visibility/*",
		"render_controllers/*/materials/*/*",
		"render_controllers/*/textures/*",
		"render_controllers/*/color/*",
		"render_controllers/*/overlay_color/*",
		"render_controllers/*/is_hurt_color/*",
		"render_controllers/*/on_fire_color/*"
	],
	"clientEntity": ["minecraft:client_entity/description/scripts/animate/*/*", "minecraft:client_entity/description/render_controllers/*/*"],
	"particle": [
		"particle_effect/curves/*/input",
		"particle_effect/curves/*/horizontal_range",
		"particle_effect/events/*/particle_effect/pre_effect_expression",
		"particle_effect/components/minecraft:emitter_initialization/creation_expression",
		"particle_effect/components/minecraft:emitter_initialization/per_update_expression",
		"particle_effect/components/minecraft:emitter_rate_instant/num_particles",
		"particle_effect/components/minecraft:emitter_rate_steady/spawn_rate",
		"particle_effect/components/minecraft:emitter_rate_steady/max_particles",
		"particle_effect/components/minecraft:emitter_rate_manual/max_particles",
		"particle_effect/components/minecraft:emitter_lifetime_looping/active_time",
		"particle_effect/components/minecraft:emitter_lifetime_looping/sleep_time",
		"particle_effect/components/minecraft:emitter_lifetime_once/active_time",
		"particle_effect/components/minecraft:emitter_lifetime_expression/activation_expression",
		"particle_effect/components/minecraft:emitter_lifetime_expression/expiration_expression",
		"particle_effect/components/minecraft:emitter_shape_point/offset/*",
		"particle_effect/components/minecraft:emitter_shape_point/direction/*",
		"particle_effect/components/minecraft:emitter_shape_sphere/radius",
		"particle_effect/components/minecraft:emitter_shape_sphere/offset/*",
		"particle_effect/components/minecraft:emitter_shape_sphere/direction/*",
		"particle_effect/components/minecraft:emitter_shape_box/half_dimensions/*",
		"particle_effect/components/minecraft:emitter_shape_box/offset/*",
		"particle_effect/components/minecraft:emitter_shape_box/direction/*",
		"particle_effect/components/minecraft:emitter_shape_custom/offset/*",
		"particle_effect/components/minecraft:emitter_shape_custom/direction/*",
		"particle_effect/components/minecraft:emitter_shape_entity_aabb/direction/*",
		"particle_effect/components/minecraft:emitter_shape_disc/radius",
		"particle_effect/components/minecraft:emitter_shape_disc/offset/*",
		"particle_effect/components/minecraft:emitter_shape_disc/direction/*",
		"particle_effect/components/minecraft:particle_initial_spin/rotation",
		"particle_effect/components/minecraft:particle_initial_spin/rotation_rate",
		"particle_effect/components/minecraft:particle_initial_speed",
		"particle_effect/components/minecraft:particle_initial_speed/*",
		"particle_effect/components/minecraft:particle_motion_dynamic/linear_acceleration/*",
		"particle_effect/components/minecraft:particle_motion_dynamic/linear_drag_coefficient",
		"particle_effect/components/minecraft:particle_motion_dynamic/rotation_acceleration",
		"particle_effect/components/minecraft:particle_motion_dynamic/rotation_drag_coefficient",
		"particle_effect/components/minecraft:particle_motion_parametric/relative_position/*",
		"particle_effect/components/minecraft:particle_motion_parametric/direction/*",
		"particle_effect/components/minecraft:particle_motion_parametric/rotation",
		"particle_effect/components/minecraft:particle_motion_collision/enabled",
		"particle_effect/components/minecraft:particle_appearance_billboard/size/*",
		"particle_effect/components/minecraft:particle_appearance_billboard/direction/custom_direction/*",
		"particle_effect/components/minecraft:particle_appearance_billboard/uv/uv/*",
		"particle_effect/components/minecraft:particle_appearance_billboard/uv/uv_size/*",
		"particle_effect/components/minecraft:particle_appearance_billboard/uv/flipbook/base_UV/*",
		"particle_effect/components/minecraft:particle_appearance_billboard/uv/flipbook/max_frame",
		"particle_effect/components/minecraft:particle_appearance_tinting/color/gradient/*/*",
		"particle_effect/components/minecraft:particle_appearance_tinting/color/interpolant",
		"particle_effect/components/minecraft:particle_lifetime_expression/expiration_expression",
		"particle_effect/components/minecraft:particle_lifetime_expression/max_lifetime",
		"particle_effect/components/minecraft:particle_initialization/per_update_expression",
		"particle_effect/components/minecraft:particle_initialization/per_render_expression"
	],
	"geometry": ["minecraft:geometry/bones/*/binding", "minecraft:geometry/*/bones/*/binding"]
};
/** The parsed file, or nothing, which leaves an unreadable file as it is. */
async function __salp_bundle_m10_5(path, file, console) {
	const content = await file?.getFile();
	if (!content) return;
	try {
		return __salp_bundle_m5_5(await content.text());
	} catch (error) {
		console.error(`${path} is not valid JSON and was copied: ${error.message}`);
	}
}
/** Lets files require an entity by its identifier. */
const __salp_bundle_m10_0 = ({ fileType }) => ({
	ignore: (path) => fileType.getId(path) !== "entity",
	registerAliases: (_path, content) => content?.["minecraft:entity"]?.description?.identifier
});
/** Replaces format versions Minecraft does not know. */
const __salp_bundle_m10_4 = ({ fileType, console }) => {
	const versions = (path) => fileType.get(path)?.formatVersionMap;
	return {
		ignore: (path) => !versions(path),
		read: (path, file) => __salp_bundle_m10_5(path, file, console),
		transform(path, content) {
			const version = versions(path)?.[content?.format_version];
			if (version) content.format_version = version;
		},
		finalizeBuild: (_path, content) => JSON.stringify(content)
	};
};
/** `JSON.stringify`, with a decimal point in the numbers the rules apply to. */
function __salp_bundle_m10_1(log, json, rules, spacing = "	") {
	/** The objects around the current value and their keys, outermost first. */
	const holders = [];
	const keys = [];
	return JSON.stringify(json, function(key, value) {
		while (holders.length > 0 && holders[holders.length - 1] !== this) {
			holders.pop();
			keys.pop();
		}
		if (typeof value === "object" && value !== null) {
			holders.push(value);
			keys.push(key);
		} else if (Number.isInteger(value)) {
			// The root's own key is empty.
			const path = [...keys.slice(1), key].join("/");
			const applies = (rule) => __salp_bundle_m2_6(path, rule.pathGlob) && (rule.apply?.(path, holders) ?? true);
			if (!rules.some(applies)) return value;
			const spelling = String(value);
			if (spelling.includes(".")) return value;
			const { rawJSON } = JSON;
			if (!rawJSON) {
				const message = "Dash float formatting needs Chrome or Edge 114, Firefox 135, Safari 18.4 or newer.";
				log.fail(message);
				throw new Error(message);
			}
			return rawJSON(spelling.replace(/e|$/, ".0$&"));
		}
		return value;
	}, spacing);
}
/** Keeps the decimal point of the player's float properties, which Minecraft needs. */
const __salp_bundle_m10_2 = ({ fileType, jsonStringifyWithFloatFix }) => ({ finalizeBuild(path, content) {
	if (fileType.getId(path) !== "entity") return;
	if (!path.endsWith("player.json") || typeof content === "string") return content;
	const properties = "minecraft:entity/description/properties/*";
	return jsonStringifyWithFloatFix(content, [{
		pathGlob: `${properties}/value`,
		apply: (_path, holders) => holders[holders.length - 1]?.type === "float"
	}, {
		pathGlob: `${properties}/range/*`,
		apply: (_path, holders) => holders[holders.length - 2]?.type === "float"
	}]);
} });
// Components and commands written for bridge. v1, which register a class.
/** `definition` as a function that takes what `defineComponent` does. */
function __salp_bundle_m11_1(definition, kind) {
	return ({ name, template }) => {
		const component = new definition();
		name(definition.component_name);
		template((args, { create }) => create(component.onApply(args, "components")[`minecraft:${kind}`]));
	};
}
/** `definition` as a function that takes what `defineCommand` does. */
function __salp_bundle_m11_0(definition) {
	return ({ name, template }) => {
		name(definition.command_name);
		template((args) => new definition().onApply(args));
	};
}
/** Split a command at spaces outside quotes, `{}` and `[]`. */
function __salp_bundle_m8_7(command) {
	const words = [];
	let word = "";
	const depth = {
		curly: 0,
		square: 0
	};
	let quoted = false;
	let escaped = false;
	for (const char of command) {
		if (quoted) {
			word += char;
			if (!escaped && char === "\"") quoted = false;
			escaped = !escaped && char === "\\";
		} else if (char === "\"") {
			quoted = true;
			word += char;
		} else if ((char === "^" || char === "~") && word[0] === char) {
			words.push(word);
			word = char;
		} else if (char === " " || char === "	") {
			if (depth.curly === 0 && depth.square === 0 && word !== "") {
				words.push(word);
				word = "";
			}
		} else {
			if (char === "{") depth.curly++;
			else if (char === "}") depth.curly--;
			else if (char === "[") depth.square++;
			else if (char === "]") depth.square--;
			if (char.trim() !== "") word += char;
		}
	}
	if (word) words.push(word);
	return words;
}
/** The value an argument stands for: a boolean, a number or text. */
function __salp_bundle_m8_6(value) {
	if (value === "true") return true;
	if (value === "false") return false;
	if (value === "null") return null;
	if (value === "undefined") return undefined;
	if (!Number.isNaN(Number(value))) return Number(value);
	return value.startsWith("\"") && value.endsWith("\"") ? value.slice(1, -1) : value;
}
const __salp_bundle_m8_10 = (command) => command.startsWith("/") ? command : `/${command}`;
const __salp_bundle_m8_9 = (command) => command.startsWith("/") ? command.slice(1) : command;
/** One script in `commands/`. */
class __salp_bundle_m8_0 {
	path;
	mode;
	v1;
	log;
	name = "unknown";
	template;
	constructor(path, mode, v1, log) {
		this.path = path;
		this.mode = mode;
		this.v1 = v1;
		this.log = log;
	}
	async load(runtime, console) {
		let registered;
		try {
			const module = await runtime.run(this.path, {
				console,
				defineCommand: (command) => command,
				Bridge: this.v1 ? { register: (definition) => void (registered = definition) } : undefined
			});
			const define = registered ? __salp_bundle_m11_0(registered) : module.__default__;
			if (typeof define !== "function") throw new Error("its default export is not a function");
			await define({
				name: (name) => this.name = name,
				schema: () => {},
				template: (template) => this.template = template
			});
		} catch (error) {
			this.log.fail(`cannot run command ${this.path}: ${error}`);
		}
	}
	expand([, ...args], commands, depth) {
		let result;
		try {
			result = this.template?.(args.map(__salp_bundle_m8_6), {
				compilerMode: this.mode,
				commandNestingDepth: depth,
				compileCommands: (nested) => __salp_bundle_m8_1(nested.map(__salp_bundle_m8_10), commands, false, depth + 1).map(__salp_bundle_m8_9)
			});
		} catch (error) {
			this.log.error(`command ${this.path} failed: ${error}`);
			result = [];
		}
		if (typeof result === "string") result = result.split("\n");
		if (!Array.isArray(result)) {
			this.log.error(`command ${this.path} returned ${typeof result} instead of commands`);
			return [];
		}
		return result.filter((command) => typeof command === "string").map((command) => command.startsWith("#") ? command : __salp_bundle_m8_10(command));
	}
}
/** Replace the custom commands in `written`. Commands start with a slash. */
function __salp_bundle_m8_1(written, commands, comments, depth = 0) {
	const expanded = [];
	for (const command of written) {
		const words = command.startsWith("/") ? __salp_bundle_m8_7(command.slice(1)) : [];
		let nested = 0;
		// `execute <target> <x y z> [detect <x y z> <block> <data>] <command>`
		if (words[0] === "execute") nested = words[5] === "detect" ? 11 : 5;
		const definition = commands[`command#${words[nested]}`];
		if (!(definition instanceof __salp_bundle_m8_0)) {
			expanded.push(command);
		} else if (nested === 0) {
			expanded.push(...definition.expand(words, commands, depth));
		} else {
			const prefix = `/${words.slice(0, nested).join(" ")} `;
			for (const inner of definition.expand(words.slice(nested), commands, depth + 1)) {
				expanded.push(inner.startsWith("/") ? prefix + inner.slice(1) : inner);
			}
		}
	}
	return expanded.filter((command) => comments || !command.startsWith("#")).map((command) => command.trim());
}
/** Custom commands: scripts in `commands/` that expand into vanilla ones. */
const __salp_bundle_m8_3 = (log) => ({ projectConfig, jsRuntime, console, fileType, options }) => {
	const include = {
		...__salp_bundle_m9_4,
		...options.include
	};
	const isCommand = (path) => fileType.getId(path) === "customCommand";
	const isFunction = (path) => fileType.getId(path) === "function";
	const locations = (path) => include[fileType.getId(path)];
	return {
		ignore: (path) => !isCommand(path) && !isFunction(path) && !locations(path),
		transformPath: (path) => isCommand(path) ? null : undefined,
		async read(path, file) {
			if (isCommand(path) ? path.endsWith(".js") : isFunction(path)) {
				return (await file?.getFile())?.text();
			}
			if (locations(path)) return __salp_bundle_m10_5(path, file, console);
		},
		async load(path) {
			if (!isCommand(path)) return;
			const command = new __salp_bundle_m8_0(path, options.mode, !!options.v1CompatMode, log);
			await command.load(jsRuntime, console);
			return command;
		},
		registerAliases: (path, content) => isCommand(path) ? `command#${content.name}` : undefined,
		require(path) {
			if (!locations(path) && !isFunction(path)) return;
			return projectConfig.resolvePackPath("behaviorPack", "commands/**/*.[jt]s");
		},
		transform(path, content, dependencies) {
			const places = locations(path);
			if (places && places.length > 0) {
				const slashes = fileType.get(path)?.meta?.commandsUseSlash ?? false;
				for (const place of places) {
					__salp_bundle_m7_4(place, content, (value) => {
						if (!value) return value;
						const commands = (Array.isArray(value) ? value : [value]).filter((command) => {
							if (typeof command === "string") return true;
							console.error(`${path} contains a command that is not text; it was removed`);
							return false;
						});
						const written = slashes ? commands : commands.map(__salp_bundle_m8_10);
						const expanded = __salp_bundle_m8_1(written, dependencies, false);
						return slashes ? expanded : expanded.map((command) => command.slice(1));
					});
				}
			} else if (isFunction(path) && typeof content === "string") {
				const commands = content.split("\n").map((command) => command.trim()).filter((command) => command !== "" && !command.startsWith("#"));
				return __salp_bundle_m8_1(commands.map((command) => `/${command}`), dependencies, true).map(__salp_bundle_m8_9).join("\n");
			}
		},
		// Only other files use a command.
		finalizeBuild: (path) => isCommand(path) ? null : undefined
	};
};
/**
* The first version with dialogue files. Every later one reads this format,
* so a project without a `targetVersion` gets it instead of the latest stable.
*/
const __salp_bundle_m12_4 = "1.17.10";
function __salp_bundle_m12_8(version, minimum) {
	const parts = version.split(".").map(Number);
	const at = minimum.findIndex((part, index) => (parts[index] || 0) !== part);
	return at === -1 || (parts[at] || 0) > minimum[at];
}
/** The object at `keys`, creating what is missing on the way. */
function __salp_bundle_m12_7(root, keys) {
	let current = root;
	for (const key of keys) {
		current[key] ??= {};
		current = current[key];
	}
	return current;
}
function __salp_bundle_m12_0(content, template, location, operation) {
	const keys = location.split("/");
	const last = keys.pop();
	const parent = __salp_bundle_m12_7(content, keys);
	const base = parent[last] ?? {};
	parent[last] = operation ? operation(__salp_bundle_m7_5, base, template ?? {}) : __salp_bundle_m7_5(base, template ?? {});
}
/** One script in `components/`, and what its uses have added so far. */
class __salp_bundle_m12_5 {
	source;
	path;
	settings;
	name;
	template;
	animations = [];
	controllers = [];
	playerCompiled = false;
	playerChanges = [];
	scenes = new Map();
	serverFiles = [];
	clientFiles = new Map();
	lifecycleEvents = {
		activated: 0,
		deactivated: 0
	};
	constructor(source, path, settings) {
		this.source = source;
		this.path = path;
		this.settings = settings;
	}
	toString() {
		return this.source;
	}
	async load(runtime) {
		const { kind, console, v1, log, registered } = this.settings;
		try {
			const module = await runtime.run(this.path, {
				console,
				defineComponent: (component) => component,
				Bridge: v1 ? { register: (definition) => registered.set(this.path, definition) } : undefined
			});
			const definition = registered.get(this.path);
			if (definition && (definition.type ?? "entity") !== kind) return false;
			const define = definition ? __salp_bundle_m11_1(definition, kind) : module.__default__;
			if (typeof define !== "function") throw new Error("its default export is not a function");
			await define({
				name: (name) => this.name = name,
				schema: () => {},
				template: (template) => this.template = template
			});
			return true;
		} catch (error) {
			log.fail(`cannot run component ${this.path}: ${error}`);
			return false;
		}
	}
	reset() {
		// What items add to the player is collected until the player is compiled.
		if (this.settings.kind !== "item") {
			this.animations = [];
			this.controllers = [];
		}
		this.clientFiles.clear();
		this.serverFiles = [];
	}
	get namespace() {
		return this.settings.config.get().namespace ?? "bridge";
	}
	/** `studio_pack` namespaces get the folders the marketplace asks for. */
	get folder() {
		const [studio, ...pack] = this.namespace.split("_");
		return pack.length > 0 ? `${studio}/${pack.join("_")}` : "bridge";
	}
	identifier(content) {
		const { kind } = this.settings;
		return content[`minecraft:${kind}`]?.description?.identifier ?? "bridge:no_identifier";
	}
	shortName(file, category, id) {
		return `${file.slice(0, 16)}_${category}_${id}`;
	}
	/** Run the template for one use of the component, at `location` in `content`. */
	apply(content, args, location) {
		if (!this.template) return;
		const { kind, mode, targetVersion, sha1, log } = this.settings;
		const identifier = this.identifier(content);
		const file = sha1(`${this.name}/${identifier}`);
		const eventName = sha1(`${this.name}/${location}`).slice(0, 16);
		const animation = (animation, condition) => {
			this.animations.push([animation, condition]);
			return this.shortName(file, "a", this.animations.length - 1);
		};
		const animationController = (controller, condition) => {
			this.controllers.push([controller, condition]);
			return this.shortName(file, "ac", this.controllers.length - 1);
		};
		const serverFile = (folder, category) => (definition) => {
			const name = this.shortName(file, category, this.serverFiles.length);
			const path = `${folder}/${this.folder}/${name}.json`;
			this.serverFiles.push([path, definition]);
			return path;
		};
		const recipes = serverFile("recipes", "recipe");
		const spawnRules = serverFile("spawn_rules", "sr");
		const on = (type) => (response) => this.addLifecycleEvent(content, location, response, eventName, type);
		const onActivated = on("activated");
		const shared = {
			mode,
			compilerMode: mode,
			create: (template, at = `minecraft:${kind}`, operation) => __salp_bundle_m12_0(content, template, at, operation),
			location,
			identifier,
			projectNamespace: this.namespace,
			lootTable: serverFile("loot_tables", "lt")
		};
		const source = () => __salp_bundle_m7_6(content);
		const recipe = (definition) => void recipes(definition);
		const helpers = {
			entity: () => ({
				...shared,
				sourceEntity: source,
				animationController,
				animation,
				tradeTable: serverFile("trading", "tt"),
				spawnRule: (definition) => void spawnRules(definition),
				dialogueScene: !targetVersion || __salp_bundle_m12_8(targetVersion, [
					1,
					17,
					10
				]) ? (scene, open = true) => {
					this.scenes.set(file, [...this.scenes.get(file) ?? [], scene]);
					if (!scene.scene_tag || !open) return;
					const command = [`/dialogue open @s @p ${scene.scene_tag}`];
					onActivated({ run_command: { command } });
				} : undefined,
				onActivated,
				onDeactivated: on("deactivated"),
				client: { create: (entity, formatVersion = "1.10.0") => void this.clientFiles.set(`entity/${this.folder}/${file}.json`, {
					format_version: formatVersion,
					"minecraft:client_entity": {
						description: { identifier },
						...entity
					}
				}) }
			}),
			item: () => ({
				...shared,
				sourceItem: source,
				recipe,
				player: {
					animationController,
					animation,
					create: (template, at = "minecraft:entity", operation) => {
						if (this.playerCompiled) log.warn(`${identifier}: the player was already compiled. Changes from ${this.name} may be missing.`);
						this.playerChanges.push([
							at,
							template,
							operation
						]);
					}
				}
			}),
			block: () => ({
				...shared,
				sourceBlock: source,
				recipe
			})
		};
		try {
			this.template(args ?? {}, helpers[kind]());
		} catch (error) {
			log.error(`component ${this.path} failed for ${identifier}: ${error}`);
		}
	}
	/** Add what the uses in `content` need, both to it and as files of their own. */
	addFiles(added, content, isPlayer = false) {
		const { kind, config, targetVersion, sha1 } = this.settings;
		const identifier = isPlayer ? "minecraft:player" : this.identifier(content);
		const hash = sha1(`${this.name}/${identifier}`);
		const file = hash.slice(0, 25);
		const inPack = (pack, path) => config.resolvePackPath(pack, path);
		const write = (value) => JSON.stringify(value, null, "	");
		// Several uses can share a path; one without content keeps the other's.
		const add = (path, text) => added.set(path, text ?? added.get(path));
		if (identifier === "minecraft:player") {
			if (isPlayer) this.playerCompiled = true;
			for (const change of this.playerChanges) __salp_bundle_m12_0(content, change[1], change[0], change[2]);
		}
		if (kind !== "item" || identifier === "minecraft:player") {
			const animations = this.register(content, file, this.animations, "a", "animation");
			const controllers = this.register(content, file, this.controllers, "ac", "controller.animation");
			const name = `${this.folder}/${file}.json`;
			add(inPack("behaviorPack", `animations/${name}`), animations && write({
				format_version: "1.10.0",
				animations
			}));
			add(inPack("behaviorPack", `animation_controllers/${name}`), controllers && write({
				format_version: "1.10.0",
				animation_controllers: controllers
			}));
		}
		// Dash looks these up by the shortened hash and never finds them.
		const scenes = this.scenes.get(hash);
		if (scenes) {
			add(inPack("behaviorPack", `dialogue/${this.folder}/${file}.json`), write({
				format_version: targetVersion ?? __salp_bundle_m12_4,
				"minecraft:npc_dialogue": { scenes }
			}));
		}
		for (const [path, definition] of this.serverFiles) {
			add(inPack("behaviorPack", path), write(definition));
		}
		for (const [path, definition] of this.clientFiles) {
			add(inPack("resourcePack", path), write(definition));
		}
	}
	/** Give the entity its animations, and return them by their full names. */
	register(content, file, entries, category, prefix) {
		if (entries.length === 0) return;
		const named = {};
		entries.forEach(([animation, condition], id) => {
			if (!animation) return;
			const name = `${prefix}.${this.namespace}.${file}_${id}`;
			const short = this.shortName(file, category, id);
			named[name] = animation;
			__salp_bundle_m12_0(content, { animations: { [short]: name } }, "minecraft:entity/description");
			if (condition === false) return;
			const animate = [condition ? { [short]: condition } : short];
			__salp_bundle_m12_0(content, { scripts: { animate } }, "minecraft:entity/description");
		});
		return named;
	}
	addLifecycleEvent(content, location, response, name, type) {
		const root = `minecraft:${this.settings.kind}`;
		const events = content[root].events ??= {};
		if (type === "activated" && location === `${root}/components`) {
			__salp_bundle_m12_10(events["minecraft:entity_spawned"] ??= {}, response);
		} else if (this.settings.kind === "entity" && location.startsWith(`${root}/component_groups/`)) {
			const group = location.slice(location.lastIndexOf("/") + 1);
			const change = type === "activated" ? "add" : "remove";
			for (const event of __salp_bundle_m12_9(events, change, group)) __salp_bundle_m12_10(event, response);
		} else if (location.startsWith(`${root}/permutations/`)) {
			const keys = location.split("/").slice(0, -1);
			const { condition } = __salp_bundle_m12_7(content, keys);
			const event = `bridge:${name}_${type}_${this.lifecycleEvents[type]++}`;
			if (condition) {
				const states = { default: { on_entry: [`@s ${event}`] } };
				this.controllers.push([{ states }, type === "activated" ? condition : `!(${condition})`]);
			}
			events[event] = response;
		}
	}
}
/** Make `event` also do what `response` does. */
function __salp_bundle_m12_10(event, response) {
	if (Array.isArray(event.sequence)) {
		event.sequence.push(response);
	} else if (Object.keys(event).length === 0) {
		Object.assign(event, response);
	} else {
		const previous = {
			...event,
			filters: undefined
		};
		for (const key in event) if (key !== "filters") event[key] = undefined;
		event.sequence = [previous, response];
	}
}
/** The events that add or remove a component group. */
function __salp_bundle_m12_9(events, change, group) {
	return Object.values(events).flatMap((event) => {
		if (Array.isArray(event.sequence)) return __salp_bundle_m12_9(event.sequence, change, group);
		if (Array.isArray(event.randomize)) return __salp_bundle_m12_9(event.randomize, change, group);
		return (event[change]?.component_groups ?? []).includes(group) ? [event] : [];
	});
}
/** Where a file of this kind can use components. */
function __salp_bundle_m12_12(kind, content) {
	const root = `minecraft:${kind}`;
	const definition = content?.[root];
	const locations = [[`${root}/components`, definition?.components]];
	if (kind === "entity") {
		for (const [name, group] of Object.entries(definition?.component_groups ?? {})) {
			locations.push([`${root}/component_groups/${name}`, group]);
		}
	}
	if (kind !== "item") {
		;
		(definition?.permutations ?? []).forEach((permutation, index) => {
			locations.push([`${root}/permutations/${index}/components`, permutation?.components]);
		});
	}
	return locations;
}
/** Custom components: scripts in `components/` that expand into vanilla ones. */
const __salp_bundle_m12_6 = (kind, services) => ({ console, projectConfig, options, jsRuntime, targetVersion, fileType, fileSystem, compileFiles, getAliases, getAliasesWhere, addFileDependencies }) => {
	const settings = {
		...services,
		kind,
		console,
		mode: options.mode,
		v1: !!options.v1CompatMode,
		config: projectConfig,
		targetVersion
	};
	const added = new Map();
	const used = new Map();
	let hasComponents = false;
	let playerPath;
	const isComponent = (path) => settings.v1 ? path.includes("/components/") : path.includes(`/${kind}/`) && fileType.getId(path) === "customComponent";
	const usesComponents = (path) => fileType.getId(path) === kind;
	/** Items can change the player, whose identifier is only known once loaded. */
	const isPlayer = (path) => kind === "item" && fileType.getId(path) === "entity" && getAliases(path).includes("minecraft:player");
	return {
		async buildStart() {
			const folder = projectConfig.resolvePackPath("behaviorPack", "components");
			hasComponents = await fileSystem.directoryHasAnyFile(folder);
		},
		ignore: (path) => !added.has(path) && !isComponent(path) && !usesComponents(path) && !(kind === "item" && fileType.getId(path) === "entity"),
		transformPath: (path) => isComponent(path) ? null : undefined,
		async read(path, file) {
			if (!file) {
				const text = added.get(path);
				return text === undefined ? undefined : __salp_bundle_m5_5(text);
			}
			if (isComponent(path)) return (await file.getFile())?.text();
			if (usesComponents(path)) return __salp_bundle_m10_5(path, file, console);
		},
		async load(path, content) {
			if (!isComponent(path) || typeof content !== "string") return;
			const component = new __salp_bundle_m12_5(content, path, settings);
			if (await component.load(jsRuntime)) return component;
		},
		registerAliases(path, content) {
			if (content instanceof __salp_bundle_m12_5 && isComponent(path)) {
				return `${kind}Component#${content.name}`;
			}
		},
		require(path, content) {
			if (!hasComponents) return;
			// The player consumes the changes that item templates produce. The
			// compiler collects all requirements before sorting either file.
			if (isPlayer(path)) {
				playerPath = path;
				const definitions = getAliasesWhere((alias) => alias.startsWith("itemComponent#"));
				return [...definitions, ...used.keys()];
			}
			if (!usesComponents(path)) return;
			const components = __salp_bundle_m12_12(kind, content).flatMap(([location, components]) => Object.keys(components ?? {}).filter((name) => !name.startsWith("minecraft:") && !name.startsWith("tag:")).map((name) => [name, location]));
			if (components.length === 0) {
				used.delete(path);
				return;
			}
			if (playerPath) addFileDependencies(playerPath, [path]);
			used.set(path, components);
			return components.map(([name]) => `${kind}Component#${name}`);
		},
		transform(path, content, dependencies) {
			if (!hasComponents) return;
			const component = (name) => {
				const component = dependencies[`${kind}Component#${name}`];
				return component instanceof __salp_bundle_m12_5 ? component : undefined;
			};
			if (isPlayer(path)) {
				for (const id in dependencies) {
					if (!id.startsWith("itemComponent#")) continue;
					component(id.slice("itemComponent#".length))?.addFiles(added, content, true);
				}
			} else if (usesComponents(path)) {
				const applied = new Set();
				for (const [name, location] of used.get(path) ?? []) {
					const definition = component(name);
					if (!definition) continue;
					// Looked up anew: earlier components replace the objects they add to.
					const locations = new Map(__salp_bundle_m12_12(kind, content));
					const parent = locations.get(location);
					const args = parent[name];
					delete parent[name];
					definition.apply(content, args, location);
					applied.add(definition);
				}
				for (const component of applied) component.addFiles(added, content);
				for (const component of applied) component.reset();
			}
		},
		finalizeBuild(path, content) {
			if (!hasComponents || isComponent(path)) return;
			if (usesComponents(path) || added.has(path)) return JSON.stringify(content, null, "	");
		},
		async buildEnd() {
			for (const [path, text] of added) if (text === undefined) added.delete(path);
			if (added.size > 0) await compileFiles([...added.keys()].map((path) => __salp_bundle_m6_5(path)));
		}
	};
};
/** The files a generator script returns instead of its own content. */
class __salp_bundle_m13_2 {
	warn;
	__isCollection = true;
	files = new Map();
	constructor(warn) {
		this.warn = warn;
	}
	get hasFiles() {
		return this.files.size > 0;
	}
	getAll() {
		return [...this.files];
	}
	get(path) {
		return this.files.get(path);
	}
	has(path) {
		return this.files.has(path);
	}
	clear() {
		this.files.clear();
	}
	add(path, content) {
		if (this.files.has(path)) this.warn(`${path} is generated twice; the first one is used`);
		else this.files.set(path, content);
	}
	addFrom(collection, directory) {
		for (const [path, content] of collection.getAll()) {
			this.add(directory ? __salp_bundle_m6_5(directory, path) : path, content);
		}
	}
}
const __salp_bundle_m13_5 = [
	"gameTest",
	"customCommand",
	"customComponent",
	"molangAstScript"
];
/** Scripts outside `scripts/` whose default export is the file they stand for. */
const __salp_bundle_m13_8 = (log) => ({ options, fileType, console, jsRuntime, fileSystem, outputFileSystem, compileFiles, getFileMetadata }) => {
	const ignored = new Set([...__salp_bundle_m13_5, ...options.ignoredFileTypes ?? []]);
	const generated = new __salp_bundle_m13_2((message) => console.warn(message));
	const omitted = new Set();
	const isScript = (path) => /\.[jt]s$/.test(path) && !ignored.has(fileType.getId(path));
	/** Modules that scripts share, such as `components/lib/`, only look like generators. */
	const failed = (path, message) => fileType.getId(path) === "generatorScript" ? log.fail(message) : log.error(message);
	const outputPath = (path) => {
		const type = fileType.get(path, undefined, false);
		const json = type && (type.type ?? "json") === "json";
		const extension = json ? ".json" : type?.detect.fileExtensions?.[0] ?? ".txt";
		return path.replace(/\.[jt]s$/, extension);
	};
	jsRuntime.registerModule("@bridge/generate", ({ __directory }) => ({
		createCollection: () => new __salp_bundle_m13_2((message) => console.warn(message)),
		async useTemplate(path, { omitTemplate = true } = {}) {
			const template = __salp_bundle_m6_5(__directory, path);
			if (omitTemplate) omitted.add(template);
			const text = await (await fileSystem.readFile(template)).text();
			return path.endsWith(".json") ? __salp_bundle_m5_5(text) : text;
		}
	}));
	const path = {
		basename: __salp_bundle_m6_2,
		dirname: __salp_bundle_m6_4,
		extname: __salp_bundle_m6_3,
		join: __salp_bundle_m6_5,
		normalize: __salp_bundle_m6_0,
		relative: __salp_bundle_m6_7
	};
	jsRuntime.registerModule("path-browserify", {
		...path,
		__default__: path
	});
	jsRuntime.registerModule("pathe", {
		...path,
		__default__: path
	});
	return {
		ignore: (path) => !isScript(path) && !omitted.has(path) && !generated.has(path),
		transformPath: (path) => isScript(path) ? outputPath(path) : undefined,
		async read(path, file) {
			if (isScript(path) && file) return (await file.getFile())?.text();
			return generated.get(path);
		},
		async load(path, content) {
			if (!isScript(path)) return;
			const metadata = getFileMetadata(path);
			metadata.delete("salp:generatorOutput");
			if (!content) return;
			try {
				const environment = {
					console,
					__directory: __salp_bundle_m6_4(path)
				};
				const module = await jsRuntime.run(path, environment, content);
				if (module.__default__ !== undefined && module.__default__ !== null) {
					metadata.set("salp:generatorOutput", true);
					return module.__default__;
				}
				failed(path, `generator script ${path} has no default export`);
			} catch (error) {
				failed(path, `cannot run generator script ${path}: ${error}`);
			}
		},
		finalizeBuild(path, content) {
			if (generated.has(path)) {
				return path.endsWith(".json") && typeof content !== "string" ? JSON.stringify(content, null, "	") : content;
			}
			if (omitted.has(path)) return null;
			if (!isScript(path)) return;
			if (content?.__isCollection) {
				generated.addFrom(content, __salp_bundle_m6_4(path));
				return null;
			}
			return typeof content === "object" ? JSON.stringify(content) : content;
		},
		async buildEnd() {
			if (generated.hasFiles) {
				const paths = generated.getAll().map(([path]) => path);
				await compileFiles(paths);
				// A collection can replace its template at the very same path.
				for (const path of paths) omitted.delete(path);
			}
			// A generator inside a collection can also omit an earlier input.
			if (omitted.size) outputFileSystem.omitSources(omitted);
		}
	};
};
var __salp_bundle_m15_84 = Object.defineProperty;
var __salp_bundle_m15_64 = (r, e, t) => e in r ? __salp_bundle_m15_84(r, e, {
	enumerable: !0,
	configurable: !0,
	writable: !0,
	value: t
}) : r[e] = t;
var __salp_bundle_m15_76 = (r, e, t) => (__salp_bundle_m15_64(r, typeof e != "symbol" ? e + "" : e, t), t);
const __salp_bundle_m15_44 = {
	"!": "BANG",
	"&": "AND",
	"(": "LEFT_PARENT",
	")": "RIGHT_PARENT",
	"*": "ASTERISK",
	"+": "PLUS",
	",": "COMMA",
	"-": "MINUS",
	"/": "SLASH",
	":": "COLON",
	";": "SEMICOLON",
	"<": "SMALLER",
	"=": "EQUALS",
	">": "GREATER",
	"?": "QUESTION",
	"[": "ARRAY_LEFT",
	"]": "ARRAY_RIGHT",
	"{": "CURLY_LEFT",
	"|": "OR",
	"}": "CURLY_RIGHT"
}, __salp_bundle_m15_24 = /* @__PURE__ */ new Set([
	"return",
	"continue",
	"break",
	"for_each",
	"loop",
	"false",
	"true"
]);
class __salp_bundle_m15_38 {
	constructor(e, t, s, n) {
		this.type = e, this.text = t, this.startColumn = s, this.startLine = n;
	}
	getType() {
		return this.type;
	}
	getText() {
		return this.text;
	}
	getPosition() {
		return {
			startColumn: this.startColumn,
			startLineNumber: this.startLine,
			endColumn: this.startColumn + this.text.length,
			endLineNumber: this.startLine
		};
	}
}
class __salp_bundle_m15_50 {
	constructor(e) {
		__salp_bundle_m15_76(this, "keywordTokens");
		__salp_bundle_m15_76(this, "i", 0);
		__salp_bundle_m15_76(this, "currentColumn", 0);
		__salp_bundle_m15_76(this, "currentLine", 0);
		__salp_bundle_m15_76(this, "lastColumns", 0);
		__salp_bundle_m15_76(this, "expression");
		e ? this.keywordTokens = /* @__PURE__ */ new Set([...__salp_bundle_m15_24, ...e]) : this.keywordTokens = __salp_bundle_m15_24;
	}
	init(e) {
		this.currentLine = 0, this.currentColumn = 0, this.lastColumns = 0, this.i = 0, this.expression = e;
	}
	next() {
		for (this.currentColumn = this.i - this.lastColumns; this.i < this.expression.length && (this.expression[this.i] === " " || this.expression[this.i] === "	" || this.expression[this.i] === `
`);) this.expression[this.i] === `
` && (this.currentLine++, this.currentColumn = 0, this.lastColumns = this.i + 1), this.i++;
		if (this.expression[this.i] === "#") {
			const t = this.expression.indexOf(`
`, this.i + 1);
			return this.i = t === -1 ? this.expression.length : t, this.currentLine++, this.lastColumns = this.i + 1, this.currentColumn = 0, this.next();
		}
		let e = __salp_bundle_m15_44[this.expression[this.i]];
		if (e) return new __salp_bundle_m15_38(e, this.expression[this.i++], this.currentColumn, this.currentLine);
		if (this.isLetter(this.expression[this.i]) || this.expression[this.i] === "_") {
			let t = this.i + 1;
			for (; t < this.expression.length && (this.isLetter(this.expression[t]) || this.isNumber(this.expression[t]) || this.expression[t] === "_" || this.expression[t] === ".");) t++;
			const s = this.expression.substring(this.i, t).toLowerCase();
			return this.i = t, new __salp_bundle_m15_38(this.keywordTokens.has(s) ? s.toUpperCase() : "NAME", s, this.currentColumn, this.currentLine);
		} else if (this.isNumber(this.expression[this.i]) || this.expression[this.i] === ".") {
			let t = this.i + 1, s = this.expression[this.i] === ".";
			for (; t < this.expression.length && (this.isNumber(this.expression[t]) || this.expression[t] === "." && !s);) this.expression[t] === "." && (s = !0), t++;
			const n = new __salp_bundle_m15_38("NUMBER", this.expression.substring(this.i, t), this.currentColumn, this.currentLine), i = s && this.expression[t] === "f";
			return this.i = i ? t + 1 : t, n;
		} else if (this.expression[this.i] === "'") {
			let t = this.i + 1;
			for (; t < this.expression.length && this.expression[t] !== "'";) t++;
			t++;
			const s = new __salp_bundle_m15_38("STRING", this.expression.substring(this.i, t), this.currentColumn, this.currentLine);
			return this.i = t, s;
		}
		return this.hasNext() ? (this.i++, this.next()) : new __salp_bundle_m15_38("EOF", "", this.currentColumn, this.currentLine);
	}
	hasNext() {
		return this.i < this.expression.length;
	}
	isLetter(e) {
		return e >= "a" && e <= "z" || e >= "A" && e <= "Z";
	}
	isNumber(e) {
		return e >= "0" && e <= "9";
	}
}
const __salp_bundle_m15_70 = (r, e, t) => typeof r != "number" || Number.isNaN(r) ? e : r > t ? t : r < e ? e : r, __salp_bundle_m15_25 = (count, low, high, roll) => {
	const rolls = Number(count);
	const limit = Number.isFinite(rolls) ? Math.min(rolls, 1024) : 0;
	let total = 0;
	for (let i = 0; i < limit; i++) total += roll(low, high);
	return total;
}, __salp_bundle_m15_79 = (r, e, t) => __salp_bundle_m15_25(r, e, t, __salp_bundle_m15_66), __salp_bundle_m15_7 = (r) => 3 * r ** 2 - 2 * r ** 3, __salp_bundle_m15_85 = (r, e, t) => (t < 0 ? t = 0 : t > 1 && (t = 1), r + (e - r) * t), __salp_bundle_m15_55 = (r, e, t) => {
	const s = (n) => ((n + 180) % 360 + 180) % 360;
	if (r = s(r), e = s(e), r > e) {
		let n = r;
		r = e, e = n;
	}
	return e - r > 180 ? s(e + t * (360 - (e - r))) : r + t * (e - r);
}, __salp_bundle_m15_53 = (r, e) => r % e, __salp_bundle_m15_26 = (r, e) => r + Math.random() * (e - r), __salp_bundle_m15_66 = (r, e) => Math.round(r + Math.random() * (e - r)), __salp_bundle_m15_33 = (r) => (r = r % 360, r = (r + 360) % 360, r > 179 && (r -= 360), r), __salp_bundle_m15_27 = (r) => {
	const e = r ? 1 : Math.PI / 180;
	return {
		"math.abs": Math.abs,
		"math.acos": (t) => Math.acos(t) / e,
		"math.asin": (t) => Math.asin(t) / e,
		"math.atan": (t) => Math.atan(t) / e,
		"math.atan2": (t, s) => Math.atan2(t, s) / e,
		"math.ceil": Math.ceil,
		"math.clamp": __salp_bundle_m15_70,
		"math.cos": (t) => Math.cos(t * e),
		"math.die_roll": (r, e, t) => __salp_bundle_m15_25(r, e, t, __salp_bundle_m15_26),
		"math.die_roll_integer": __salp_bundle_m15_79,
		"math.exp": Math.exp,
		"math.floor": Math.floor,
		"math.hermite_blend": __salp_bundle_m15_7,
		"math.lerp": __salp_bundle_m15_85,
		"math.lerp_rotate": __salp_bundle_m15_55,
		"math.ln": Math.log,
		"math.max": Math.max,
		"math.min": Math.min,
		"math.min_angle": __salp_bundle_m15_33,
		"math.mod": __salp_bundle_m15_53,
		"math.pi": Math.PI,
		"math.pow": Math.pow,
		"math.random": __salp_bundle_m15_26,
		"math.random_integer": __salp_bundle_m15_66,
		"math.round": Math.round,
		"math.sin": (t) => Math.sin(t * e),
		"math.sqrt": Math.sqrt,
		"math.trunc": Math.trunc
	};
}, __salp_bundle_m15_61 = (r, e, t) => typeof r != "number" || typeof e != "number" || typeof t != "number" ? (console.error("\"query.in_range\": value, min and max must be numbers"), !1) : r >= e && r <= t, __salp_bundle_m15_46 = (r, ...e) => e.every((t) => t === r), __salp_bundle_m15_40 = (r, ...e) => e.some((t) => t === r), __salp_bundle_m15_45 = (r) => Array.isArray(r) ? r.length : 1, __salp_bundle_m15_3 = {
	"query.in_range": __salp_bundle_m15_61,
	"query.all": __salp_bundle_m15_46,
	"query.any": __salp_bundle_m15_40,
	"query.count": __salp_bundle_m15_45
}, __salp_bundle_m15_87 = (r) => ({
	...__salp_bundle_m15_27(r),
	...__salp_bundle_m15_3
});
class __salp_bundle_m15_1 {
	constructor(e, t) {
		__salp_bundle_m15_76(this, "env");
		var s;
		if (this.config = t, !e) throw new Error("Provided environment must be an object");
		this.env = {
			...__salp_bundle_m15_87((s = t.useRadians) != null ? s : !1),
			"query.self": () => this.env,
			...t.isFlat ? e : this.flattenEnv(e)
		};
	}
	updateConfig({ variableHandler: e, convertUndefined: t, useRadians: s }) {
		t !== void 0 && (this.config.convertUndefined = t), typeof e == "function" && (this.config.variableHandler = e), !!this.config.useRadians != !!s && (this.env = Object.assign(this.env, __salp_bundle_m15_87(!!s)));
	}
	get() {
		return this.env;
	}
	flattenEnv(e, t = "", s = {}) {
		var n;
		for (let i in e) {
			let o = i;
			if (i[1] === ".") switch (i[0]) {
				case "q":
					o = "query" + i.substring(1, i.length);
					break;
				case "t":
					o = "temp" + i.substring(1, i.length);
					break;
				case "v":
					o = "variable" + i.substring(1, i.length);
					break;
				case "c":
					o = "context" + i.substring(1, i.length);
					break;
				case "f":
					o = "function" + i.substring(1, i.length);
					break;
			}
			(n = e[i]) != null && n.__isContext ? s[`${t}${o}`] = e[i].env : typeof e[i] == "object" && !Array.isArray(e[i]) ? this.flattenEnv(e[i], `${t}${i}.`, s) : s[`${t}${o}`] = e[i];
		}
		return s;
	}
	setAt(e, t) {
		if (e[1] === ".") switch (e[0]) {
			case "q":
				e = "query" + e.substring(1, e.length);
				break;
			case "t":
				e = "temp" + e.substring(1, e.length);
				break;
			case "v":
				e = "variable" + e.substring(1, e.length);
				break;
			case "c":
				e = "context" + e.substring(1, e.length);
				break;
			case "f":
				e = "function" + e.substring(1, e.length);
				break;
		}
		return this.env[e] = t;
	}
	getFrom(e) {
		var s, n, i;
		if (e[1] === ".") switch (e[0]) {
			case "q":
				e = "query" + e.substring(1, e.length);
				break;
			case "t":
				e = "temp" + e.substring(1, e.length);
				break;
			case "v":
				e = "variable" + e.substring(1, e.length);
				break;
			case "c":
				e = "context" + e.substring(1, e.length);
				break;
			case "f":
				e = "function" + e.substring(1, e.length);
				break;
		}
		const t = (i = this.env[e]) != null ? i : (n = (s = this.config).variableHandler) == null ? void 0 : n.call(s, e, this.env);
		return t === void 0 && this.config.convertUndefined ? 0 : t;
	}
}
class __salp_bundle_m15_82 {
	constructor(e) {
		__salp_bundle_m15_76(this, "__isContext", !0);
		this.env = e;
	}
}
class __salp_bundle_m15_47 {
	toString() {
		return `${this.eval()}`;
	}
	walk(e, t = /* @__PURE__ */ new Set()) {
		var n;
		let s = (n = e(this)) != null ? n : this;
		return s.iterate(e, t), s;
	}
	iterate(e, t) {
		var s;
		for (let n = 0; n < this.allExpressions.length; n++) {
			const i = this.allExpressions[n];
			if (t.has(i)) continue;
			t.add(i);
			const o = (s = e(i)) != null ? s : i;
			o !== i && t.has(o) || (t.add(o), this.setExpressionAt(n, o), o.iterate(e, t));
		}
	}
	some(e) {
		return this.allExpressions.some((t) => e(t) || t.some(e));
	}
}
class __salp_bundle_m15_10 extends __salp_bundle_m15_47 {
	constructor() {
		super(...arguments);
		__salp_bundle_m15_76(this, "type", "VoidExpression");
	}
	get allExpressions() {
		return [];
	}
	setExpressionAt() {}
	isStatic() {
		return !0;
	}
	eval() {
		return 0;
	}
	toString() {
		return "";
	}
}
class __salp_bundle_m15_51 {
	constructor(e) {
		__salp_bundle_m15_76(this, "prefixParselets", /* @__PURE__ */ new Map());
		__salp_bundle_m15_76(this, "infixParselets", /* @__PURE__ */ new Map());
		__salp_bundle_m15_76(this, "readTokens", []);
		__salp_bundle_m15_76(this, "tokenIterator", new __salp_bundle_m15_50());
		__salp_bundle_m15_76(this, "executionEnv");
		this.config = e;
	}
	updateConfig(e) {
		this.config = e;
	}
	init(e) {
		this.tokenIterator.init(e), this.readTokens = [];
	}
	setTokenizer(e) {
		this.tokenIterator = e;
	}
	setExecutionEnvironment(e) {
		this.executionEnv = e;
	}
	parseExpression(e = 0) {
		let t = this.consume();
		if (t.getType() === "EOF") return new __salp_bundle_m15_10();
		const s = this.prefixParselets.get(t.getType());
		if (!s) throw new Error(`Cannot parse ${t.getType()} expression "${t.getType()}"`);
		let n = s.parse(this, t);
		return this.parseInfixExpression(n, e);
	}
	parseInfixExpression(e, t = 0) {
		let s;
		for (; this.getPrecedence() > t;) {
			s = this.consume();
			let n = s.getType();
			n === "EQUALS" && !this.match("EQUALS") && (n = "ASSIGN");
			const i = this.infixParselets.get(n);
			if (!i) throw new Error(`Unknown infix parselet: "${n}"`);
			e = i.parse(this, e, s);
		}
		return e;
	}
	getPrecedence() {
		var t;
		const e = this.infixParselets.get(this.lookAhead(0).getType());
		return (t = e == null ? void 0 : e.precedence) != null ? t : 0;
	}
	consume(e) {
		const t = this.lookAhead(0);
		if (e && t.getType() !== e) throw new Error(`Expected token "${e}" and found "${t.getType()}"`);
		return this.readTokens.shift(), t;
	}
	match(e, t = !0) {
		return this.lookAhead(0).getType() !== e ? !1 : (t && this.consume(), !0);
	}
	lookAhead(e) {
		for (; e >= this.readTokens.length;) this.readTokens.push(this.tokenIterator.next());
		return this.readTokens[e];
	}
	registerInfix(e, t) {
		this.infixParselets.set(e, t);
	}
	registerPrefix(e, t) {
		this.prefixParselets.set(e, t);
	}
	getInfix(e) {
		return this.infixParselets.get(e);
	}
	getPrefix(e) {
		return this.prefixParselets.get(e);
	}
}
class __salp_bundle_m15_59 extends __salp_bundle_m15_47 {
	constructor(t, s, n, i) {
		super();
		__salp_bundle_m15_76(this, "type", "GenericOperatorExpression");
		this.left = t, this.right = s, this.operator = n, this.evalHelper = i;
	}
	get allExpressions() {
		return [this.left, this.right];
	}
	setExpressionAt(t, s) {
		t === 0 ? this.left = s : t === 1 && (this.right = s);
	}
	isStatic() {
		return this.left.isStatic() && this.right.isStatic();
	}
	eval() {
		return this.evalHelper(this.left, this.right);
	}
	toString() {
		return `${this.left.toString()}${this.operator}${this.right.toString()}`;
	}
}
const __salp_bundle_m15_68 = (r, e) => {
	const t = r.eval(), s = e.eval();
	if (!(typeof t == "number" || typeof t == "boolean") || !(typeof s == "number" || typeof s == "boolean")) throw new Error(`Cannot use numeric operators for expression "${t} + ${s}"`);
	return t + s;
}, __salp_bundle_m15_17 = (r, e) => {
	const t = r.eval(), s = e.eval();
	if (!(typeof t == "number" || typeof t == "boolean") || !(typeof s == "number" || typeof s == "boolean")) throw new Error(`Cannot use numeric operators for expression "${t} - ${s}"`);
	return t - s;
}, __salp_bundle_m15_60 = (r, e) => {
	const t = r.eval(), s = e.eval();
	if (!(typeof t == "number" || typeof t == "boolean") || !(typeof s == "number" || typeof s == "boolean")) throw new Error(`Cannot use numeric operators for expression "${t} / ${s}"`);
	return t / s;
}, __salp_bundle_m15_12 = (r, e) => {
	const t = r.eval(), s = e.eval();
	if (!(typeof t == "number" || typeof t == "boolean") || !(typeof s == "number" || typeof s == "boolean")) throw new Error(`Cannot use numeric operators for expression "${t} * ${s}"`);
	return t * s;
}, __salp_bundle_m15_69 = (r, e) => {
	if (r.setPointer) return r.setPointer(e.eval()), 0;
	throw Error(`Cannot assign to ${r.type}`);
};
class __salp_bundle_m15_73 {
	constructor(e = 0) {
		this.precedence = e;
	}
	parse(e, t, s) {
		const n = e.parseExpression(this.precedence), i = s.getText();
		switch (i) {
			case "+": return new __salp_bundle_m15_59(t, n, i, __salp_bundle_m15_68);
			case "-": return new __salp_bundle_m15_59(t, n, i, __salp_bundle_m15_17);
			case "*": return new __salp_bundle_m15_59(t, n, i, __salp_bundle_m15_12);
			case "/": return new __salp_bundle_m15_59(t, n, i, __salp_bundle_m15_60);
			case "=": return new __salp_bundle_m15_59(t, n, "=", __salp_bundle_m15_69);
			default: throw new Error("Operator not implemented");
		}
	}
}
var __salp_bundle_m15_72 = /* @__PURE__ */ ((r) => (r[r.SCOPE = 1] = "SCOPE", r[r.STATEMENT = 2] = "STATEMENT", r[r.ASSIGNMENT = 3] = "ASSIGNMENT", r[r.CONDITIONAL = 4] = "CONDITIONAL", r[r.ARRAY_ACCESS = 5] = "ARRAY_ACCESS", r[r.NULLISH_COALESCING = 6] = "NULLISH_COALESCING", r[r.AND = 7] = "AND", r[r.OR = 8] = "OR", r[r.EQUALS_COMPARE = 9] = "EQUALS_COMPARE", r[r.COMPARE = 10] = "COMPARE", r[r.SUM = 11] = "SUM", r[r.PRODUCT = 12] = "PRODUCT", r[r.EXPONENT = 13] = "EXPONENT", r[r.PREFIX = 14] = "PREFIX", r[r.POSTFIX = 15] = "POSTFIX", r[r.FUNCTION = 16] = "FUNCTION", r))(__salp_bundle_m15_72 || {});
class __salp_bundle_m15_86 extends __salp_bundle_m15_47 {
	constructor(t, s) {
		super();
		__salp_bundle_m15_76(this, "type", "PrefixExpression");
		this.tokenType = t, this.expression = s;
	}
	get allExpressions() {
		return [this.expression];
	}
	setExpressionAt(t, s) {
		this.expression = s;
	}
	isStatic() {
		return this.expression.isStatic();
	}
	eval() {
		const t = this.expression.eval();
		if (typeof t != "number") throw new Error(`Cannot use "${this.tokenType}" operator in front of ${typeof t} "${t}"`);
		switch (this.tokenType) {
			case "MINUS": return -t;
			case "BANG": return !t;
		}
	}
	toString() {
		switch (this.tokenType) {
			case "MINUS": return `-${this.expression.toString()}`;
			case "BANG": return `!${this.expression.toString()}`;
		}
		throw new Error(`Unknown prefix operator: "${this.tokenType}"`);
	}
}
class __salp_bundle_m15_19 {
	constructor(e = 0) {
		this.precedence = e;
	}
	parse(e, t) {
		return new __salp_bundle_m15_86(t.getType(), e.parseExpression(this.precedence));
	}
}
class __salp_bundle_m15_13 extends __salp_bundle_m15_47 {
	constructor(t) {
		super();
		__salp_bundle_m15_76(this, "type", "NumberExpression");
		this.value = t;
	}
	get allExpressions() {
		return [];
	}
	setExpressionAt() {}
	isStatic() {
		return !0;
	}
	eval() {
		return this.value;
	}
	toString() {
		const t = "" + this.value;
		return t.startsWith("0.") ? t.slice(1) : t;
	}
}
class __salp_bundle_m15_67 {
	constructor(e = 0) {
		this.precedence = e;
	}
	parse(e, t) {
		return new __salp_bundle_m15_13(Number(t.getText()));
	}
}
class __salp_bundle_m15_56 extends __salp_bundle_m15_47 {
	constructor(t, s, n = !1) {
		super();
		__salp_bundle_m15_76(this, "type", "NameExpression");
		this.executionEnv = t, this.name = s, this.isFunctionCall = n;
	}
	get allExpressions() {
		return [];
	}
	setExpressionAt() {}
	isStatic() {
		return !1;
	}
	setPointer(t) {
		this.executionEnv.setAt(this.name, t);
	}
	setFunctionCall(t = !0) {
		this.isFunctionCall = t;
	}
	setName(t) {
		this.name = t;
	}
	setExecutionEnv(t) {
		this.executionEnv = t;
	}
	eval() {
		const t = this.executionEnv.getFrom(this.name);
		return !this.isFunctionCall && typeof t == "function" ? t() : t;
	}
	toString() {
		return this.name;
	}
}
class __salp_bundle_m15_48 extends __salp_bundle_m15_47 {
	constructor(t, s) {
		super();
		__salp_bundle_m15_76(this, "type", "NameExpression");
		this.leftExpr = t, this.rightExpr = s;
	}
	get allExpressions() {
		return [this.leftExpr, this.rightExpr];
	}
	setExpressionAt(t, s) {
		if (!(s instanceof __salp_bundle_m15_56)) throw new Error(`Cannot use context switch operator "->" on ${s.type}`);
		t === 0 ? this.leftExpr = s : t === 1 && (this.rightExpr = s);
	}
	isStatic() {
		return !1;
	}
	eval() {
		const t = this.leftExpr.eval();
		return typeof t != "object" ? 0 : (this.rightExpr.setExecutionEnv(new __salp_bundle_m15_1(t, this.rightExpr.executionEnv.config)), this.rightExpr.eval());
	}
	toString() {
		return `${this.leftExpr.toString()}->${this.rightExpr.toString()}`;
	}
}
class __salp_bundle_m15_28 {
	constructor(e = 0) {
		this.precedence = e;
	}
	parse(e, t) {
		const s = new __salp_bundle_m15_56(e.executionEnv, t.getText()), n = [e.lookAhead(0), e.lookAhead(1)];
		if (n[0].getType() === "MINUS" && n[1].getType() === "GREATER") {
			e.consume("MINUS"), e.consume("GREATER");
			const i = e.parseExpression(__salp_bundle_m15_72.FUNCTION - 1);
			if (i.type !== "NameExpression" && i.type !== "FunctionExpression") throw new Error(`Cannot use context switch operator "->" on ${i.type}`);
			return new __salp_bundle_m15_48(s, i);
		}
		return s;
	}
}
class __salp_bundle_m15_29 extends __salp_bundle_m15_47 {
	constructor(t, s) {
		super();
		__salp_bundle_m15_76(this, "type", "GroupExpression");
		this.expression = t, this.brackets = s;
	}
	get allExpressions() {
		return [this.expression];
	}
	setExpressionAt(t, s) {
		this.expression = s;
	}
	isStatic() {
		return this.expression.isStatic();
	}
	get isReturn() {
		return this.expression.isReturn;
	}
	get isBreak() {
		return this.expression.isBreak;
	}
	get isContinue() {
		return this.expression.isContinue;
	}
	eval() {
		return this.expression.eval();
	}
	toString() {
		return `${this.brackets[0]}${this.expression.toString()}${this.brackets[1]}`;
	}
}
class __salp_bundle_m15_30 {
	constructor(e = 0) {
		this.precedence = e;
	}
	parse(e, t) {
		const s = e.parseExpression(this.precedence);
		return e.consume("RIGHT_PARENT"), e.config.keepGroups ? new __salp_bundle_m15_29(s, "()") : s;
	}
}
class __salp_bundle_m15_71 extends __salp_bundle_m15_47 {
	constructor(t) {
		super();
		__salp_bundle_m15_76(this, "type", "ReturnExpression");
		__salp_bundle_m15_76(this, "isReturn", !0);
		this.expression = t;
	}
	get allExpressions() {
		return [this.expression];
	}
	setExpressionAt(t, s) {
		this.expression = s;
	}
	isStatic() {
		return !1;
	}
	eval() {
		return this.expression.eval();
	}
	toString() {
		return `return ${this.expression.toString()}`;
	}
}
class __salp_bundle_m15_31 {
	constructor(e = 0) {
		this.precedence = e;
	}
	parse(e, t) {
		const s = e.parseExpression(__salp_bundle_m15_72.STATEMENT + 1);
		return new __salp_bundle_m15_71(e.match("SEMICOLON", !1) ? s : new __salp_bundle_m15_13(0));
	}
}
class __salp_bundle_m15_32 extends __salp_bundle_m15_47 {
	constructor(t, s = !1) {
		super();
		__salp_bundle_m15_76(this, "type", "StaticExpression");
		this.value = t, this.isReturn = s;
	}
	get allExpressions() {
		return [];
	}
	setExpressionAt() {}
	isStatic() {
		return !0;
	}
	eval() {
		return this.value;
	}
	toString() {
		let t = this.value;
		return typeof t == "string" && (t = `'${t}'`), this.isReturn ? `return ${t}` : "" + t;
	}
}
class __salp_bundle_m15_39 extends __salp_bundle_m15_47 {
	constructor(t) {
		super();
		__salp_bundle_m15_76(this, "type", "StatementExpression");
		__salp_bundle_m15_76(this, "didReturn");
		__salp_bundle_m15_76(this, "wasLoopBroken", !1);
		__salp_bundle_m15_76(this, "wasLoopContinued", !1);
		this.expressions = t;
	}
	get allExpressions() {
		return this.expressions;
	}
	setExpressionAt(t, s) {
		this.expressions[t] = s;
	}
	get isReturn() {
		if (this.didReturn !== void 0) return this.didReturn;
		let t = 0;
		for (; t < this.expressions.length;) {
			const s = this.expressions[t];
			if (s.isBreak || s.isContinue) return !1;
			if (s.isReturn) return this.didReturn = !0, !0;
			t++;
		}
		return this.didReturn = !1, !1;
	}
	get isBreak() {
		return this.wasLoopBroken ? (this.wasLoopBroken = !1, !0) : !1;
	}
	get isContinue() {
		return this.wasLoopContinued ? (this.wasLoopContinued = !1, !0) : !1;
	}
	isStatic() {
		let t = 0;
		for (; t < this.expressions.length;) {
			if (!this.expressions[t].isStatic()) return !1;
			t++;
		}
		return !0;
	}
	eval() {
		this.didReturn = !1, this.wasLoopBroken = !1, this.wasLoopContinued = !1;
		let t = 0;
		for (; t < this.expressions.length;) {
			let s = this.expressions[t].eval();
			if (this.expressions[t].isReturn) return this.didReturn = !0, s;
			if (this.expressions[t].isContinue) {
				this.wasLoopContinued = !0;
				return;
			} else if (this.expressions[t].isBreak) {
				this.wasLoopBroken = !0;
				return;
			}
			t++;
		}
		return 0;
	}
	toString() {
		let t = "";
		for (const s of this.expressions) {
			if (s instanceof __salp_bundle_m15_10 || s instanceof __salp_bundle_m15_32 && !s.isReturn) continue;
			const n = s.toString();
			n && (t += `${n};`);
		}
		return t;
	}
}
class __salp_bundle_m15_4 {
	constructor(e = 0) {
		this.precedence = e;
	}
	findReEntryPoint(e) {
		let t = 1, s = e.lookAhead(0).getType();
		for (; s !== "EOF" && (s == "CURLY_RIGHT" ? t-- : s === "CURLY_LEFT" && t++, t !== 0);) e.consume(), s = e.lookAhead(0).getType();
	}
	parse(e, t, s) {
		if (e.config.useOptimizer && (t.isStatic() && (t = new __salp_bundle_m15_32(t.eval(), t.isReturn)), e.config.earlyReturnsSkipParsing && t.isReturn)) return e.config.earlyReturnsSkipTokenization || this.findReEntryPoint(e), new __salp_bundle_m15_39([t]);
		const n = [t];
		if (!e.match("CURLY_RIGHT", !1)) do {
			let o = e.parseExpression(this.precedence);
			if (e.config.useOptimizer) {
				if (o.isStatic()) {
					if (e.config.useAgressiveStaticOptimizer && !o.isReturn) continue;
					o = new __salp_bundle_m15_32(o.eval(), o.isReturn);
				}
				if (e.config.earlyReturnsSkipParsing && (o.isBreak || o.isContinue || o.isReturn)) return n.push(o), e.config.earlyReturnsSkipTokenization || this.findReEntryPoint(e), new __salp_bundle_m15_39(n);
			}
			n.push(o);
		} while (e.match("SEMICOLON") && !e.match("EOF") && !e.match("CURLY_RIGHT", !1));
		return e.match("SEMICOLON"), new __salp_bundle_m15_39(n);
	}
}
class __salp_bundle_m15_34 extends __salp_bundle_m15_47 {
	constructor(t) {
		super();
		__salp_bundle_m15_76(this, "type", "StringExpression");
		this.name = t;
	}
	get allExpressions() {
		return [];
	}
	setExpressionAt() {}
	isStatic() {
		return !0;
	}
	eval() {
		return this.name.substring(1, this.name.length - 1);
	}
	toString() {
		return this.name;
	}
}
class __salp_bundle_m15_2 {
	constructor(e = 0) {
		this.precedence = e;
	}
	parse(e, t) {
		return new __salp_bundle_m15_34(t.getText());
	}
}
class __salp_bundle_m15_49 extends __salp_bundle_m15_47 {
	constructor(t, s) {
		super();
		__salp_bundle_m15_76(this, "type", "FunctionExpression");
		this.name = t, this.args = s;
	}
	get allExpressions() {
		return [this.name, ...this.args];
	}
	setExpressionAt(t, s) {
		t === 0 ? this.name = s : t > 0 && (this.args[t - 1] = s);
	}
	setExecutionEnv(t) {
		this.name.setExecutionEnv(t);
	}
	get executionEnv() {
		return this.name.executionEnv;
	}
	isStatic() {
		return !1;
	}
	eval() {
		const t = [];
		let s = 0;
		for (; s < this.args.length;) t.push(this.args[s++].eval());
		const n = this.name.eval();
		if (typeof n != "function") throw new Error(`${this.name.toString()} is not callable!`);
		return n(...t);
	}
	toString() {
		let t = `${this.name.toString()}(`;
		for (let s = 0; s < this.args.length; s++) t += `${this.args[s].toString()}${s + 1 < this.args.length ? "," : ""}`;
		return `${t})`;
	}
}
class __salp_bundle_m15_9 {
	constructor(e = 0) {
		this.precedence = e;
	}
	parse(e, t, s) {
		const n = [];
		if (!t.setFunctionCall) throw new Error(`${t.type} is not callable!`);
		if (t.setFunctionCall(!0), !e.match("RIGHT_PARENT")) {
			do
				n.push(e.parseExpression());
			while (e.match("COMMA"));
			e.consume("RIGHT_PARENT");
		}
		return new __salp_bundle_m15_49(t, n);
	}
}
class __salp_bundle_m15_78 extends __salp_bundle_m15_47 {
	constructor(t, s) {
		super();
		__salp_bundle_m15_76(this, "type", "ArrayAccessExpression");
		this.name = t, this.lookup = s;
	}
	get allExpressions() {
		return [this.name, this.lookup];
	}
	setExpressionAt(t, s) {
		t === 0 ? this.name = s : t === 1 && (this.lookup = s);
	}
	isStatic() {
		return !1;
	}
	setPointer(t) {
		this.name.eval()[this.lookup.eval()] = t;
	}
	eval() {
		return this.name.eval()[this.lookup.eval()];
	}
	toString() {
		return `${this.name.toString()}[${this.lookup.toString()}]`;
	}
}
class __salp_bundle_m15_16 {
	constructor(e = 0) {
		this.precedence = e;
	}
	parse(e, t, s) {
		const n = e.parseExpression(this.precedence - 1);
		if (!t.setPointer) throw new Error(`"${t.type}" is not an array`);
		if (!e.match("ARRAY_RIGHT")) throw new Error(`No closing bracket for opening bracket "[${n.eval()}"`);
		return new __salp_bundle_m15_78(t, n);
	}
}
class __salp_bundle_m15_57 {
	constructor(e = 0) {
		this.precedence = e;
	}
	parse(e, t) {
		let s = e.parseExpression(this.precedence);
		return e.config.useOptimizer && e.config.earlyReturnsSkipTokenization && s.isReturn ? e.match("CURLY_RIGHT") : e.consume("CURLY_RIGHT"), e.config.keepGroups ? new __salp_bundle_m15_29(s, "{}") : s;
	}
}
class __salp_bundle_m15_21 extends __salp_bundle_m15_47 {
	constructor(t, s) {
		super();
		__salp_bundle_m15_76(this, "type", "LoopExpression");
		this.count = t, this.expression = s;
	}
	get allExpressions() {
		return [this.count, this.expression];
	}
	get isNoopLoop() {
		return this.count.isStatic() && this.count.eval() === 0;
	}
	setExpressionAt(t, s) {
		t === 0 ? this.count = s : t === 1 && (this.expression = s);
	}
	get isReturn() {
		return this.isNoopLoop ? !1 : this.expression.isReturn;
	}
	isStatic() {
		return this.count.isStatic() && this.expression.isStatic();
	}
	eval() {
		const t = Number(this.count.eval());
		if (t === 0) return 0;
		if (Number.isNaN(t)) throw new Error(`First loop() argument must be of type number, received "${typeof this.count.eval()}"`);
		if (t > 1024) throw new Error(`Cannot loop more than 1024x times, received "${t}"`);
		let s = 0;
		for (; s < t;) {
			s++;
			const n = this.expression.eval();
			if (this.expression.isBreak) break;
			if (this.expression.isContinue) continue;
			if (this.expression.isReturn) return n;
		}
		return 0;
	}
	toString() {
		return this.isNoopLoop ? "" : `loop(${this.count.toString()},${this.expression.toString()})`;
	}
}
class __salp_bundle_m15_22 {
	constructor(e = 0) {
		this.precedence = e;
	}
	parse(e, t) {
		e.consume("LEFT_PARENT");
		const s = [];
		if (e.match("RIGHT_PARENT")) throw new Error("loop() called without arguments");
		do
			s.push(e.parseExpression());
		while (e.match("COMMA"));
		if (e.consume("RIGHT_PARENT"), s.length !== 2) throw new Error(`There must be exactly two loop() arguments; found ${s.length}`);
		return new __salp_bundle_m15_21(s[0], s[1]);
	}
}
class __salp_bundle_m15_11 extends __salp_bundle_m15_47 {
	constructor(t, s, n) {
		super();
		__salp_bundle_m15_76(this, "type", "ForEachExpression");
		if (this.variable = t, this.arrayExpression = s, this.expression = n, !this.variable.setPointer) throw new Error(`First for_each() argument must be a variable, received "${typeof this.variable.eval()}"`);
	}
	get isReturn() {
		return this.expression.isReturn;
	}
	get allExpressions() {
		return [
			this.variable,
			this.arrayExpression,
			this.expression
		];
	}
	setExpressionAt(t, s) {
		t === 0 ? this.variable = s : t === 1 ? this.arrayExpression = s : t === 2 && (this.expression = s);
	}
	isStatic() {
		return this.variable.isStatic() && this.arrayExpression.isStatic() && this.expression.isStatic();
	}
	eval() {
		var n, i;
		const t = this.arrayExpression.eval();
		if (!Array.isArray(t)) throw new Error(`Second for_each() argument must be an array, received "${typeof t}"`);
		let s = 0;
		for (; s < t.length;) {
			(i = (n = this.variable).setPointer) == null || i.call(n, t[s++]);
			const o = this.expression.eval();
			if (this.expression.isBreak) break;
			if (this.expression.isContinue) continue;
			if (this.expression.isReturn) return o;
		}
		return 0;
	}
	toString() {
		return `for_each(${this.variable.toString()},${this.arrayExpression.toString()},${this.expression.toString()})`;
	}
}
class __salp_bundle_m15_23 {
	constructor(e = 0) {
		this.precedence = e;
	}
	parse(e, t) {
		e.consume("LEFT_PARENT");
		const s = [];
		if (e.match("RIGHT_PARENT")) throw new Error("for_each() called without arguments");
		do
			s.push(e.parseExpression());
		while (e.match("COMMA"));
		if (e.consume("RIGHT_PARENT"), s.length !== 3) throw new Error(`There must be exactly three for_each() arguments; found ${s.length}`);
		return new __salp_bundle_m15_11(s[0], s[1], s[2]);
	}
}
class __salp_bundle_m15_18 extends __salp_bundle_m15_47 {
	constructor() {
		super();
		__salp_bundle_m15_76(this, "type", "ContinueExpression");
		__salp_bundle_m15_76(this, "isContinue", !0);
	}
	get allExpressions() {
		return [];
	}
	setExpressionAt() {}
	isStatic() {
		return !1;
	}
	eval() {
		return 0;
	}
	toString() {
		return "continue";
	}
}
class __salp_bundle_m15_74 {
	constructor(e = 0) {
		this.precedence = e;
	}
	parse(e, t) {
		return new __salp_bundle_m15_18();
	}
}
class __salp_bundle_m15_20 extends __salp_bundle_m15_47 {
	constructor() {
		super();
		__salp_bundle_m15_76(this, "type", "BreakExpression");
		__salp_bundle_m15_76(this, "isBreak", !0);
	}
	get allExpressions() {
		return [];
	}
	setExpressionAt() {}
	isStatic() {
		return !1;
	}
	eval() {
		return 0;
	}
	toString() {
		return "break";
	}
}
class __salp_bundle_m15_52 {
	constructor(e = 0) {
		this.precedence = e;
	}
	parse(e, t) {
		return new __salp_bundle_m15_20();
	}
}
class __salp_bundle_m15_41 extends __salp_bundle_m15_47 {
	constructor(t) {
		super();
		__salp_bundle_m15_76(this, "type", "BooleanExpression");
		this.value = t;
	}
	get allExpressions() {
		return [];
	}
	setExpressionAt() {}
	isStatic() {
		return !0;
	}
	eval() {
		return this.value;
	}
}
class __salp_bundle_m15_5 {
	constructor(e = 0) {
		this.precedence = e;
	}
	parse(e, t) {
		return new __salp_bundle_m15_41(t.getText() === "true");
	}
}
class __salp_bundle_m15_80 {
	constructor(e = 0) {
		this.precedence = e;
	}
	parse(e, t, s) {
		return new __salp_bundle_m15_59(t, e.parseExpression(this.precedence), "==", (n, i) => n.eval() === i.eval());
	}
}
class __salp_bundle_m15_83 {
	constructor(e = 0) {
		this.precedence = e;
	}
	parse(e, t, s) {
		if (e.match("EQUALS")) return new __salp_bundle_m15_59(t, e.parseExpression(this.precedence), "!=", (n, i) => n.eval() !== i.eval());
		throw new Error("! was used as a binary operator");
	}
}
class __salp_bundle_m15_77 {
	constructor(e = 0) {
		this.precedence = e;
	}
	parse(e, t, s) {
		if (e.match("AND")) return new __salp_bundle_m15_59(t, e.parseExpression(this.precedence), "&&", (n, i) => n.eval() && i.eval());
		throw new Error("\"&\" not followed by another \"&\"");
	}
}
class __salp_bundle_m15_0 {
	constructor(e = 0) {
		this.precedence = e;
	}
	parse(e, t, s) {
		if (e.match("OR")) return new __salp_bundle_m15_59(t, e.parseExpression(this.precedence), "||", (n, i) => n.eval() || i.eval());
		throw new Error("\"|\" not followed by another \"|\"");
	}
}
class __salp_bundle_m15_81 {
	constructor(e = 0) {
		this.precedence = e;
	}
	parse(e, t, s) {
		return e.match("EQUALS") ? new __salp_bundle_m15_59(t, e.parseExpression(this.precedence), "<=", (n, i) => n.eval() <= i.eval()) : new __salp_bundle_m15_59(t, e.parseExpression(this.precedence), "<", (n, i) => n.eval() < i.eval());
	}
}
class __salp_bundle_m15_42 {
	constructor(e = 0) {
		this.precedence = e;
	}
	parse(e, t, s) {
		return e.match("EQUALS") ? new __salp_bundle_m15_59(t, e.parseExpression(this.precedence), ">=", (n, i) => n.eval() >= i.eval()) : new __salp_bundle_m15_59(t, e.parseExpression(this.precedence), ">", (n, i) => n.eval() > i.eval());
	}
}
class __salp_bundle_m15_63 extends __salp_bundle_m15_47 {
	constructor(t, s, n) {
		super();
		__salp_bundle_m15_76(this, "type", "TernaryExpression");
		__salp_bundle_m15_76(this, "leftResult");
		this.leftExpression = t, this.thenExpression = s, this.elseExpression = n;
	}
	get allExpressions() {
		return this.leftExpression.isStatic() ? [this.leftExpression, this.leftExpression.eval() ? this.thenExpression : this.elseExpression] : [
			this.leftExpression,
			this.thenExpression,
			this.elseExpression
		];
	}
	setExpressionAt(t, s) {
		t === 0 ? this.leftExpression = s : t === 1 ? this.thenExpression = s : t === 2 && (this.elseExpression = s);
	}
	get isReturn() {
		return this.leftResult === void 0 ? this.thenExpression.isReturn && this.elseExpression.isReturn : this.leftResult ? this.thenExpression.isReturn : this.elseExpression.isReturn;
	}
	get hasReturn() {
		return this.thenExpression.isReturn || this.elseExpression.isReturn;
	}
	get isContinue() {
		return this.leftResult === void 0 ? this.thenExpression.isContinue && this.elseExpression.isContinue : this.leftResult ? this.thenExpression.isContinue : this.elseExpression.isContinue;
	}
	get isBreak() {
		return this.leftResult === void 0 ? this.thenExpression.isBreak && this.elseExpression.isBreak : this.leftResult ? this.thenExpression.isBreak : this.elseExpression.isBreak;
	}
	isStatic() {
		return this.leftExpression.isStatic() && this.thenExpression.isStatic() && this.elseExpression.isStatic();
	}
	eval() {
		return this.leftResult = this.leftExpression.eval(), this.leftResult ? this.thenExpression.eval() : this.elseExpression.eval();
	}
	toString() {
		return this.elseExpression instanceof __salp_bundle_m15_10 ? `${this.leftExpression.toString()}?${this.thenExpression.toString()}` : `${this.leftExpression.toString()}?${this.thenExpression.toString()}:${this.elseExpression.toString()}`;
	}
}
class __salp_bundle_m15_14 {
	constructor(e = 0) {
		__salp_bundle_m15_76(this, "exprName", "Ternary");
		this.precedence = e;
	}
	parse(e, t, s) {
		let n = e.parseExpression(this.precedence - 1), i;
		return e.match("COLON") ? i = e.parseExpression(this.precedence - 1) : i = new __salp_bundle_m15_10(), e.config.useOptimizer && t.isStatic() ? t.eval() ? n : i : new __salp_bundle_m15_63(t, n, i);
	}
}
const __salp_bundle_m15_62 = new __salp_bundle_m15_14(__salp_bundle_m15_72.CONDITIONAL);
class __salp_bundle_m15_75 {
	constructor(e = 0) {
		this.precedence = e;
	}
	parse(e, t, s) {
		return e.match("QUESTION") ? new __salp_bundle_m15_59(t, e.parseExpression(this.precedence), "??", (n, i) => {
			var o;
			return (o = n.eval()) != null ? o : i.eval();
		}) : __salp_bundle_m15_62.parse(e, t, s);
	}
}
class __salp_bundle_m15_35 extends __salp_bundle_m15_51 {
	constructor(e) {
		super(e), this.registerPrefix("NAME", new __salp_bundle_m15_28()), this.registerPrefix("STRING", new __salp_bundle_m15_2()), this.registerPrefix("NUMBER", new __salp_bundle_m15_67()), this.registerPrefix("TRUE", new __salp_bundle_m15_5(__salp_bundle_m15_72.PREFIX)), this.registerPrefix("FALSE", new __salp_bundle_m15_5(__salp_bundle_m15_72.PREFIX)), this.registerPrefix("RETURN", new __salp_bundle_m15_31()), this.registerPrefix("CONTINUE", new __salp_bundle_m15_74()), this.registerPrefix("BREAK", new __salp_bundle_m15_52()), this.registerPrefix("LOOP", new __salp_bundle_m15_22()), this.registerPrefix("FOR_EACH", new __salp_bundle_m15_23()), this.registerInfix("QUESTION", new __salp_bundle_m15_75(__salp_bundle_m15_72.CONDITIONAL)), this.registerPrefix("LEFT_PARENT", new __salp_bundle_m15_30()), this.registerInfix("LEFT_PARENT", new __salp_bundle_m15_9(__salp_bundle_m15_72.FUNCTION)), this.registerInfix("ARRAY_LEFT", new __salp_bundle_m15_16(__salp_bundle_m15_72.ARRAY_ACCESS)), this.registerPrefix("CURLY_LEFT", new __salp_bundle_m15_57(__salp_bundle_m15_72.SCOPE)), this.registerInfix("SEMICOLON", new __salp_bundle_m15_4(__salp_bundle_m15_72.STATEMENT)), this.registerPrefix("MINUS", new __salp_bundle_m15_19(__salp_bundle_m15_72.PREFIX)), this.registerPrefix("BANG", new __salp_bundle_m15_19(__salp_bundle_m15_72.PREFIX)), this.registerInfix("PLUS", new __salp_bundle_m15_73(__salp_bundle_m15_72.SUM)), this.registerInfix("MINUS", new __salp_bundle_m15_73(__salp_bundle_m15_72.SUM)), this.registerInfix("ASTERISK", new __salp_bundle_m15_73(__salp_bundle_m15_72.PRODUCT)), this.registerInfix("SLASH", new __salp_bundle_m15_73(__salp_bundle_m15_72.PRODUCT)), this.registerInfix("EQUALS", new __salp_bundle_m15_80(__salp_bundle_m15_72.EQUALS_COMPARE)), this.registerInfix("BANG", new __salp_bundle_m15_83(__salp_bundle_m15_72.EQUALS_COMPARE)), this.registerInfix("GREATER", new __salp_bundle_m15_42(__salp_bundle_m15_72.COMPARE)), this.registerInfix("SMALLER", new __salp_bundle_m15_81(__salp_bundle_m15_72.COMPARE)), this.registerInfix("AND", new __salp_bundle_m15_77(__salp_bundle_m15_72.AND)), this.registerInfix("OR", new __salp_bundle_m15_0(__salp_bundle_m15_72.OR)), this.registerInfix("ASSIGN", new __salp_bundle_m15_73(__salp_bundle_m15_72.ASSIGNMENT));
	}
}
class __salp_bundle_m15_54 {
	constructor(e = 0) {
		this.precedence = e;
	}
	parse(e, t) {
		if (e.consume("LEFT_PARENT"), e.match("RIGHT_PARENT")) throw new Error("function() called without arguments");
		let s = [], n, i;
		do {
			const o = e.parseExpression();
			if (o instanceof __salp_bundle_m15_34) i ? s.push(o.eval()) : i = o.eval();
			else if (o instanceof __salp_bundle_m15_39 || o instanceof __salp_bundle_m15_29) n = o;
			else throw new Error(`Unexpected expresion: found "${o.constructor.name}"`);
		} while (e.match("COMMA"));
		if (e.consume("RIGHT_PARENT"), !i) throw new Error(`Missing function() name (argument 1); found "${i}"`);
		if (!n) throw new Error(`Missing function() body (argument ${s.length + 2})`);
		if (e.lookAhead(0).getType() !== "SEMICOLON") throw new Error("Missing semicolon after function expression");
		return new __salp_bundle_m15_6(e.functions, i, s, n);
	}
}
class __salp_bundle_m15_6 extends __salp_bundle_m15_47 {
	constructor(t, s, n, i) {
		super();
		__salp_bundle_m15_76(this, "type", "CustomFunctionExpression");
		this.functionBody = i, t.set(s.toLowerCase(), [n, i instanceof __salp_bundle_m15_29 ? i.allExpressions[0].toString() : i.toString()]);
	}
	get allExpressions() {
		return [this.functionBody];
	}
	setExpressionAt(t, s) {
		this.functionBody = s;
	}
	get isReturn() {
		return !1;
	}
	isStatic() {
		return !0;
	}
	eval() {
		return 0;
	}
}
class __salp_bundle_m15_15 extends __salp_bundle_m15_47 {
	constructor(t, s) {
		super();
		__salp_bundle_m15_76(this, "type", "PostfixExpression");
		this.expression = t, this.tokenType = s;
	}
	get allExpressions() {
		return [this.expression];
	}
	setExpressionAt(t, s) {
		this.expression = s;
	}
	isStatic() {
		return this.expression.isStatic();
	}
	eval() {
		switch (this.tokenType) {}
	}
}
const __salp_bundle_m15_43 = /* @__PURE__ */ Object.freeze(/* @__PURE__ */ Object.defineProperty({
	__proto__: null,
	ArrayAccessExpression: __salp_bundle_m15_78,
	BooleanExpression: __salp_bundle_m15_41,
	BreakExpression: __salp_bundle_m15_20,
	ContinueExpression: __salp_bundle_m15_18,
	ForEachExpression: __salp_bundle_m15_11,
	FunctionExpression: __salp_bundle_m15_49,
	GenericOperatorExpression: __salp_bundle_m15_59,
	GroupExpression: __salp_bundle_m15_29,
	LoopExpression: __salp_bundle_m15_21,
	NameExpression: __salp_bundle_m15_56,
	NumberExpression: __salp_bundle_m15_13,
	PostfixExpression: __salp_bundle_m15_15,
	PrefixExpression: __salp_bundle_m15_86,
	ReturnExpression: __salp_bundle_m15_71,
	StatementExpression: __salp_bundle_m15_39,
	StaticExpression: __salp_bundle_m15_32,
	StringExpression: __salp_bundle_m15_34,
	TernaryExpression: __salp_bundle_m15_63,
	VoidExpression: __salp_bundle_m15_10
}, Symbol.toStringTag, { value: "Module" }));
class __salp_bundle_m15_8 {
	constructor(e = {}, t = {}) {
		__salp_bundle_m15_76(this, "expressionCache", {});
		__salp_bundle_m15_76(this, "totalCacheEntries", 0);
		__salp_bundle_m15_76(this, "executionEnvironment");
		__salp_bundle_m15_76(this, "parser");
		this.config = t, t.useOptimizer === void 0 && (this.config.useOptimizer = !0), t.useCache === void 0 && (this.config.useCache = !0), t.earlyReturnsSkipParsing === void 0 && (this.config.earlyReturnsSkipParsing = !0), t.earlyReturnsSkipTokenization === void 0 && (this.config.earlyReturnsSkipTokenization = !0), t.convertUndefined === void 0 && (this.config.convertUndefined = !1), this.parser = new __salp_bundle_m15_35({
			...this.config,
			tokenizer: void 0
		}), this.updateExecutionEnv(e, t.assumeFlatEnvironment);
	}
	updateConfig(e) {
		e = Object.assign(this.config, e), e.tokenizer && this.parser.setTokenizer(e.tokenizer), this.parser.updateConfig({
			...this.config,
			tokenizer: void 0
		}), this.executionEnvironment.updateConfig(e);
	}
	updateExecutionEnv(e, t = !1) {
		this.executionEnvironment = new __salp_bundle_m15_1(e, {
			useRadians: this.config.useRadians,
			convertUndefined: this.config.convertUndefined,
			isFlat: t,
			variableHandler: this.config.variableHandler
		}), this.parser.setExecutionEnvironment(this.executionEnvironment);
	}
	clearCache() {
		this.expressionCache = {}, this.totalCacheEntries = 0;
	}
	execute(e) {
		this.parser.setExecutionEnvironment(this.executionEnvironment);
		const s = this.parse(e).eval();
		return s === void 0 ? 0 : typeof s == "boolean" ? Number(s) : s;
	}
	executeAndCatch(e) {
		try {
			return this.execute(e);
		} catch {
			return 0;
		}
	}
	parse(e) {
		var s, n, i;
		if ((s = this.config.useCache) == null || s) {
			const o = this.expressionCache[e];
			if (o) return o;
		}
		this.parser.init(e);
		let t = this.parser.parseExpression();
		return ((n = this.config.useOptimizer) != null ? n : !0) && t.isStatic() && (t = new __salp_bundle_m15_32(t.eval())), ((i = this.config.useCache) == null || i) && (this.totalCacheEntries > (this.config.maxCacheSize || 256) && this.clearCache(), this.expressionCache[e] = t, this.totalCacheEntries++), t;
	}
	rearrangeOptimally(e) {
		let t;
		do
			t = e.toString(), e = e.walk((s) => {
				if (s instanceof __salp_bundle_m15_59) {
					let n = s.allExpressions[0], i = s.allExpressions[1];
					if (n instanceof __salp_bundle_m15_59 && i.isStatic()) {
						let o = n.allExpressions[1], p = n.allExpressions[0];
						if ((n.operator === "+" || n.operator === "*") && !p.isStatic() && !(p instanceof __salp_bundle_m15_59) && o.isStatic()) {
							let c = p;
							p = o, o = c;
						}
						if (!o.isStatic()) {
							if (s.operator === "+" && n.operator === "+") {
								const c = new __salp_bundle_m15_59(p, i, "+", __salp_bundle_m15_68);
								return new __salp_bundle_m15_59(c, o, "+", __salp_bundle_m15_68);
							}
							if (s.operator === "-" && n.operator === "-") {
								const c = new __salp_bundle_m15_59(p, i, "-", __salp_bundle_m15_17);
								return new __salp_bundle_m15_59(c, o, "-", __salp_bundle_m15_17);
							}
							if (s.operator === "*" && n.operator === "*") {
								const c = new __salp_bundle_m15_59(p, i, "*", __salp_bundle_m15_12);
								return new __salp_bundle_m15_59(c, o, "*", __salp_bundle_m15_12);
							}
							if (s.operator === "/" && n.operator === "*") {
								const c = new __salp_bundle_m15_59(p, i, "/", __salp_bundle_m15_60);
								return new __salp_bundle_m15_59(c, o, "*", __salp_bundle_m15_12);
							}
							if (s.operator === "-" && n.operator === "+") {
								const c = new __salp_bundle_m15_59(p, i, "-", __salp_bundle_m15_17);
								return new __salp_bundle_m15_59(c, o, "+", __salp_bundle_m15_68);
							}
							if (s.operator === "+" && n.operator === "-") {
								const c = new __salp_bundle_m15_59(p, i, "+", __salp_bundle_m15_68);
								return new __salp_bundle_m15_59(c, o, "-", __salp_bundle_m15_17);
							}
						}
					}
				}
			});
		while (e.toString() !== t);
		return e;
	}
	resolveStatic(e) {
		return e = this.rearrangeOptimally(e), e = e.walk((t) => {
			if (!(t instanceof __salp_bundle_m15_34) && t.isStatic()) return new __salp_bundle_m15_32(t.eval());
		}), e = e.walk((t) => {
			if (t instanceof __salp_bundle_m15_59) {
				switch (t.operator) {
					case "+":
					case "-": {
						const s = t.allExpressions.find((i) => i.isStatic() && i.eval() === 0), n = t.allExpressions[0] === s;
						if (s) {
							const i = t.allExpressions.find((o) => o !== s);
							return t.operator === "-" && n && i ? new __salp_bundle_m15_86("MINUS", i) : i;
						}
						break;
					}
					case "*": {
						if (t.allExpressions.find((i) => i.isStatic() && i.eval() === 0)) return new __salp_bundle_m15_32(0);
						const n = t.allExpressions.find((i) => i.isStatic() && i.eval() === 1);
						if (n) return t.allExpressions.find((o) => o !== n);
					}
					case "/": {
						const s = t.allExpressions[0], n = t.allExpressions[1];
						if (n.isStatic() && n.eval() === 1) return s;
						if (s.isStatic() && s.eval() === 0) return new __salp_bundle_m15_32(0);
						break;
					}
				}
			}
		}), e;
	}
	minimize(e) {
		e = this.resolveStatic(e);
		const t = /* @__PURE__ */ new Map([
			["query.", "q."],
			["variable.", "v."],
			["context.", "c."],
			["temp.", "t."]
		]);
		e = e.walk((n) => {
			if (n instanceof __salp_bundle_m15_56) {
				const i = n.toString();
				for (const [o, p] of t) i.startsWith(o) && n.setName(i.replace(o, p));
				return n;
			}
		});
		const s = /* @__PURE__ */ new Map();
		return e = e.walk((n) => {
			if (n instanceof __salp_bundle_m15_56) {
				const i = n.toString();
				if (!i.startsWith("v.") && !i.startsWith("t.") || i.length === 3) return;
				const o = i.startsWith("v.") ? "v." : "t.";
				if (s.has(i)) n.setName(s.get(i));
				else {
					const p = `${o}v${s.size}`;
					s.set(i, p), n.setName(p);
				}
				return n;
			}
		}), e;
	}
	getParser() {
		return this.parser;
	}
}
function __salp_bundle_m15_58(r) {
	if (r instanceof __salp_bundle_m15_71) return new __salp_bundle_m15_29(r.allExpressions[0], "()");
	if (!(r instanceof __salp_bundle_m15_39) || r.allExpressions.length > 1) return r;
	const e = r.allExpressions[0];
	return e instanceof __salp_bundle_m15_71 ? new __salp_bundle_m15_29(e.allExpressions[0], "()") : r;
}
class __salp_bundle_m15_36 extends __salp_bundle_m15_35 {
	constructor(t) {
		super(t);
		__salp_bundle_m15_76(this, "functions", /* @__PURE__ */ new Map());
		__salp_bundle_m15_76(this, "classes", /* @__PURE__ */ new Map());
		this.registerPrefix("FUNCTION", new __salp_bundle_m15_54());
	}
	reset() {
		this.functions.clear();
	}
}
class __salp_bundle_m15_37 {
	constructor(e) {
		__salp_bundle_m15_76(this, "parser");
		this.parser = new __salp_bundle_m15_36({
			useCache: !1,
			useOptimizer: !0,
			useAgressiveStaticOptimizer: !0,
			keepGroups: !0,
			earlyReturnsSkipParsing: !1,
			earlyReturnsSkipTokenization: !1
		}), this.parser.setExecutionEnvironment(new __salp_bundle_m15_1(this.parser, e)), this.parser.setTokenizer(new __salp_bundle_m15_50(/* @__PURE__ */ new Set(["function"])));
	}
	get functions() {
		return this.parser.functions;
	}
	parse(e) {
		return this.parser.init(e.replace(/\"/g, "'")), this.parser.parseExpression();
	}
	transform(e) {
		const t = new __salp_bundle_m15_8({}, {
			useCache: !1,
			keepGroups: !0,
			useOptimizer: !0,
			useAgressiveStaticOptimizer: !0,
			earlyReturnsSkipParsing: !0,
			earlyReturnsSkipTokenization: !1
		});
		let s = 0, n = t.parse(e), i = !1;
		n instanceof __salp_bundle_m15_39 && (i = !0);
		let o = !1;
		n = n.walk((c) => {
			var z, H, q, Q, Y;
			if (c.type !== "FunctionExpression" || !((H = (z = c.name.name).startsWith) != null && H.call(z, "f.")) && !((Q = (q = c.name.name).startsWith) != null && Q.call(q, "function."))) return;
			const he = c.name.name.replace(/(f|function)\./g, ""), ue = c.args;
			let [G, C] = (Y = this.functions.get(he)) != null ? Y : [];
			if (!C || !G) return;
			// Inspect names without walk(), which reassigns every child and can
			// reject a context switch even in a branch discarded by the optimizer.
			function protectTemporary(node) {
				if (node instanceof __salp_bundle_m15_56 && /^(t|temp)\./.test(node.name)) node.setName(node.name.replace(/^(t|temp)\./, "outer_temp."));
			}
			C = C.replace(/(a|arg)\.(\w+)/g, (x, m, f) => {
				const argument = ue[G.indexOf(f)];
				if (argument) {
					protectTemporary(argument);
					argument.some(protectTemporary);
				}
				const source = argument?.toString() ?? "0";
				return argument instanceof __salp_bundle_m15_59 || argument instanceof __salp_bundle_m15_63 ? `(${source})` : source;
			});
			let v = __salp_bundle_m15_58(t.parse(C));
			if (v instanceof __salp_bundle_m15_39) {
				const x = v.allExpressions.some((f) => f instanceof __salp_bundle_m15_71), m = x || v.some((f) => f instanceof __salp_bundle_m15_71);
				v = t.parse(`({${C}}+${m ? x ? "t.return_value" : "(t.return_value??0)" : "0"})`), o = !0;
			}
			const B = /* @__PURE__ */ new Map();
			return v = v.walk((x) => {
				if (x instanceof __salp_bundle_m15_56) {
					let f = x.toString().split(".");
					const E = f.shift(), [y, ...b] = f, D = b.length > 0 ? "." + b.join(".") : "";
					if (E === "t" || E === "temp") {
						let L = B.get(y);
						L || (L = `t.__scvar${s++}`, B.set(y, L)), x.setName(`${L}${D}`);
					} else E === "outer_temp" && x.setName(`t.${y}${D}`);
					return;
				} else if (x instanceof __salp_bundle_m15_71) {
					const m = new __salp_bundle_m15_56(t.getParser().executionEnv, "t.return_value"), f = x.allExpressions[0];
					return new __salp_bundle_m15_59(m, f, "=", () => {
						m.setPointer(f.eval());
					});
				} else if (x instanceof __salp_bundle_m15_39) {
					const m = [];
					for (let f = 0; f < x.allExpressions.length; f++) {
						const E = x.allExpressions[f];
						if (E instanceof __salp_bundle_m15_63 && E.hasReturn) {
							__salp_bundle_m15_65(E, x.allExpressions.slice(f + 1)), m.push(E);
							break;
						} else if (E.isReturn) {
							m.push(E);
							break;
						}
						m.push(E);
					}
					return new __salp_bundle_m15_39(m);
				}
			}), v;
		});
		const p = t.parse(n.toString());
		return t.resolveStatic(p), !i && o ? `return ${p.toString()};` : p.toString();
	}
	reset() {
		this.functions.clear();
	}
}
function __salp_bundle_m15_65(r, e) {
	if (r.isReturn) return;
	const t = r.allExpressions[2].isReturn ? 1 : 2, s = r.allExpressions[t];
	s instanceof __salp_bundle_m15_10 || (s instanceof __salp_bundle_m15_29 && s.allExpressions[0] instanceof __salp_bundle_m15_39 ? e.unshift(...s.allExpressions) : e.unshift(s)), e.length > 0 && r.setExpressionAt(t, new __salp_bundle_m15_29(new __salp_bundle_m15_39(e), "{}"));
}
/** Custom Molang functions from `molang/` and syntax tree scripts from `scripts/molang/`. */
const __salp_bundle_m14_0 = (log) => ({ fileType, projectConfig, options, console, jsRuntime }) => {
	const functions = new __salp_bundle_m15_37({});
	/** What strings became: projects repeat most of them. */
	const compiled = new Map();
	const scripts = [];
	const folders = ["behaviorPack", "resourcePack"].map((pack) => `${projectConfig.resolvePackPath(pack, "molang")}/`);
	const scriptFolder = `${projectConfig.resolvePackPath("behaviorPack", "scripts/molang")}/`;
	const isMolang = (path) => path.endsWith(".molang") && folders.some((folder) => path.startsWith(folder));
	const isScript = (path) => path.startsWith(scriptFolder);
	const include = {
		...__salp_bundle_m9_5,
		...options.include
	};
	const locations = (path) => include[fileType.getId(path)];
	const compile = (path, source) => {
		// Commands and events of animations share their place with Molang.
		if (source[0] === "/" || source[0] === "@") return source;
		const known = compiled.get(source);
		if (known !== undefined) return known;
		const failed = (error) => console.error(`${path}: Molang "${source}": ${error}`);
		let result = source;
		if (scripts.length > 0) {
			try {
				let expression = functions.parse(source);
				for (const script of scripts) expression = expression.walk(script);
				result = expression.toString();
			} catch (error) {
				failed(error);
			}
		}
		try {
			const transformed = functions.transform(result);
			// A script can answer differently each time.
			if (scripts.length === 0) compiled.set(source, transformed);
			return transformed;
		} catch (error) {
			failed(error);
			return result;
		}
	};
	return {
		ignore: (path) => !isMolang(path) && !isScript(path) && !locations(path),
		transformPath: (path) => isMolang(path) || isScript(path) ? null : undefined,
		async read(path, file) {
			if (isMolang(path) || isScript(path)) return (await file?.getFile())?.text();
			if (path.endsWith(".json")) return __salp_bundle_m10_5(path, file, console);
		},
		async load(path, content) {
			if (isMolang(path)) {
				compiled.clear();
				functions.parse(content);
			} else if (isScript(path)) {
				try {
					const module = await jsRuntime.run(path, { console }, content);
					if (typeof module.__default__ === "function") {
						compiled.clear();
						scripts.push(module.__default__);
					}
				} catch (error) {
					log.fail(`cannot run Molang script ${path}: ${error}`);
				}
			}
		},
		require(path) {
			if (!locations(path)) return;
			return [
				projectConfig.resolvePackPath("behaviorPack", "scripts/molang/**/*.[jt]s"),
				projectConfig.resolvePackPath("behaviorPack", "molang/**/*.molang"),
				projectConfig.resolvePackPath("resourcePack", "molang/**/*.molang")
			];
		},
		transform(path, content) {
			for (const location of locations(path) ?? []) {
				__salp_bundle_m7_4(location, content, (value) => typeof value === "string" ? compile(path, value) : value);
			}
		}
	};
};
/** `.ts` files become `.js`; declaration files are omitted. */
function __salp_bundle_m16_0(transpile) {
	return ({ options, getFileMetadata }) => ({
		ignore: (path) => !path.endsWith(".ts"),
		transformPath(path) {
			if (path.endsWith(".d.ts")) return null;
			if (path.endsWith(".ts")) return `${path.slice(0, -3)}.js`;
		},
		async read(_path, file) {
			return (await file?.getFile())?.text();
		},
		load(path, content) {
			// An earlier generator may already have replaced the source with plain text.
			if (getFileMetadata(path).get("salp:generatorOutput")) return;
			if (typeof content === "string") return transpile(path, content, !!options.inlineSourceMap);
		},
		finalizeBuild(_path, content) {
			// Components and commands are no longer text and write themselves.
			if (typeof content === "string") return content;
		}
	});
}
// The project description plugins query: config.json, pack types and file types.
class __salp_bundle_m17_1 {
	data;
	constructor(data) {
		this.data = data;
	}
	get() {
		return this.data;
	}
	getRelativePackRoot(id) {
		const pack = __salp_bundle_m9_2.find((type) => type.id === id);
		return this.data.packs?.[id] ?? (pack && `./${pack.defaultPackPath}`);
	}
	getAbsolutePackRoot(id) {
		return this.resolvePackPath(id);
	}
	resolvePackPath(id, path) {
		return __salp_bundle_m6_5(id ? this.getRelativePackRoot(id) : ".", path);
	}
	getAvailablePacks() {
		return Object.fromEntries(Object.keys(this.data.packs ?? {}).map((id) => [id, this.resolvePackPath(id)]));
	}
	getAvailablePackPaths() {
		return Object.values(this.getAvailablePacks());
	}
}
class __salp_bundle_m17_7 {
	all = __salp_bundle_m9_2;
	/** Deepest first, so a pack inside another one keeps its files. */
	roots;
	constructor(config) {
		this.roots = Object.entries(config.getAvailablePacks()).map(([id, root]) => [id, root.replace(/^\.?\/?$|\/$/, "")]).sort(([, left], [, right]) => right.length - left.length);
	}
	getFromId(id) {
		return this.all.find((type) => type.id === id);
	}
	get(path) {
		const pack = this.roots.find(([, root]) => __salp_bundle_m6_1(path, root));
		return pack && this.getFromId(pack[0]);
	}
	getId(path) {
		return this.get(path)?.id ?? "unknown";
	}
}
function __salp_bundle_m17_0(value) {
	return value === undefined ? [] : Array.isArray(value) ? value : [value];
}
class __salp_bundle_m17_5 {
	config;
	added = new Set();
	rules;
	/** The rules a file with an extension can match, in order. */
	byExtension = new Map();
	found = new Map();
	constructor(config) {
		this.config = config;
	}
	get all() {
		return [...__salp_bundle_m9_3, ...this.added];
	}
	addPluginFileType(type) {
		this.added.add(type);
		this.reset();
		return { dispose: () => {
			this.added.delete(type);
			this.reset();
		} };
	}
	reset() {
		this.rules = undefined;
		this.byExtension.clear();
		this.found.clear();
	}
	rule(type) {
		const { packType, scope, matcher } = type.detect;
		const packs = packType === undefined ? [undefined] : __salp_bundle_m17_0(packType);
		const resolve = (patterns) => packs.flatMap((pack) => patterns.map((pattern) => this.config.resolvePackPath(pack, pattern)));
		if (scope) {
			const scopes = resolve(__salp_bundle_m17_0(scope));
			return {
				type,
				matches: (path) => scopes.some((scope) => path.startsWith(scope))
			};
		}
		const include = resolve(__salp_bundle_m17_0(matcher).filter((pattern) => !pattern.startsWith("!")));
		const exclude = resolve(__salp_bundle_m17_0(matcher).flatMap((pattern) => pattern.startsWith("!") ? [pattern.slice(1)] : []));
		return {
			type,
			matches: (path) => __salp_bundle_m2_6(path, include) && !__salp_bundle_m2_6(path, exclude)
		};
	}
	allRules() {
		return this.rules ??= this.all.map((type) => this.rule(type));
	}
	rulesFor(extension) {
		let rules = this.byExtension.get(extension);
		if (!rules) {
			rules = this.allRules().filter(({ type }) => type.detect.fileExtensions?.includes(extension) ?? true);
			this.byExtension.set(extension, rules);
		}
		return rules;
	}
	/** The first type `path` belongs to, or the one with id `search`. */
	get(path, search, checkExtension = true) {
		const extension = path ? __salp_bundle_m6_3(path) : "";
		if (!path || !extension) return;
		if (search !== undefined) {
			const named = this.all.find((type) => type.id === search);
			if (named) return named;
		}
		const key = checkExtension ? path : `${path}*`;
		if (!this.found.has(key)) {
			const rules = checkExtension ? this.rulesFor(extension) : this.allRules();
			this.found.set(key, rules.find((rule) => rule.matches(path))?.type);
		}
		return this.found.get(key);
	}
	getId(path) {
		return this.get(path)?.id ?? "unknown";
	}
	getIds() {
		return this.all.map((type) => type.id);
	}
	isJsonFile(path) {
		const language = this.get(path)?.meta?.language;
		return language ? language === "json" : path.endsWith(".json");
	}
}
const __salp_bundle_m18_5 = Object.getPrototypeOf(async function() {}).constructor;
/** What a script without `export` assigned to `module.exports`, if anything. */
function __salp_bundle_m18_6(exports) {
	const assigned = typeof exports === "function" || Object.keys(exports ?? {}).length > 0;
	if (!assigned) return {};
	// Compiled ES modules mark themselves and keep their default export apart.
	return {
		...exports,
		__default__: exports.__esModule ? exports.default : exports
	};
}
class __salp_bundle_m18_1 {
	host;
	files;
	evaluated = new Map();
	provided = new Map();
	constructor(host, files, provided = {}) {
		this.host = host;
		this.files = files;
		for (const name in provided) this.registerModule(name, provided[name]);
	}
	registerModule(name, module) {
		this.provided.set(name, module);
	}
	deleteModule(name) {
		this.provided.delete(name);
	}
	clearCache() {
		this.evaluated.clear();
	}
	/** The exports of the module at `path`; its default export is `__default__`. */
	run(path, environment = {}, source) {
		return this.evaluate(path, environment, source, []);
	}
	async evaluate(path, environment, source, importers) {
		const evaluated = this.evaluated.get(path);
		if (evaluated) return evaluated;
		if (importers.includes(path)) {
			throw new Error(`modules import each other: ${[...importers, path].join(" -> ")}`);
		}
		const file = source ?? await this.files.readFile(path);
		const text = typeof file === "string" ? file : await file.text();
		const commonJs = { exports: {} };
		const scope = {
			...environment,
			module: commonJs,
			exports: commonJs.exports,
			require: (name) => this.require(name, path, environment, [...importers, path])
		};
		try {
			// In a block, a module can declare names that are in its scope.
			const body = `{${this.host.call("module", path, text)}\n}//# sourceURL=${encodeURI(path)}`;
			const run = new __salp_bundle_m18_5(...Object.keys(scope), body);
			const exported = await run(...Object.values(scope));
			const module = Object.keys(exported).length > 0 ? exported : __salp_bundle_m18_6(commonJs.exports);
			this.evaluated.set(path, module);
			return module;
		} catch (error) {
			throw new Error(`Error in ${path}: ${error}`);
		}
	}
	async require(name, from, environment, importers) {
		const provided = this.provided.get(name);
		if (provided) return typeof provided === "function" ? provided(environment) : provided;
		if (name.startsWith("https://")) {
			throw new Error(`cannot download ${name} during a build; add the module to the project`);
		}
		const path = name.startsWith(".") ? __salp_bundle_m6_5(__salp_bundle_m6_4(from), name) : name;
		const extension = __salp_bundle_m6_3(path);
		const read = (candidate) => this.files.readFile(candidate).catch(() => undefined);
		if (extension === ".json") {
			const file = await read(path);
			if (file) {
				const json = __salp_bundle_m5_5(await file.text());
				return {
					...json,
					__default__: json
				};
			}
		}
		const candidates = [`${path}.ts`, `${path}.js`];
		if (extension === ".ts" || extension === ".js") candidates.unshift(path);
		for (const candidate of candidates) {
			const file = await read(candidate);
			if (file) return this.evaluate(candidate, environment, file, importers);
		}
		throw new Error(`cannot find module "${name}"`);
	}
}
function __salp_bundle_m19_2(text) {
	const bytes = [];
	for (const char of text) {
		const code = char.codePointAt(0);
		if (code < 128) bytes.push(code);
		else if (code < 2048) bytes.push(192 | code >> 6, 128 | code & 63);
		else if (code >= 55296 && code < 57344) bytes.push(239, 191, 189);
		else if (code < 65536) {
			bytes.push(224 | code >> 12, 128 | code >> 6 & 63, 128 | code & 63);
		} else {
			bytes.push(240 | code >> 18, 128 | code >> 12 & 63, 128 | code >> 6 & 63, 128 | code & 63);
		}
	}
	return Uint8Array.from(bytes);
}
let __salp_bundle_m19_0;
/** `Blob` and `File`. One text part, the usual case, is never re-encoded. */
class __salp_bundle_m19_3 {
	name;
	parts;
	type;
	constructor(parts = [], name = "", options = {}) {
		this.name = name;
		this.parts = Array.from(parts, (part) => {
			if (typeof part === "string" || part instanceof __salp_bundle_m19_3) return part;
			if (ArrayBuffer.isView(part)) return new Uint8Array(part.buffer, part.byteOffset, part.byteLength).slice();
			return part instanceof ArrayBuffer ? new Uint8Array(part).slice() : String(part);
		});
		this.type = options.type ?? name?.type ?? "";
	}
	bytes() {
		const chunks = this.parts.map((part) => {
			if (typeof part === "string") return __salp_bundle_m19_2(part);
			if (part instanceof __salp_bundle_m19_3) return part.bytes();
			return part;
		});
		const joined = new Uint8Array(chunks.reduce((length, chunk) => length + chunk.length, 0));
		let offset = 0;
		for (const chunk of chunks) {
			joined.set(chunk, offset);
			offset += chunk.length;
		}
		return joined;
	}
	get size() {
		return this.bytes().length;
	}
	async text() {
		const [part] = this.parts;
		const text = this.parts.length === 1 && typeof part === "string" ? part : __salp_bundle_m19_0(this.bytes());
		return text.replace(/^\ufeff/, "");
	}
	async arrayBuffer() {
		return this.bytes().buffer;
	}
}
/** The size of a PNG or JPEG, which is all plugins read of an image. */
function __salp_bundle_m19_1(bytes) {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (bytes.length >= 24 && view.getUint32(0) === 0x89504e47 && view.getUint32(12) === 0x49484452) {
		return {
			width: view.getUint32(16),
			height: view.getUint32(20)
		};
	}
	if (bytes.length < 4 || view.getUint16(0) !== 65496) return;
	for (let at = 2; at + 9 <= bytes.length && bytes[at] === 255;) {
		const marker = bytes[at + 1];
		if (marker === 255) {
			at++;
			continue;
		}
		// Start-of-frame markers, without the tables that share their range.
		if (marker >= 192 && marker <= 207 && ![
			196,
			200,
			204
		].includes(marker)) {
			return {
				width: view.getUint16(at + 7),
				height: view.getUint16(at + 5)
			};
		}
		at += 2 + view.getUint16(at + 2);
	}
}
async function __salp_bundle_m19_4(file) {
	const size = __salp_bundle_m19_1(new Uint8Array(await file.arrayBuffer()));
	if (!size?.width || !size.height) throw new TypeError("the image is not a readable PNG or JPEG");
	return {
		...size,
		close() {}
	};
}
function __salp_bundle_m19_5(host, log) {
	const randomBytes = host.randomBytes;
	if (!randomBytes || !host.decodeText) return;
	__salp_bundle_m19_0 = host.decodeText;
	const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
	Object.assign(globalThis, {
		self: globalThis,
		console: log,
		File: __salp_bundle_m19_3,
		Blob: __salp_bundle_m19_3,
		TextEncoder: class {
			encode = (text = "") => __salp_bundle_m19_2(text);
		},
		TextDecoder: class {
			decode = (bytes = new ArrayBuffer(0)) => __salp_bundle_m19_0(ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes)).replace(/^\ufeff/, "");
		},
		crypto: {
			getRandomValues(array) {
				const view = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
				view.set(randomBytes(view.length));
				return array;
			},
			randomUUID() {
				const bytes = randomBytes(16);
				bytes[6] = bytes[6] & 15 | 64;
				bytes[8] = bytes[8] & 63 | 128;
				return hex(bytes).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
			}
		},
		createImageBitmap: __salp_bundle_m19_4
	});
}
// Dash, bridge.'s compiler, reduced to one full build that returns its outputs.
// Ported from bridge-core/dash-compiler 0.13.0; see README.md.
/** Extensions released before this had `load` instead of `read`. */
const __salp_bundle_m0_15 = 1637595273e3;
/** Salp's profiles decide where packs end up; production leaves out GameTests. */
const __salp_bundle_m0_18 = ({ options, projectConfig }) => {
	const tests = projectConfig.resolvePackPath("behaviorPack", "scripts/gametests/");
	return { transformPath: (path) => options.mode === "production" && path.startsWith(tests) ? null : undefined };
};
function __salp_bundle_m0_5(host, log) {
	const services = {
		log,
		sha1: (text) => host.call("sha1", text, ""),
		registered: new Map()
	};
	return {
		simpleRewrite: __salp_bundle_m0_18,
		rewriteForPackaging: __salp_bundle_m0_18,
		moLang: __salp_bundle_m14_0(log),
		molang: __salp_bundle_m14_0(log),
		entityIdentifierAlias: __salp_bundle_m10_0,
		customEntityComponents: __salp_bundle_m12_6("entity", services),
		customItemComponents: __salp_bundle_m12_6("item", services),
		customBlockComponents: __salp_bundle_m12_6("block", services),
		customCommands: __salp_bundle_m8_3(log),
		typeScript: __salp_bundle_m16_0((path, source, mapped) => {
			try {
				return host.call(mapped ? "transpile-mapped" : "transpile", path, source);
			} catch (error) {
				log.fail(`cannot transpile ${path}: ${error}`);
				return "";
			}
		}),
		// Minecraft does not need contents.json, and Dash writes the list over other files.
		contentsFile: () => ({}),
		formatVersionCorrection: __salp_bundle_m10_4,
		generatorScripts: __salp_bundle_m13_8(log),
		floatPropertyTruncationFix: __salp_bundle_m10_2
	};
}
/** The compiler plugins of the extensions in the project, by name. */
async function __salp_bundle_m0_33(files) {
	const plugins = new Map();
	for (const root of [".bridge/extensions", "extensions"]) {
		const folders = await files.readdir(root).catch(() => []);
		const manifests = await Promise.all(folders.filter(({ kind }) => kind === "directory").map(async ({ name }) => {
			const folder = __salp_bundle_m6_5(root, name);
			const entries = await files.readdir(folder);
			const manifest = entries.some((entry) => entry.name === "manifest.json") ? await files.readJson(`${folder}/manifest.json`) : undefined;
			return {
				folder,
				manifest
			};
		}));
		for (const { folder, manifest } of manifests) {
			for (const [name, path] of Object.entries(manifest?.compiler?.plugins ?? {})) {
				const legacy = manifest.releaseTimestamp < __salp_bundle_m0_15;
				plugins.set(name, {
					path: __salp_bundle_m6_5(folder, path),
					legacy
				});
			}
		}
	}
	return plugins;
}
async function __salp_bundle_m0_32(input, host) {
	const request = JSON.parse(input);
	const log = new __salp_bundle_m4_1();
	__salp_bundle_m19_5(host, log);
	const previousNormalizer = __salp_bundle_m5_6((text) => host.call("json", text, ""));
	try {
		return await __salp_bundle_m0_12(request, host, log);
	} finally {
		__salp_bundle_m5_6(previousNormalizer);
	}
}
async function __salp_bundle_m0_12(request, host, log) {
	const settings = __salp_bundle_m5_5(request.config);
	// Plugins expect the form bridge. writes.
	for (const id in settings.packs) settings.packs[id] = `./${__salp_bundle_m6_5(settings.packs[id])}`;
	const projectConfig = new __salp_bundle_m17_1(settings);
	const used = settings.compiler.plugins.map((plugin) => Array.isArray(plugin) ? plugin : [plugin, {}]);
	const suffixes = used.find(([name]) => name === "simpleRewrite")?.[1]?.packNameSuffix;
	const packs = Object.entries(projectConfig.getAvailablePacks()).map(([id, path]) => {
		const root = path.replace(/^\.?\/?$|\/$/, "");
		const suffix = __salp_bundle_m9_2.find((type) => type.id === id)?.defaultPackPath;
		return {
			id,
			root,
			suffixes: [suffix, suffixes?.[id]].filter(Boolean)
		};
	});
	const project = new __salp_bundle_m3_11(host);
	const compiled = new __salp_bundle_m3_7(project, packs, log);
	const compiler = new __salp_bundle_m1_4(request, project, compiled, log);
	const molangModule = {
		Molang: __salp_bundle_m15_8,
		...__salp_bundle_m15_43
	};
	const jsRuntime = new __salp_bundle_m18_1(host, project, {
		"@molang/expressions": __salp_bundle_m15_43,
		"@molang/core": { Molang: __salp_bundle_m15_8 },
		molang: molangModule,
		"@bridge/compiler": { mode: request.mode }
	});
	const context = {
		...compiler.services(),
		jsRuntime,
		console: log,
		fileSystem: project,
		outputFileSystem: compiled,
		projectConfig,
		projectRoot: ".",
		packType: new __salp_bundle_m17_7(projectConfig),
		fileType: new __salp_bundle_m17_5(projectConfig),
		// A blank one chooses nothing.
		targetVersion: settings.targetVersion?.trim() || undefined,
		hasComMojangDirectory: true,
		jsonStringifyWithFloatFix: __salp_bundle_m10_1.bind(null, log),
		async requestJsonData(path) {
			if (path.endsWith("/validCommand.json")) return __salp_bundle_m7_6(__salp_bundle_m9_4);
			if (path.endsWith("/validMolang.json")) return __salp_bundle_m7_6(__salp_bundle_m9_5);
			throw new Error(`${path} is not available`);
		}
	};
	const builtIn = __salp_bundle_m0_5(host, log);
	const extensions = await __salp_bundle_m0_33(project);
	const plugins = new __salp_bundle_m18_1(host, project);
	for (const [name, options] of used) {
		const extension = extensions.get(name);
		try {
			let create = Object.hasOwn(builtIn, name) ? builtIn[name] : undefined;
			if (extension) create = (await plugins.run(extension.path, { console: log })).__default__;
			if (typeof create !== "function") {
				throw new Error(extension ? `${extension.path} has no function as its default export` : "no extension in this project provides it. Copy the extension from bridge. into .bridge/extensions, or remove the plugin from \"compiler\" in config.json");
			}
			const plugin = await create({
				...context,
				options: {
					mode: request.mode,
					buildType: "fullBuild",
					...options
				}
			});
			if (extension?.legacy && plugin.load && !plugin.read) {
				plugin.read = plugin.load;
				delete plugin.load;
			}
			compiler.use(name, plugin);
		} catch (error) {
			log.fail(`compiler plugin "${name}": ${error.message ?? error}`);
		}
	}
	if (log.failures.size === 0) await compiler.build();
	if (log.failures.size > 0) throw new Error([...log.failures].join("\n"));
	const result = {
		outputs: compiled.finish(host),
		warnings: [...log.messages]
	};
	return __salp_bundle_m4_0(result);
}
export {
__salp_bundle_m0_32 as default,
};
