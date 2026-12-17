/**
 * Lifts agy's size cap on one user message in a running `agy.exe` (Windows x64).
 *
 * agy's request serializer (`DefaultSerializer.stepToMessage`) picks a token limit by step
 * kind and truncates the step's text to it: user input gets
 * `max_tokens_per_user_input_step` (64,000 tokens, kept as 192,000 bytes), one other kind
 * gets 0, everything else the generic limit; a limit of 0 skips truncation. Google's API
 * accepts far more than that cap. The patch turns the user-input limit load into the same
 * zeroing `xor` agy uses for its unlimited kind, so user steps go untruncated and every
 * other step keeps its cap.
 *
 * The site is found structurally, never by address: inside the function named in the
 * binary's own Go function table, else by scanning all code. Either way a candidate counts
 * only when its branches decode to that dispatch and end in agy's own `limit <= 0` skip,
 * exactly one candidate may exist, and the process is written only when its memory holds
 * the bytes found in the file.
 */
import { dlopen, FFIType } from "bun:ffi";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { $env, getAntigravityCliDir, isEnoent, logger } from "@oh-my-pi/pi-utils";

/** Where the user-input limit is selected in the image and what replaces it. */
export interface StepCapSite {
	/** RVA of the first byte of `expect`. */
	rva: number;
	/** The dispatch as found in the file: `cmp kind, user; jne; mov limit, <user limit>`. */
	expect: number[];
	/** `expect` with the load replaced by `xor limit, limit` and padding. */
	patched: number[];
	via: "symbol" | "scan";
}

const SERIALIZER_FUNCTION = "serializers.DefaultSerializer.stepToMessage";
/** Serializer step kinds: user input, and the kind agy itself never truncates. */
const USER_KIND = 0x0e;
const UNLIMITED_KIND = 0x17;
const SECTION_CODE = 0x20;

interface Section {
	rva: number;
	raw: number;
	rawSize: number;
	code: boolean;
}

interface Image {
	base: bigint;
	sections: Section[];
}

function parseImage(file: Buffer): Image | undefined {
	if (file.length < 0x40 || file.readUInt16LE(0) !== 0x5a4d) return undefined;
	const pe = file.readUInt32LE(0x3c);
	if (pe + 24 > file.length || file.readUInt32LE(pe) !== 0x4550 || file.readUInt16LE(pe + 4) !== 0x8664)
		return undefined;
	const optional = pe + 24;
	if (file.readUInt16LE(optional) !== 0x20b) return undefined;
	const count = file.readUInt16LE(pe + 6);
	const table = optional + file.readUInt16LE(pe + 20);
	if (table + count * 40 > file.length) return undefined;
	const sections: Section[] = [];
	for (let index = 0; index < count; index++) {
		const at = table + index * 40;
		const raw = file.readUInt32LE(at + 20);
		sections.push({
			rva: file.readUInt32LE(at + 12),
			rawSize: Math.min(file.readUInt32LE(at + 16), file.length - raw),
			raw,
			code: (file.readUInt32LE(at + 36) & SECTION_CODE) !== 0,
		});
	}
	return { base: file.readBigUInt64LE(optional + 24), sections };
}

/** `[start, end)` file offsets and start RVA of the Go function whose name ends with `suffix`, from the pclntab. */
function goFunction(
	file: Buffer,
	image: Image,
	suffix: string,
): { start: number; end: number; rva: number } | undefined {
	const name = Buffer.from(`${suffix}\0`);
	for (const magic of [0xf1, 0xf0]) {
		const header = Buffer.from([magic, 0xff, 0xff, 0xff, 0, 0, 1, 8]);
		for (let at = file.indexOf(header); at >= 0; at = file.indexOf(header, at + 1)) {
			if (at + 72 > file.length) break;
			const count = Number(file.readBigUInt64LE(at + 8));
			const names = at + Number(file.readBigUInt64LE(at + 32));
			const namesEnd = at + Number(file.readBigUInt64LE(at + 40));
			const table = at + Number(file.readBigUInt64LE(at + 64));
			if (!(count > 0 && count < 5_000_000) || !(names < namesEnd && namesEnd <= file.length)) continue;
			if (table + 8 * (count + 1) > file.length) continue;
			const wanted = new Set<number>();
			for (let hit = file.indexOf(name, names); hit >= 0 && hit < namesEnd; hit = file.indexOf(name, hit + 1)) {
				wanted.add(file.lastIndexOf(0, hit) + 1 - names);
			}
			if (wanted.size === 0) continue;
			// Google's Go fork leaves textStart 0; the function table is then relative to the code section.
			const declared = Number(file.readBigUInt64LE(at + 24) - image.base);
			const text = image.sections.find(s => s.code && s.rva === declared) ?? image.sections.find(s => s.code);
			if (!text) return undefined;
			let found: { start: number; end: number; rva: number } | undefined;
			for (let index = 0; index < count; index++) {
				const record = table + file.readUInt32LE(table + 8 * index + 4);
				if (record + 8 > file.length || !wanted.has(file.readInt32LE(record + 4))) continue;
				if (found) return undefined;
				const entry = file.readUInt32LE(table + 8 * index);
				const next = file.readUInt32LE(table + 8 * index + 8);
				if (next <= entry || next > text.rawSize) return undefined;
				found = { start: text.raw + entry, end: text.raw + next, rva: text.rva + entry };
			}
			if (found) return found;
		}
	}
	return undefined;
}

/** Bytes a ModRM operand occupies at `at`: ModRM, SIB and displacement. */
function modrmLength(code: Buffer, at: number): number {
	const mod = code[at]! >> 6;
	const rm = code[at]! & 7;
	if (mod === 3) return 1;
	let length = 1;
	if (rm === 4) length += mod === 0 && (code[at + 1]! & 7) === 5 ? 5 : 1;
	if (mod === 1) length += 1;
	else if (mod === 2 || (mod === 0 && rm === 5)) length += 4;
	return length;
}

/** Offset of the first instruction at or after `at` that is not an alignment NOP. */
function skipNops(code: Buffer, at: number): number {
	for (;;) {
		const prefixed = code[at] === 0x66 ? at + 1 : at;
		if (code[prefixed] === 0x90) at = prefixed + 1;
		else if (code[prefixed] === 0x0f && code[prefixed + 1] === 0x1f)
			at = prefixed + 2 + modrmLength(code, prefixed + 2);
		else return at;
	}
}

/** Offset execution reaches after an optional unconditional `jmp` at `at`. */
function afterJump(code: Buffer, at: number): number {
	if (code[at] === 0xeb) return at + 2 + code.readInt8(at + 1);
	if (code[at] === 0xe9) return at + 5 + code.readInt32LE(at + 1);
	return at;
}

/**
 * The user-input limit dispatch starting at `at`, decoded instruction by instruction:
 * `cmp kind, USER_KIND`, its branch to `mov limit, <stored user limit>`, the path from there
 * to agy's `limit <= 0` skip, and the sibling `cmp kind, UNLIMITED_KIND` beside it.
 */
function limitDispatch(code: Buffer, at: number): { expect: number[]; patched: number[] } | undefined {
	const room = code.length - 16;
	let cursor = at;
	const extendedKind = code[cursor] === 0x41;
	if (extendedKind) cursor++;
	if (code[cursor] !== 0x83 || (code[cursor + 1]! & 0xf8) !== 0xf8 || code[cursor + 2] !== USER_KIND) return undefined;
	const kind = code[cursor + 1]! & 7;
	cursor += 3;
	let load: number;
	if (code[cursor] === 0x75) load = cursor + 2;
	else if (code[cursor] === 0x74) load = cursor + 2 + code.readInt8(cursor + 1);
	else if (code[cursor] === 0x0f && code[cursor + 1] === 0x85) load = cursor + 6;
	else if (code[cursor] === 0x0f && code[cursor + 1] === 0x84) load = cursor + 6 + code.readInt32LE(cursor + 2);
	else return undefined;
	// The matched kind must fall straight into the load, so `expect` is one contiguous run.
	if (load !== (code[cursor] === 0x0f ? cursor + 6 : cursor + 2) || load > room) return undefined;
	const rex = code[load]!;
	if ((rex & 0xf8) !== 0x48 || code[load + 1] !== 0x8b || code[load + 2]! >> 6 === 3) return undefined;
	const limit = (code[load + 2]! >> 3) & 7;
	const extendedLimit = (rex & 4) !== 0;
	const end = load + 2 + modrmLength(code, load + 2);
	const check = skipNops(code, afterJump(code, end));
	if (check < 0 || check > room) return undefined;
	const self = 0xc0 | (limit << 3) | limit;
	if (code[check] !== (extendedLimit ? 0x4d : 0x48) || code[check + 1] !== 0x85 || code[check + 2] !== self)
		return undefined;
	// `jle skip` or `jg truncate`: either way only a positive limit truncates.
	const branch = code[check + 3] === 0x0f ? code[check + 4]! - 0x10 : code[check + 3];
	if (branch !== 0x7e && branch !== 0x7f) return undefined;
	const sibling = Buffer.from([...(extendedKind ? [0x41] : []), 0x83, 0xf8 | kind, UNLIMITED_KIND]);
	const near = code.subarray(end, Math.min(code.length, end + 48)).indexOf(sibling);
	if (near < 0) return undefined;
	const zero = [...(extendedLimit ? [0x45] : []), 0x31, self];
	const padding = new Array<number>(end - load - zero.length).fill(0x90);
	return { expect: [...code.subarray(at, end)], patched: [...code.subarray(at, load), ...zero, ...padding] };
}

/** Every distinct dispatch in `[start, end)` of `file`, by file offset. */
function dispatches(file: Buffer, start: number, end: number): Map<number, { expect: number[]; patched: number[] }> {
	const found = new Map<number, { expect: number[]; patched: number[] }>();
	for (let at = file.indexOf(0x83, start); at >= 0 && at < end; at = file.indexOf(0x83, at + 1)) {
		if (file[at + 2] !== USER_KIND || (file[at + 1]! & 0xf8) !== 0xf8) continue;
		// A 0x41 before the opcode is either its REX prefix or the tail of the previous instruction.
		for (const from of file[at - 1] === 0x41 ? [at - 1, at] : [at]) {
			const window = file.subarray(from, Math.min(file.length, from + 256));
			const dispatch = limitDispatch(window, 0);
			if (dispatch) {
				found.set(from, dispatch);
				break;
			}
		}
	}
	return found;
}

/** Finds the user-input limit dispatch in an `agy.exe` image; `undefined` unless exactly one is certain. */
export function locateStepCap(file: Buffer): StepCapSite | undefined {
	const image = parseImage(file);
	if (!image) return undefined;
	const named = goFunction(file, image, SERIALIZER_FUNCTION);
	if (named) {
		const inside = [...dispatches(file, named.start, named.end)];
		if (inside.length > 1) return undefined;
		// A named function without the dispatch (moved or outlined) leaves the whole-code scan to decide.
		if (inside.length === 1) {
			const [offset, dispatch] = inside[0]!;
			return { rva: named.rva + (offset - named.start), ...dispatch, via: "symbol" };
		}
	}
	let site: StepCapSite | undefined;
	for (const section of image.sections) {
		if (!section.code) continue;
		for (const [offset, dispatch] of dispatches(file, section.raw, section.raw + section.rawSize)) {
			if (site) return undefined;
			site = { rva: section.rva + (offset - section.raw), ...dispatch, via: "scan" };
		}
	}
	return site;
}

type Handle = bigint;

interface Win32 {
	open(pid: number): Handle;
	close(handle: Handle): void;
	imageBase(handle: Handle): bigint | undefined;
	read(handle: Handle, address: bigint, size: number): Buffer | undefined;
	write(handle: Handle, address: bigint, bytes: Buffer): boolean;
}

let win32: Win32 | null | undefined;

function loadWin32(): Win32 | null {
	if (win32 !== undefined) return win32;
	win32 = null;
	try {
		const k = dlopen("kernel32.dll", {
			OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.u64 },
			CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
			ReadProcessMemory: {
				args: [FFIType.u64, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr],
				returns: FFIType.i32,
			},
			WriteProcessMemory: {
				args: [FFIType.u64, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr],
				returns: FFIType.i32,
			},
			VirtualProtectEx: {
				args: [FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u32, FFIType.ptr],
				returns: FFIType.i32,
			},
			FlushInstructionCache: { args: [FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 },
		}).symbols;
		const nt = dlopen("ntdll.dll", {
			NtQueryInformationProcess: {
				args: [FFIType.u64, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr],
				returns: FFIType.i32,
			},
		}).symbols;
		const read = (handle: Handle, address: bigint, size: number) => {
			const out = Buffer.alloc(size);
			return k.ReadProcessMemory(handle, address, out, BigInt(size), null) !== 0 ? out : undefined;
		};
		win32 = {
			// PROCESS_VM_OPERATION | VM_READ | VM_WRITE | QUERY_INFORMATION
			open: pid => k.OpenProcess(0x0008 | 0x0010 | 0x0020 | 0x0400, 0, pid),
			close: handle => {
				k.CloseHandle(handle);
			},
			imageBase: handle => {
				// PROCESS_BASIC_INFORMATION.PebBaseAddress, then PEB.ImageBaseAddress.
				const info = Buffer.alloc(48);
				if (nt.NtQueryInformationProcess(handle, 0, info, info.length, null) !== 0) return undefined;
				return read(handle, info.readBigUInt64LE(8) + 0x10n, 8)?.readBigUInt64LE(0);
			},
			read,
			write: (handle, address, bytes) => {
				const size = BigInt(bytes.length);
				const previous = Buffer.alloc(4);
				// PAGE_EXECUTE_READWRITE for the write, then the page's own protection again.
				if (k.VirtualProtectEx(handle, address, size, 0x40, previous) === 0) return false;
				const written = k.WriteProcessMemory(handle, address, bytes, size, null) !== 0;
				k.VirtualProtectEx(handle, address, size, previous.readUInt32LE(0), previous);
				k.FlushInstructionCache(handle, address, size);
				return written;
			},
		};
	} catch (error) {
		logger.warn("Antigravity CLI step cap: Win32 process access is unavailable", { error: String(error) });
	}
	return win32;
}

/** Bumped whenever {@link locateStepCap} changes, so remembered sites are located again. */
const LOCATOR_VERSION = 2;
/** Longest a first-time search may hold the first prompt; past it this process keeps agy's cap. */
const LOCATE_DEADLINE_MS = 2_000;
const sites = new Map<string, Promise<StepCapSite | undefined>>();

/** The cap site of `binary`, located once per file identity and remembered on disk. */
function stepCapSite(binary: string): Promise<StepCapSite | undefined> {
	let site = sites.get(binary);
	if (!site) {
		site = (async () => {
			const stat = await fs.stat(binary);
			const key = `v${LOCATOR_VERSION}|${path.resolve(binary)}|${stat.size}|${Math.trunc(stat.mtimeMs)}`;
			const cache = Bun.file(path.join(getAntigravityCliDir(), "step-cap-sites.json"));
			let known: Record<string, StepCapSite | null> = {};
			try {
				known = await cache.json();
			} catch (error) {
				if (!isEnoent(error))
					logger.debug("Antigravity CLI step cap: site cache unreadable", { error: String(error) });
			}
			if (key in known) return known[key] ?? undefined;
			const located = locateStepCap(await fs.readFile(binary));
			await Bun.write(cache, JSON.stringify({ ...known, [key]: located ?? null }));
			return located;
		})();
		sites.set(binary, site);
	}
	return site;
}

/**
 * Removes the user-step cap from the running agy `pid` started from `binary`. Must settle
 * before the first prompt. Resolves `true` only when the process verifiably runs the patched
 * code; otherwise agy keeps its cap and callers must keep stock message budgets.
 */
export async function liftStepCap(pid: number, binary: string): Promise<boolean> {
	if (process.platform !== "win32" || process.arch !== "x64" || $env.PI_AGY_KEEP_STEP_CAP) return false;
	try {
		// The search keeps running past the deadline and is remembered for the next agy start.
		const located = stepCapSite(binary);
		const site = await Promise.race([located, Bun.sleep(LOCATE_DEADLINE_MS).then(() => null)]);
		if (site === null) {
			located.catch(() => undefined);
			logger.warn("Antigravity CLI step cap: locating the patch site took too long; keeping agy's message limit");
			return false;
		}
		const api = loadWin32();
		if (!site || !api) {
			if (!site)
				logger.warn("Antigravity CLI step cap: patch site not found; keeping agy's message limit", { binary });
			return false;
		}
		const handle = api.open(pid);
		if (handle === 0n) return false;
		try {
			const base = api.imageBase(handle);
			if (base === undefined) return false;
			const address = base + BigInt(site.rva);
			const expect = Buffer.from(site.expect);
			const patched = Buffer.from(site.patched);
			const live = api.read(handle, address, expect.length);
			if (!live) return false;
			if (!live.equals(patched)) {
				if (!live.equals(expect)) {
					logger.warn("Antigravity CLI step cap: process memory differs from the binary; not patching", {
						binary,
					});
					return false;
				}
				if (!api.write(handle, address, patched)) return false;
			}
			const lifted = api.read(handle, address, patched.length)?.equals(patched) === true;
			if (lifted) logger.debug("Antigravity CLI step cap lifted", { pid, rva: site.rva, via: site.via });
			return lifted;
		} finally {
			api.close(handle);
		}
	} catch (error) {
		logger.warn("Antigravity CLI step cap: patch failed; keeping agy's message limit", { error: String(error) });
		return false;
	}
}
