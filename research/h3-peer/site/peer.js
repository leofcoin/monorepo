import Client from './swarm/client.js';
import { createPqSessionProvider, createPqSessionIdentity } from './swarm/pq-session-provider.js';

/** @leofcoin/binary: dependency-free unsigned framing, with no global byte counters. */
const MAX_BIGINT$1 = (1n << 256n) - 1n;
function size$1(value) {
    if (!Number.isSafeInteger(value) || value < 0)
        throw new RangeError('Expected an unsigned safe integer');
}
function bytes$3(value) {
    if (!(value instanceof Uint8Array))
        throw new TypeError('Expected Uint8Array');
}
function varUintLength$1(value) {
    size$1(value);
    let length = 1;
    while (value >= 128) {
        value = Math.floor(value / 128);
        length++;
    }
    return length;
}
function varBigIntLength$1(value) {
    if (typeof value !== 'bigint')
        throw new TypeError('Expected BigInt');
    if (value < 0n || value > MAX_BIGINT$1)
        throw new RangeError('Expected an unsigned 256-bit integer');
    let length = 1;
    // Count whole eight-byte varint groups before the short tail.
    while (value >= 0x100000000000000n) {
        value >>= 56n;
        length += 8;
    }
    while (value >= 128n) {
        value >>= 7n;
        length++;
    }
    return length;
}
/** Fixed-capacity writer. finish() is a view; copy it before reusing/resetting the writer. */
class BinaryWriter {
    #buffer;
    #position = 0;
    constructor(capacity = 64) {
        if (typeof capacity === 'number') {
            size$1(capacity);
            this.#buffer = new Uint8Array(capacity);
        }
        else {
            bytes$3(capacity);
            this.#buffer = capacity;
        }
    }
    get position() {
        return this.#position;
    }
    get remaining() {
        return this.#buffer.length - this.#position;
    }
    #require(length) {
        size$1(length);
        if (length > this.remaining)
            throw new RangeError('Binary output buffer is too small');
    }
    writeVarUint(value) {
        this.#require(varUintLength$1(value));
        this.#writeVarUint(value);
        return this;
    }
    #writeVarUint(value) {
        while (value >= 128) {
            this.#buffer[this.#position++] = value % 128 | 128;
            value = Math.floor(value / 128);
        }
        this.#buffer[this.#position++] = value;
    }
    writeVarBigInt(value) {
        this.#require(varBigIntLength$1(value));
        do {
            const byte = Number(value & 127n);
            value >>= 7n;
            this.#buffer[this.#position++] = byte | (value ? 128 : 0);
        } while (value);
        return this;
    }
    writeBytes(value) {
        bytes$3(value);
        this.#require(value.length);
        this.#buffer.set(value, this.#position);
        this.#position += value.length;
        return this;
    }
    writeFrame(value) {
        bytes$3(value);
        // Check the complete operation before writing its length prefix.
        const prefixLength = varUintLength$1(value.length);
        this.#require(prefixLength + value.length);
        const prefixStart = this.#buffer.byteOffset + this.#position;
        if (value.buffer === this.#buffer.buffer &&
            value.byteOffset < prefixStart + prefixLength &&
            value.byteOffset + value.length > prefixStart)
            throw new RangeError('Frame source overlaps its length prefix');
        this.#writeVarUint(value.length);
        this.#buffer.set(value, this.#position);
        this.#position += value.length;
        return this;
    }
    reset() {
        this.#position = 0;
        return this;
    }
    finish(copy = false) {
        const result = this.#buffer.subarray(0, this.#position);
        // Buffer.slice() aliases memory; this constructor copies every Uint8Array subtype.
        return copy ? new Uint8Array(result) : result;
    }
}
/** Reads views of the original buffer. Failed operations leave the cursor unchanged. */
let BinaryReader$1 = class BinaryReader {
    #buffer;
    #position = 0;
    constructor(buffer) {
        bytes$3(buffer);
        this.#buffer = buffer;
    }
    get position() {
        return this.#position;
    }
    get remaining() {
        return this.#buffer.length - this.#position;
    }
    readVarUint(canonical = true) {
        let result = 0;
        let multiplier = 1;
        for (let index = 0; index < 8; index++) {
            const cursor = this.#position + index;
            if (cursor >= this.#buffer.length)
                throw new RangeError('Truncated varint');
            const byte = this.#buffer[cursor];
            const payload = byte & 127;
            if (index === 7 && payload > Math.floor((Number.MAX_SAFE_INTEGER - result) / multiplier))
                throw new RangeError('Varint exceeds safe integer range');
            result += payload * multiplier;
            if (byte < 128) {
                if (canonical && index > 0 && payload === 0)
                    throw new RangeError('Non-canonical varint');
                this.#position = cursor + 1;
                return result;
            }
            multiplier *= 128;
        }
        throw new RangeError('Varint exceeds safe integer range');
    }
    readVarBigInt(canonical = true) {
        let result = 0n;
        for (let index = 0; index < 37; index++) {
            const cursor = this.#position + index;
            if (cursor >= this.#buffer.length)
                throw new RangeError('Truncated varint');
            const byte = this.#buffer[cursor];
            result |= BigInt(byte & 127) << BigInt(index * 7);
            if (result > MAX_BIGINT$1)
                throw new RangeError('Varint exceeds 256 bits');
            if (byte < 128) {
                if (canonical && index > 0 && byte === 0)
                    throw new RangeError('Non-canonical varint');
                this.#position = cursor + 1;
                return result;
            }
        }
        throw new RangeError('Varint exceeds 256 bits');
    }
    readBytes(length) {
        size$1(length);
        if (length > this.remaining)
            throw new RangeError('Truncated binary field');
        const start = this.#position;
        this.#position += length;
        return this.#buffer.subarray(start, this.#position);
    }
    readFrame(canonical = true) {
        const start = this.#position;
        try {
            return this.readBytes(this.readVarUint(canonical));
        }
        catch (error) {
            this.#position = start;
            throw error;
        }
    }
};
/** Existing smart-concat bytes, with exactly one output allocation and no prefix arrays. */
function encodeFrames(frames, prefix) {
    if (!Array.isArray(frames))
        throw new TypeError('Expected an array of byte frames');
    let length = 0;
    for (const frame of frames) {
        bytes$3(frame);
        length += varUintLength$1(frame.length) + frame.length;
        size$1(length);
    }
    const writer = new BinaryWriter(length);
    for (const frame of frames)
        writer.writeFrame(frame);
    return writer.finish();
}
/** Iterative framing: bounded by the input length, not recursive stack depth. */
function decodeFrames(buffer, prefixLength = 0, options = {}) {
    const reader = new BinaryReader$1(buffer);
    reader.readBytes(prefixLength);
    const maxFrames = options.maxFrames ?? buffer.length;
    size$1(maxFrames);
    const frames = [];
    while (reader.remaining) {
        if (frames.length >= maxFrames)
            throw new RangeError('Too many binary frames');
        frames.push(reader.readFrame(options.canonical ?? true));
    }
    return frames;
}

const MAGIC$2 = new Uint8Array([0x4c, 0x46, 0x43, 1]);
const utf8$2 = new TextEncoder();
const text$1 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const defaults$1 = { maxBytes: 16 * 1024 * 1024, maxDepth: 64, maxNodes: 200000 };
const BIGINT_LIMB$1 = 1n << 49n;
const BIGINT_MASK$1 = BIGINT_LIMB$1 - 1n;
const limitsFor$1 = (options) => {
    const limits = { ...defaults$1, ...options };
    for (const value of Object.values(limits))
        if (!Number.isSafeInteger(value) || value < 1)
            throw new RangeError('Invalid binary limits');
    return limits;
};
/** Canonical UTF-8 length without allocating a temporary encoded string. */
function stringLength$1(value, maximum) {
    if (value.length > maximum)
        throw new RangeError('Invalid binary string');
    let length = value.length;
    for (let index = 0; index < value.length; index++) {
        const code = value.charCodeAt(index);
        if (code < 0x80)
            continue;
        if (code < 0x800) {
            length++;
            continue;
        }
        if (code >= 0xd800 && code <= 0xdbff) {
            const low = value.charCodeAt(++index);
            if (!(low >= 0xdc00 && low <= 0xdfff))
                throw new RangeError('Invalid binary string');
            length += 2;
        }
        else {
            if (code >= 0xdc00 && code <= 0xdfff)
                throw new RangeError('Invalid binary string');
            length += 2;
        }
    }
    return length;
}
/** Versioned canonical typed values. Validation/planning allocates no byte buffers. */
function encodeValue$1(value, options = {}) {
    return encodeValueWithPrefix$1(value, EMPTY$2, options);
}
const EMPTY$2 = new Uint8Array();
/** Prepend an existing framing/codec header in the same allocation.
 * maxBytes bounds the typed value (including MAGIC), as with encodeValue.
 * The caller-owned prefix is separate framing and is copied, never retained.
 */
function encodeValueWithPrefix$1(value, prefix, options = {}) {
    if (!(prefix instanceof Uint8Array))
        throw new TypeError('Expected Uint8Array prefix');
    const limits = limitsFor$1(options);
    // Flat plan retains validated data-property values; writing never reads user properties again.
    // Internal tag 11 is an untagged map key and is never emitted on the wire.
    const plan = [];
    const ancestors = new Set();
    let size = MAGIC$2.length;
    let nodes = 0;
    const reserve = (length) => {
        size += length;
        if (size > limits.maxBytes)
            throw new RangeError('Binary value exceeds byte limit');
    };
    const string = (value, tag) => {
        const length = stringLength$1(value, limits.maxBytes);
        reserve((tag === 7 ? 1 : 0) + varUintLength$1(length) + length);
        plan.push(tag, value, length);
    };
    const visit = (value, depth) => {
        if (++nodes > limits.maxNodes || depth > limits.maxDepth)
            throw new RangeError('Binary value exceeds complexity limit');
        if (value === undefined || value === null || typeof value === 'boolean') {
            reserve(1);
            plan.push(value === undefined ? 0 : value === null ? 1 : value === false ? 2 : 3);
            return;
        }
        if (typeof value === 'number') {
            if (!Number.isFinite(value))
                throw new TypeError('Binary numbers must be finite');
            reserve(9);
            plan.push(4, value);
            return;
        }
        if (typeof value === 'bigint') {
            const magnitude = value < 0n ? -value : value;
            reserve(1 + varBigIntLength$1(magnitude));
            plan.push(value < 0n ? 6 : 5, magnitude);
            return;
        }
        if (typeof value === 'string')
            return string(value, 7);
        if (value instanceof Uint8Array) {
            reserve(1 + varUintLength$1(value.length) + value.length);
            plan.push(8, value, value.length);
            return;
        }
        if (typeof value !== 'object')
            throw new TypeError('Unsupported binary value');
        if (ancestors.has(value))
            throw new TypeError('Cyclic binary value');
        ancestors.add(value);
        try {
            if (Array.isArray(value)) {
                if (value.length > limits.maxNodes - nodes)
                    throw new RangeError('Binary array exceeds node limit');
                if (Object.keys(value).length !== value.length || Object.getOwnPropertySymbols(value).length)
                    throw new TypeError('Binary arrays cannot have extra properties or holes');
                reserve(1 + varUintLength$1(value.length));
                plan.push(9, value.length);
                for (let index = 0; index < value.length; index++) {
                    const entry = Object.getOwnPropertyDescriptor(value, String(index));
                    if (!entry || !('value' in entry))
                        throw new TypeError('Sparse arrays and accessors are not binary values');
                    visit(entry.value, depth + 1);
                }
            }
            else {
                const prototype = Object.getPrototypeOf(value);
                if (prototype !== Object.prototype && prototype !== null)
                    throw new TypeError('Binary maps must be plain objects');
                const keys = Object.keys(value).sort();
                if (Object.getOwnPropertySymbols(value).length)
                    throw new TypeError('Symbol keys are not binary values');
                if (keys.length > limits.maxNodes - nodes)
                    throw new RangeError('Binary map exceeds node limit');
                reserve(1 + varUintLength$1(keys.length));
                plan.push(10, keys.length);
                for (const key of keys) {
                    const entry = Object.getOwnPropertyDescriptor(value, key);
                    if (!('value' in entry))
                        throw new TypeError('Accessors are not binary values');
                    string(key, 11);
                    visit(entry.value, depth + 1);
                }
            }
        }
        finally {
            ancestors.delete(value);
        }
    };
    visit(value, 0);
    const capacity = prefix.length + size;
    if (!Number.isSafeInteger(capacity))
        throw new RangeError('Binary output is too large');
    const output = new Uint8Array(capacity);
    output.set(prefix);
    output.set(MAGIC$2, prefix.length);
    let position = prefix.length + MAGIC$2.length;
    let view;
    const uint = (value) => {
        while (value >= 128) {
            output[position++] = value % 128 | 128;
            value = Math.floor(value / 128);
        }
        output[position++] = value;
    };
    for (let cursor = 0; cursor < plan.length;) {
        const tag = plan[cursor++];
        if (tag !== 11)
            output[position++] = tag;
        if (tag < 4)
            continue;
        if (tag === 4) {
            view ??= new DataView(output.buffer);
            view.setFloat64(position, plan[cursor++], false);
            position += 8;
        }
        else if (tag === 5 || tag === 6) {
            let value = plan[cursor++];
            // Seven varint bytes fit exactly in a safe-integer Number (49 bits).
            // Extract one BigInt limb rather than shifting/masking BigInt for every byte.
            while (value >= BIGINT_LIMB$1) {
                let limb = Number(value & BIGINT_MASK$1);
                for (let index = 0; index < 7; index++) {
                    output[position++] = limb % 128 | 128;
                    limb = Math.floor(limb / 128);
                }
                value >>= 49n;
            }
            uint(Number(value));
        }
        else if (tag === 7 || tag === 11) {
            const value = plan[cursor++];
            const length = plan[cursor++];
            uint(length);
            if (length === value.length) {
                for (let index = 0; index < length; index++)
                    output[position++] = value.charCodeAt(index);
            }
            else {
                const result = utf8$2.encodeInto(value, output.subarray(position, position + length));
                if (result.read !== value.length || result.written !== length)
                    throw new Error('UTF-8 planning mismatch');
                position += length;
            }
        }
        else if (tag === 8) {
            const value = plan[cursor++];
            const length = plan[cursor++];
            if (value.length !== length)
                throw new RangeError('Byte input changed while encoding');
            uint(length);
            output.set(value, position);
            position += length;
        }
        else {
            uint(plan[cursor++]);
        }
    }
    if (position !== capacity)
        throw new Error('Binary planning mismatch');
    return output;
}
/** Strict decoder: byte input, version, canonical ordering, bounds and complete consumption. */
function decodeValue$1(input, options = {}) {
    const limits = limitsFor$1(options);
    if (!(input instanceof Uint8Array))
        throw new TypeError('Wire payload must be Uint8Array');
    if (input.length > limits.maxBytes)
        throw new RangeError('Binary value exceeds byte limit');
    const reader = new BinaryReader$1(input);
    if (reader.readBytes(MAGIC$2.length).some((byte, index) => byte !== MAGIC$2[index]))
        throw new TypeError('Unsupported binary wire version');
    let nodes = 0;
    const string = () => text$1.decode(reader.readFrame());
    const read = (depth) => {
        if (++nodes > limits.maxNodes || depth > limits.maxDepth)
            throw new RangeError('Binary value exceeds complexity limit');
        const tag = reader.readBytes(1)[0];
        if (tag === 0)
            return undefined;
        if (tag === 1)
            return null;
        if (tag === 2)
            return false;
        if (tag === 3)
            return true;
        if (tag === 4) {
            const bytes = reader.readBytes(8);
            const value = new DataView(bytes.buffer, bytes.byteOffset, 8).getFloat64(0, false);
            if (!Number.isFinite(value))
                throw new TypeError('Binary numbers must be finite');
            return value;
        }
        if (tag === 5 || tag === 6) {
            const value = reader.readVarBigInt();
            if (tag === 6 && value === 0n)
                throw new TypeError('Non-canonical negative zero');
            return tag === 6 ? -value : value;
        }
        if (tag === 7)
            return string();
        if (tag === 8)
            return new Uint8Array(reader.readFrame());
        if (tag === 9 || tag === 10) {
            const count = reader.readVarUint();
            if (count > limits.maxNodes - nodes || count > reader.remaining)
                throw new RangeError('Invalid binary collection size');
            if (tag === 9)
                return Array.from({ length: count }, () => read(depth + 1));
            const result = {};
            let previous;
            for (let index = 0; index < count; index++) {
                const key = string();
                if (previous !== undefined && key <= previous)
                    throw new TypeError('Non-canonical binary map keys');
                previous = key;
                Object.defineProperty(result, key, { value: read(depth + 1), enumerable: true, writable: true, configurable: true });
            }
            return result;
        }
        throw new TypeError('Unknown binary value tag');
    };
    const value = read(0);
    if (reader.remaining)
        throw new TypeError('Trailing binary data');
    return value;
}

/**
 * Checks if something is Uint8Array. Be careful: nodejs Buffer will return true.
 * @param a - value to test
 * @returns `true` when the value is a Uint8Array-compatible view.
 * @example
 * Check whether a value is a Uint8Array-compatible view.
 * ```ts
 * isBytes(new Uint8Array([1, 2, 3]));
 * ```
 */
function isBytes(a) {
    // Plain `instanceof Uint8Array` is too strict for some Buffer / proxy / cross-realm cases.
    // The fallback still requires a real ArrayBuffer view, so plain
    // JSON-deserialized `{ constructor: ... }` spoofing is rejected, and
    // `BYTES_PER_ELEMENT === 1` keeps the fallback on byte-oriented views.
    return (a instanceof Uint8Array ||
        (ArrayBuffer.isView(a) &&
            a.constructor.name === 'Uint8Array' &&
            'BYTES_PER_ELEMENT' in a &&
            a.BYTES_PER_ELEMENT === 1));
}
// Shared error-message prefix builder. Only called on throw paths, so assert
// success paths never pay for the string concatenation.
const atitle$1 = (title) => (title ? `"${title}" ` : '');
/**
 * Asserts something is a non-negative integer.
 * @param n - number to validate
 * @param title - label included in thrown errors
 * @returns The validated number.
 * @throws On wrong argument types. {@link TypeError}
 * @throws On wrong argument ranges or values. {@link RangeError}
 * @example
 * Validate a non-negative integer option.
 * ```ts
 * anumber(32, 'length');
 * ```
 */
function anumber(n, title = '') {
    if (typeof n !== 'number')
        throw new TypeError(atitle$1(title) + 'expected number, got ' + typeof n);
    if (!Number.isSafeInteger(n) || n < 0)
        throw new RangeError(atitle$1(title) + 'expected integer >= 0, got ' + n);
    return n;
}
/**
 * Asserts something is a boolean.
 * @param value - value to validate
 * @param title - label included in thrown errors
 * @returns The validated boolean.
 * @throws On wrong argument types. {@link TypeError}
 * @example
 * Validate a boolean option.
 * ```ts
 * abool(true, 'enableXOF');
 * ```
 */
function abool$1(value, title = '') {
    if (typeof value !== 'boolean')
        throw new TypeError(atitle$1(title) + 'expected boolean, got type=' + typeof value);
    return value;
}
/**
 * Asserts something is Uint8Array.
 * @param value - value to validate
 * @param length - optional exact length constraint
 * @param title - label included in thrown errors
 * @returns The validated byte array.
 * @throws On wrong argument types. {@link TypeError}
 * @throws On wrong argument ranges or values. {@link RangeError}
 * @example
 * Validate that a value is a byte array.
 * ```ts
 * abytes(new Uint8Array([1, 2, 3]));
 * ```
 */
function abytes(value, length, title = '') {
    // Success path first: this runs at the start of every update() / digestInto(), and the
    // common `abytes(data)` form must not pay for length handling it does not use.
    if (isBytes(value) && (length === undefined || value.length === length))
        return value;
    // Error path: recompute freely to build the exact message.
    if (length !== undefined)
        anumber(length, 'length');
    const bytes = isBytes(value);
    const ofLen = length !== undefined ? ` of length ${length}` : '';
    const got = bytes ? `length=${value.length}` : `type=${typeof value}`;
    const message = atitle$1(title) + 'expected Uint8Array' + ofLen + ', got ' + got;
    if (!bytes)
        throw new TypeError(message);
    throw new RangeError(message);
}
/**
 * Asserts something is a wrapped hash constructor.
 * @param h - hash constructor to validate
 * @throws On wrong argument types or invalid hash wrapper shape. {@link TypeError}
 * @throws On invalid hash metadata ranges or values. {@link RangeError}
 * @throws If the hash metadata allows empty outputs or block sizes. {@link Error}
 * @example
 * Validate a callable hash wrapper.
 * ```ts
 * import { ahash } from '@noble/hashes/utils.js';
 * import { sha256 } from '@noble/hashes/sha2.js';
 * ahash(sha256);
 * ```
 */
function ahash(h) {
    if (typeof h !== 'function' || typeof h.create !== 'function')
        throw new TypeError('expected hash wrapped by utils.createHasher');
    anumber(h.outputLen);
    anumber(h.blockLen);
    // HMAC and KDF callers treat these as real byte lengths; allowing zero lets fake wrappers pass
    // validation and can produce empty outputs instead of failing fast.
    if (h.outputLen < 1 || h.blockLen < 1)
        throw new Error('hash blockLen / outputLen must be >= 1');
}
const aobject$2 = (value, label) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
        throw new TypeError((label === 'object' ? '' : `"${label}" `) + 'expected object, got type=' + typeof value);
};
const aopts = (value, label) => {
    aobject$2(value, label);
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null)
        throw new TypeError(`"${label}" expected plain object`);
    // Object.assign() treats an own "__proto__" source key as a write to the target's legacy
    // prototype setter. Reject it before merging so inherited option values cannot be injected.
    if (Object.hasOwn(value, '__proto__'))
        throw new TypeError(`"${label}.__proto__" is not allowed`);
};
/**
 * Asserts a hash instance has not been destroyed or finished.
 * @param instance - hash instance to validate
 * @param checkFinished - whether to reject finalized instances
 * @throws If the hash instance has already been destroyed or finalized. {@link Error}
 * @example
 * Validate that a hash instance is still usable.
 * ```ts
 * import { aexists } from '@noble/hashes/utils.js';
 * import { sha256 } from '@noble/hashes/sha2.js';
 * const hash = sha256.create();
 * aexists(hash);
 * ```
 */
function aexists(instance, checkFinished = true) {
    // Runs on every update()/digestInto(); the flags are library-owned booleans, so only their
    // truthiness is checked - re-validating their type per call was pure hot-path overhead.
    if (instance.destroyed)
        throw new Error('hash was destroyed');
    if (checkFinished && instance.finished)
        throw new Error('digest() was already called');
}
/**
 * Asserts output is a sufficiently-sized byte array.
 * @param out - destination buffer
 * @param instance - hash instance providing output length
 * Oversized buffers are allowed; downstream code only promises to fill the first `outputLen` bytes.
 * @throws On wrong argument types. {@link TypeError}
 * @throws On wrong argument ranges or values. {@link RangeError}
 * @example
 * Validate a caller-provided digest buffer.
 * ```ts
 * import { aoutput } from '@noble/hashes/utils.js';
 * import { sha256 } from '@noble/hashes/sha2.js';
 * const hash = sha256.create();
 * aoutput(new Uint8Array(hash.outputLen), hash);
 * ```
 */
function aoutput(out, instance) {
    abytes(out, undefined, 'output');
    // `outputLen` is a library-owned readonly number; the negated comparison keeps failing fast
    // when it is missing/NaN (comparisons with undefined/NaN are false) without an anumber() call.
    const min = instance.outputLen;
    if (!(out.length >= min)) {
        throw new RangeError('"output" expected length >= ' + min);
    }
}
/**
 * Casts a typed array view to Uint32Array.
 * `arr.byteOffset` must already be 4-byte aligned or the platform
 * Uint32Array constructor will throw.
 * @param arr - source typed array
 * @returns Uint32Array view over the same buffer.
 * @example
 * Reinterpret a byte array as 32-bit words.
 * ```ts
 * u32(new Uint8Array(8));
 * ```
 */
function u32(arr) {
    return new Uint32Array(arr.buffer, arr.byteOffset, Math.floor(arr.byteLength / 4));
}
/**
 * Zeroizes typed arrays in place. Warning: JS provides no guarantees.
 * @param arrays - arrays to overwrite with zeros
 * @example
 * Zeroize sensitive buffers in place.
 * ```ts
 * clean(new Uint8Array([1, 2, 3]));
 * ```
 */
function clean(...arrays) {
    for (let i = 0; i < arrays.length; i++) {
        arrays[i].fill(0);
    }
}
/** Whether the current platform is little-endian. */
const isLE = /* @__PURE__ */ (() => new Uint8Array(new Uint32Array([0x11223344]).buffer)[0] === 0x44)();
/**
 * Byte-swap operation for uint32 values.
 * @param word - source word
 * @returns Word with reversed byte order.
 * @example
 * Reverse the byte order of a 32-bit word.
 * ```ts
 * byteSwap(0x11223344);
 * ```
 */
function byteSwap(word) {
    return (((word << 24) & 0xff000000) |
        ((word << 8) & 0xff0000) |
        ((word >>> 8) & 0xff00) |
        ((word >>> 24) & 0xff));
}
/**
 * Byte-swaps every word of a Uint32Array in place.
 * @param arr - array to mutate
 * @returns The same array after mutation; callers pass live state arrays here.
 * @example
 * Reverse the byte order of every word in place.
 * ```ts
 * byteSwap32(new Uint32Array([0x11223344]));
 * ```
 */
function byteSwap32(arr) {
    for (let i = 0; i < arr.length; i++) {
        arr[i] = byteSwap(arr[i]);
    }
    return arr;
}
/**
 * Conditionally byte-swaps a Uint32Array on big-endian platforms.
 * @param u - array to normalize for host endianness
 * @returns Original or byte-swapped array depending on platform endianness.
 *   On big-endian runtimes this mutates `u` in place via `byteSwap32(...)`.
 * @example
 * Normalize a word array for host endianness.
 * ```ts
 * swap32IfBE(new Uint32Array([0x11223344]));
 * ```
 */
const swap32IfBE = isLE
    ? (u) => u
    : byteSwap32;
// Built-in hex conversion https://caniuse.com/mdn-javascript_builtins_uint8array_fromhex
const hasHexBuiltin = /* @__PURE__ */ (() => 
// @ts-ignore
typeof Uint8Array.from([]).toHex === 'function' && typeof Uint8Array.fromHex === 'function')();
// Array where index 0xf0 (240) is mapped to string 'f0'
const hexes = /* @__PURE__ */ Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
/**
 * Convert byte array to hex string.
 * Uses the built-in function when available and assumes it matches the tested
 * fallback semantics.
 * @param bytes - bytes to encode
 * @returns Lowercase hexadecimal string.
 * @throws On wrong argument types. {@link TypeError}
 * @example
 * Convert bytes to lowercase hexadecimal.
 * ```ts
 * bytesToHex(Uint8Array.from([0xca, 0xfe, 0x01, 0x23])); // 'cafe0123'
 * ```
 */
function bytesToHex(bytes) {
    abytes(bytes);
    // @ts-ignore
    if (hasHexBuiltin)
        return bytes.toHex();
    // pre-caching improves the speed 6x
    let hex = '';
    for (let i = 0; i < bytes.length; i++) {
        hex += hexes[bytes[i]];
    }
    return hex;
}
// Strict ASCII nibble parser: non-ASCII hex lookalikes are rejected as undefined.
// ASCII codes: '0'..'9' = 48..57, 'A'..'F' = 65..70, 'a'..'f' = 97..102.
// prettier-ignore
function asciiToBase16(ch) {
    return ch >= 48 && ch <= 57 ? ch - 48 // '2' => 50-48
        : ch >= 65 && ch <= 70 ? ch - (65 - 10) // 'B' => 66-(65-10)
            : ch >= 97 && ch <= 102 ? ch - (97 - 10) // 'b' => 98-(97-10)
                : undefined;
}
/**
 * Convert hex string to byte array. Uses built-in function, when available.
 * @param hex - hexadecimal string to decode
 * @returns Decoded bytes.
 * @throws On wrong argument types. {@link TypeError}
 * @throws On wrong argument ranges or values. {@link RangeError}
 * @example
 * Decode lowercase hexadecimal into bytes.
 * ```ts
 * hexToBytes('cafe0123'); // Uint8Array.from([0xca, 0xfe, 0x01, 0x23])
 * ```
 */
function hexToBytes(hex) {
    if (typeof hex !== 'string')
        throw new TypeError('hex string expected, got ' + typeof hex);
    if (hasHexBuiltin) {
        try {
            return Uint8Array.fromHex(hex);
        }
        catch (error) {
            if (error instanceof SyntaxError)
                throw new RangeError(error.message);
            throw error;
        }
    }
    const hl = hex.length;
    const al = hl / 2;
    if (hl % 2)
        throw new RangeError('hex string expected, got unpadded hex of length ' + hl);
    const array = new Uint8Array(al);
    for (let ai = 0, hi = 0; ai < al; ai++, hi += 2) {
        const n1 = asciiToBase16(hex.charCodeAt(hi)); // parse first char, multiply it by 16
        const n2 = asciiToBase16(hex.charCodeAt(hi + 1)); // parse second char
        if (n1 === undefined || n2 === undefined) {
            const char = hex[hi] + hex[hi + 1];
            throw new RangeError('hex string expected, got non-hex character "' + char + '" at index ' + hi);
        }
        array[ai] = n1 * 16 + n2; // example: 'A9' => 10*16 + 9
    }
    return array;
}
/**
 * Copies several Uint8Arrays into one.
 * @param arrays - arrays to concatenate
 * @returns Concatenated byte array.
 * @throws On wrong argument types. {@link TypeError}
 * @example
 * Concatenate multiple byte arrays.
 * ```ts
 * concatBytes(new Uint8Array([1]), new Uint8Array([2]));
 * ```
 */
function concatBytes(...arrays) {
    let sum = 0;
    for (let i = 0; i < arrays.length; i++) {
        const a = arrays[i];
        abytes(a);
        sum += a.length;
    }
    const res = new Uint8Array(sum);
    for (let i = 0, pad = 0; i < arrays.length; i++) {
        const a = arrays[i];
        res.set(a, pad);
        pad += a.length;
    }
    return res;
}
/**
 * Merges default options and passed options.
 * @param defaults - base option object
 * @param opts - user overrides
 * @param title - label included in thrown override errors
 * @returns Fresh merged option object with a null prototype.
 * @throws On wrong argument types. {@link TypeError}
 * @example
 * Merge user overrides onto default options.
 * ```ts
 * checkOpts({ dkLen: 32 }, { asyncTick: 10 });
 * ```
 */
function checkOpts(defaults, opts, title = 'opts') {
    aopts(defaults, 'defaults');
    if (opts !== undefined)
        aopts(opts, title);
    // Callers read optional fields directly, so omitted values must not fall through to ambient
    // Object.prototype pollution (for example a forged `dkLen` changing SHAKE's default output).
    const merged = Object.assign(Object.create(null), defaults, opts);
    return merged;
}
/**
 * Creates a callable hash function from a stateful class constructor.
 * @param hashCons - hash constructor or factory
 * @param info - optional metadata such as DER OID
 * @returns Frozen callable hash wrapper with `.create()`.
 *   Wrapper construction eagerly calls `hashCons(undefined)` once to read
 *   `outputLen` / `blockLen`, so constructor side effects happen at module
 *   init time.
 * @throws On wrong argument types. {@link TypeError}
 * @example
 * Wrap a stateful hash constructor into a callable helper.
 * ```ts
 * import { createHasher } from '@noble/hashes/utils.js';
 * import { sha256 } from '@noble/hashes/sha2.js';
 * const wrapped = createHasher(sha256.create, { oid: sha256.oid });
 * wrapped(new Uint8Array([1]));
 * ```
 */
function createHasher$1(hashCons, info = {}) {
    if (typeof hashCons !== 'function')
        throw new TypeError('"hashCons" expected function, got type=' + typeof hashCons);
    info = checkOpts({}, info, 'info');
    const hashC = (msg, opts) => hashCons(opts)
        .update(msg)
        .digest();
    const tmp = hashCons(undefined);
    hashC.outputLen = tmp.outputLen;
    hashC.blockLen = tmp.blockLen;
    hashC.canXOF = tmp.canXOF;
    hashC.create = (opts) => hashCons(opts);
    Object.assign(hashC, info);
    return Object.freeze(hashC);
}
/**
 * Cryptographically secure PRNG backed by `crypto.getRandomValues`.
 * @param bytesLength - number of random bytes to generate
 * @returns Random bytes.
 * The platform `getRandomValues()` implementation still defines any
 * single-call length cap, and this helper rejects oversize requests
 * with a stable library `RangeError` instead of host-specific errors.
 * @throws On wrong argument types. {@link TypeError}
 * @throws On wrong argument ranges or values. {@link RangeError}
 * @throws If the current runtime does not provide `crypto.getRandomValues`. {@link Error}
 * @example
 * Generate a fresh random key or nonce.
 * ```ts
 * const key = randomBytes(16);
 * ```
 */
function randomBytes$1(bytesLength = 32) {
    // Match the repo's other length-taking helpers instead of relying on Uint8Array coercion.
    anumber(bytesLength, 'bytesLength');
    const cr = typeof globalThis === 'object' ? globalThis.crypto : null;
    if (typeof cr?.getRandomValues !== 'function')
        throw new Error('crypto.getRandomValues must be defined');
    // Web Cryptography API Level 2 §10.1.1:
    // if `byteLength > 65536`, throw `QuotaExceededError`.
    // Keep the guard explicit so callers can see the quota in code
    // instead of discovering it by reading the spec or host errors.
    // This wrapper surfaces the same quota as a stable library RangeError.
    if (bytesLength > 65536)
        throw new RangeError(`"bytesLength" expected <= 65536, got ${bytesLength}`);
    return cr.getRandomValues(new Uint8Array(bytesLength));
}
/**
 * Creates OID metadata for NIST hashes with prefix `06 09 60 86 48 01 65 03 04 02`.
 * @param suffix - final OID byte for the selected hash.
 *   The helper accepts any byte even though only the documented NIST hash
 *   suffixes are meaningful downstream.
 * @returns Object containing the DER-encoded OID.
 * @example
 * Build OID metadata for a NIST hash.
 * ```ts
 * oidNist(0x01);
 * ```
 */
const oidNist = (suffix) => ({
    // Current NIST hashAlgs suffixes used here fit in one DER subidentifier octet.
    // Larger suffix values would need base-128 OID encoding and a different length byte.
    oid: Uint8Array.from([0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, suffix]),
});

/** Freeze declarations, not decoded messages. Keep existing consumer field types mutable. */
const defineSchema = (proto) => Object.freeze(proto);

defineSchema({
    index: BigInt(0),
    previousHash: String(),
    timestamp: Number(),
    reward: BigInt(0),
    fees: BigInt(0),
    transactions: Array(),
    validators: new Uint8Array(),
    producer: String(),
    producerProof: String(),
    protocolVersion: String()
});

// base-x encoding / decoding
// Copyright (c) 2018 base-x contributors
// Copyright (c) 2014-2018 The Bitcoin Core developers (base58.cpp)
// Copyright (c) 2026 Vandeuren Glenn
// Distributed under the MIT software license, see the accompanying
// file LICENSE or http://www.opensource.org/licenses/mit-license.php.
const base = (ALPHABET, options = {}) => {
    if (ALPHABET.length >= 255) {
        throw new TypeError("Alphabet too long");
    }
    const BASE_MAP = new Uint8Array(256);
    for (let j = 0; j < BASE_MAP.length; j++) {
        BASE_MAP[j] = 255;
    }
    for (let i = 0; i < ALPHABET.length; i++) {
        const x = ALPHABET.charAt(i);
        const xc = x.charCodeAt(0);
        if (BASE_MAP[xc] !== 255) {
            throw new TypeError(x + " is ambiguous");
        }
        BASE_MAP[xc] = i;
    }
    const BASE = ALPHABET.length;
    const LEADER = ALPHABET.charAt(0);
    const LEADER_CODE = ALPHABET.charCodeAt(0);
    const FACTOR = Math.log(BASE) / Math.log(256); // log(BASE) / log(256), rounded up
    const iFACTOR = Math.log(256) / Math.log(BASE); // log(256) / log(BASE), rounded up
    // Optimization: If BASE is a power of 2, we can use bitwise operations
    // This is much faster than the generic algorithm (approx 10x-20x)
    const isPowerOfTwo = (BASE & (BASE - 1)) === 0;
    if (isPowerOfTwo) {
        const k = Math.log2(BASE);
        const mask = (1 << k) - 1;
        if (options.rfc4648) {
            // RFC 4648 Mode
            const encode = (source) => {
                if (source instanceof Uint8Array) ;
                else if (ArrayBuffer.isView(source)) {
                    source = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
                }
                else if (Array.isArray(source)) {
                    source = Uint8Array.from(source);
                }
                if (!(source instanceof Uint8Array)) {
                    throw new TypeError("Expected Uint8Array");
                }
                if (source.length === 0) {
                    return "";
                }
                let str = "";
                let currentValue = 0;
                let currentBits = 0;
                for (let i = 0; i < source.length; i++) {
                    currentValue = (currentValue << 8) | source[i];
                    currentBits += 8;
                    while (currentBits >= k) {
                        currentBits -= k;
                        str += ALPHABET.charAt((currentValue >>> currentBits) & mask);
                    }
                }
                // Leftover bits (padding logic for the last character)
                if (currentBits > 0) {
                    str += ALPHABET.charAt((currentValue << (k - currentBits)) & mask);
                }
                // Add padding chars '=' if required
                while ((str.length * k) % 8 !== 0) {
                    str += "=";
                }
                return str;
            };
            const decodeUnsafe = (source) => {
                if (typeof source !== "string") {
                    throw new TypeError("Expected String");
                }
                if (source.length === 0) {
                    return new Uint8Array();
                }
                // Strip padding
                let end = source.length;
                while (end > 0 && source[end - 1] === "=") {
                    end--;
                }
                source = source.substring(0, end);
                let currentValue = 0;
                let currentBits = 0;
                // Estimate size: source.length * k / 8
                const buffer = new Uint8Array((source.length * k) >>> 3);
                let ptr = 0;
                for (let i = 0; i < source.length; i++) {
                    const char = source.charCodeAt(i);
                    const val = BASE_MAP[char];
                    if (val === 255)
                        return undefined;
                    currentValue = (currentValue << k) | val;
                    currentBits += k;
                    if (currentBits >= 8) {
                        currentBits -= 8;
                        buffer[ptr++] = (currentValue >>> currentBits) & 0xff;
                    }
                }
                return buffer;
            };
            const decode = (string) => {
                const buffer = decodeUnsafe(string);
                if (buffer)
                    return buffer;
                throw new Error("Non-base" + BASE + " character");
            };
            return { encode, decodeUnsafe, decode };
        }
        // Standard Mode (Bitwise)
        const encode = (source) => {
            if (source instanceof Uint8Array) ;
            else if (ArrayBuffer.isView(source)) {
                source = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
            }
            else if (Array.isArray(source)) {
                source = Uint8Array.from(source);
            }
            if (!(source instanceof Uint8Array)) {
                throw new TypeError("Expected Uint8Array");
            }
            if (source.length === 0) {
                return "";
            }
            let zeroes = 0;
            let pbegin = 0;
            const pend = source.length;
            while (pbegin !== pend && source[pbegin] === 0) {
                pbegin++;
                zeroes++;
            }
            let str = LEADER.repeat(zeroes);
            if (pbegin === pend)
                return str;
            // Bitwise conversion
            let currentValue = 0;
            let currentBits = 0;
            const totalBits = (pend - pbegin) * 8;
            let remainder = totalBits % k;
            // Handling the initial alignment to the most significant bits
            // If total bits isn't divisible by k, the first digit uses 'remainder' bits
            if (remainder === 0)
                remainder = k; // effectively divisible, treating first k bits normally
            let seenNonZero = false;
            let firstChunk = true;
            for (let i = pbegin; i < pend; i++) {
                currentValue = (currentValue << 8) | source[i];
                currentBits += 8;
                while (currentBits >= k || (firstChunk && currentBits >= remainder)) {
                    let bitsToExtract = k;
                    if (firstChunk) {
                        if (totalBits % k !== 0) {
                            bitsToExtract = totalBits % k;
                        }
                        firstChunk = false;
                    }
                    const shift = currentBits - bitsToExtract;
                    const digit = (currentValue >>> shift) & ((1 << bitsToExtract) - 1);
                    currentBits -= bitsToExtract;
                    if (seenNonZero || digit !== 0) {
                        str += ALPHABET.charAt(digit);
                        seenNonZero = true;
                    }
                }
            }
            return str;
        };
        const decodeUnsafe = (source) => {
            if (typeof source !== "string") {
                throw new TypeError("Expected String");
            }
            if (source.length === 0) {
                return new Uint8Array();
            }
            let psz = 0;
            let zeroes = 0;
            while (source.charCodeAt(psz) === LEADER_CODE) {
                zeroes++;
                psz++;
            }
            // Accumulate bits
            // We must handle alignment.
            const length = source.length - psz;
            const totalBits = length * k;
            let currentBits = (8 - (totalBits % 8)) % 8; // align to byte boundary
            const result = new Uint8Array((totalBits + 7) >>> 3); // (totalBits + 7) / 8
            let rIdx = 0;
            let currentValue = 0;
            for (let i = psz; i < source.length; i++) {
                const char = source.charCodeAt(i);
                const val = BASE_MAP[char];
                if (val === 255)
                    return;
                currentValue = (currentValue << k) | val;
                currentBits += k;
                if (currentBits >= 8) {
                    const shift = currentBits - 8;
                    result[rIdx++] = (currentValue >>> shift) & 0xff;
                    currentBits -= 8;
                    // Keep only the remaining bits to avoid overflow
                    currentValue &= (1 << currentBits) - 1;
                }
            }
            // Skip leading zeroes in result buffer
            let skip = 0;
            while (skip < rIdx && result[skip] === 0) {
                skip++;
            }
            // Combine with zeroes
            const final = new Uint8Array(zeroes + (rIdx - skip));
            // zeroes are 0, so just copy result
            final.set(result.subarray(skip, rIdx), zeroes);
            return final;
        };
        const decode = (string) => {
            const buffer = decodeUnsafe(string);
            if (buffer)
                return buffer;
            throw new Error("Non-base" + BASE + " character");
        };
        return { encode, decodeUnsafe, decode };
    }
    const encode = (source) => {
        if (source instanceof Uint8Array) ;
        else if (ArrayBuffer.isView(source)) {
            source = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
        }
        else if (Array.isArray(source)) {
            source = Uint8Array.from(source);
        }
        if (!(source instanceof Uint8Array)) {
            throw new TypeError("Expected Uint8Array");
        }
        if (source.length === 0) {
            return "";
        }
        // Skip & count leading zeroes.
        let zeroes = 0;
        let length = 0;
        let pbegin = 0;
        const pend = source.length;
        while (pbegin !== pend && source[pbegin] === 0) {
            pbegin++;
            zeroes++;
        }
        // Allocate enough space in big-endian base58 representation.
        const size = ((pend - pbegin) * iFACTOR + 1) >>> 0;
        const b58 = new Uint8Array(size);
        // Process the bytes.
        while (pbegin !== pend) {
            let carry = source[pbegin];
            // Apply "b58 = b58 * 256 + ch".
            let i = 0;
            for (let it1 = size - 1; (carry !== 0 || i < length) && it1 !== -1; it1--, i++) {
                carry += (b58[it1] << 8) >>> 0;
                b58[it1] = (carry % BASE) >>> 0;
                carry = (carry / BASE) >>> 0;
            }
            if (carry !== 0) {
                throw new Error("Non-zero carry");
            }
            length = i;
            pbegin++;
        }
        // Skip leading zeroes in base58 result.
        let it2 = size - length;
        while (it2 !== size && b58[it2] === 0) {
            it2++;
        }
        // Translate the result into a string.
        let str = LEADER.repeat(zeroes);
        for (; it2 < size; ++it2) {
            str += ALPHABET.charAt(b58[it2]);
        }
        return str;
    };
    const decodeUnsafe = (source) => {
        if (typeof source !== "string") {
            throw new TypeError("Expected String");
        }
        if (source.length === 0) {
            return new Uint8Array();
        }
        let psz = 0;
        // Skip and count leading '1's.
        let zeroes = 0;
        let length = 0;
        while (source.charCodeAt(psz) === LEADER_CODE) {
            zeroes++;
            psz++;
        }
        // Allocate enough space in big-endian base256 representation.
        const size = ((source.length - psz) * FACTOR + 1) >>> 0; // log(58) / log(256), rounded up.
        let b256 = new Uint8Array(size);
        // Process the characters.
        for (; psz < source.length; psz++) {
            // Decode character
            let carry = BASE_MAP[source.charCodeAt(psz)];
            // Invalid character
            if (carry === 255) {
                return;
            }
            let i = 0;
            for (let it3 = size - 1; (carry !== 0 || i < length) && it3 !== -1; it3--, i++) {
                carry += (BASE * b256[it3]) >>> 0;
                b256[it3] = (carry & 0xff) >>> 0;
                carry = (carry >> 8) >>> 0;
            }
            if (carry !== 0) {
                throw new Error("Non-zero carry");
            }
            length = i;
        }
        // Skip leading zeroes in b256.
        let it4 = size - length;
        while (it4 !== size && b256[it4] === 0) {
            it4++;
        }
        let vch = new Uint8Array(zeroes + (size - it4));
        let j = zeroes;
        while (it4 !== size) {
            vch[j++] = b256[it4++];
        }
        return vch;
    };
    const decode = (string) => {
        const buffer = decodeUnsafe(string);
        if (buffer) {
            return buffer;
        }
        throw new Error("Non-base" + BASE + " character");
    };
    return {
        encode,
        decodeUnsafe,
        decode,
    };
};

const ALPHABET$4 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const ALPHABET_HEX = "0123456789ABCDEFGHIJKLMNOPQRSTUV";
const base32 = base(ALPHABET$4);
const base32Hex = base(ALPHABET_HEX);
const decode$2 = base32.decode;
const decodeHex = base32Hex.decode;
const encode$2 = base32.encode;
const encodeHex = base32Hex.encode;
const isBase32 = (string, hex = false) => {
    if (typeof string !== "string")
        return false;
    for (let i = 0; i < string.length; i++) {
        const character = string.charCodeAt(i);
        if (hex
            ? !((character >= 48 && character <= 57) || (character >= 65 && character <= 86))
            : !((character >= 65 && character <= 90) || (character >= 50 && character <= 55))) {
            return false;
        }
    }
    return true;
};
const isBase32Hex = (string) => {
    return isBase32(string, true);
};
var base32$1 = {
    encode: encode$2,
    decode: decode$2,
    encodeHex,
    decodeHex,
    isBase32,
    isBase32Hex,
};

const ALPHABET$3 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const base58$1 = base(ALPHABET$3);
const ALPHABET_MAP = new Uint8Array(128);
for (const character of ALPHABET$3) {
    ALPHABET_MAP[character.charCodeAt(0)] = 1;
}
const isInAlphabet = (value, alphabetMap) => {
    if (typeof value !== "string") {
        return false;
    }
    for (let i = 0; i < value.length; i++) {
        if (alphabetMap[value.charCodeAt(i)] !== 1) {
            return false;
        }
    }
    return true;
};
const encode$1 = base58$1.encode;
const decode$1 = base58$1.decode;
const isBase58 = (string) => isInAlphabet(string, ALPHABET_MAP);
var base58$2 = {
    encode: encode$1,
    decode: decode$1,
    isBase58,
};

var isHex = string => /^[A-F0-9]+$/i.test(
  string.startsWith('0x') ?
  string.slice(2) :
  string
);

const asBytes = (source) => {
    if (source instanceof Uint8Array)
        return source;
    // Keep legacy ArrayLike coercion. Typed-array callers take the zero-copy path.
    const bytes = new Uint8Array(source.length);
    bytes.set(source);
    return bytes;
};
var index$2 = (input, prefix) => encodeFrames(input.map(asBytes));

/*! pako 2.2.0 https://github.com/nodeca/pako @license (MIT AND Zlib) */
// (C) 1995-2013 Jean-loup Gailly and Mark Adler
// (C) 2014-2017 Vitaly Puzrin and Andrey Tupitsin
//
// This software is provided 'as-is', without any express or implied
// warranty. In no event will the authors be held liable for any damages
// arising from the use of this software.
//
// Permission is granted to anyone to use this software for any purpose,
// including commercial applications, and to alter it and redistribute it
// freely, subject to the following restrictions:
//
// 1. The origin of this software must not be misrepresented; you must not
//   claim that you wrote the original software. If you use this software
//   in a product, an acknowledgment in the product documentation would be
//   appreciated but is not required.
// 2. Altered source versions must be plainly marked as such, and must not be
//   misrepresented as being the original software.
// 3. This notice may not be removed or altered from any source distribution.

/* eslint-disable space-unary-ops */

/* Public constants ==========================================================*/
/* ===========================================================================*/


//const Z_FILTERED          = 1;
//const Z_HUFFMAN_ONLY      = 2;
//const Z_RLE               = 3;
const Z_FIXED$1               = 4;
//const Z_DEFAULT_STRATEGY  = 0;

/* Possible values of the data_type field (though see inflate()) */
const Z_BINARY              = 0;
const Z_TEXT                = 1;
//const Z_ASCII             = 1; // = Z_TEXT
const Z_UNKNOWN$1             = 2;

/*============================================================================*/


function zero$1(buf) { let len = buf.length; while (--len >= 0) { buf[len] = 0; } }

// From zutil.h

const STORED_BLOCK = 0;
const STATIC_TREES = 1;
const DYN_TREES    = 2;
/* The three kinds of block type */

const MIN_MATCH$1    = 3;
const MAX_MATCH$1    = 258;
/* The minimum and maximum match lengths */

// From deflate.h
/* ===========================================================================
 * Internal compression state.
 */

const LENGTH_CODES$1  = 29;
/* number of length codes, not counting the special END_BLOCK code */

const LITERALS$1      = 256;
/* number of literal bytes 0..255 */

const L_CODES$1       = LITERALS$1 + 1 + LENGTH_CODES$1;
/* number of Literal or Length codes, including the END_BLOCK code */

const D_CODES$1       = 30;
/* number of distance codes */

const BL_CODES$1      = 19;
/* number of codes used to transfer the bit lengths */

const HEAP_SIZE$1     = 2 * L_CODES$1 + 1;
/* maximum heap size */

const MAX_BITS$1      = 15;
/* All codes must not exceed MAX_BITS bits */

const Buf_size      = 16;
/* size of bit buffer in bi_buf */


/* ===========================================================================
 * Constants
 */

const MAX_BL_BITS = 7;
/* Bit length codes must not exceed MAX_BL_BITS bits */

const END_BLOCK   = 256;
/* end of block literal code */

const REP_3_6     = 16;
/* repeat previous bit length 3-6 times (2 bits of repeat count) */

const REPZ_3_10   = 17;
/* repeat a zero length 3-10 times  (3 bits of repeat count) */

const REPZ_11_138 = 18;
/* repeat a zero length 11-138 times  (7 bits of repeat count) */

/* eslint-disable comma-spacing,array-bracket-spacing */
const extra_lbits =   /* extra bits for each length code */
  new Uint8Array([0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0]);

const extra_dbits =   /* extra bits for each distance code */
  new Uint8Array([0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13]);

const extra_blbits =  /* extra bits for each bit length code */
  new Uint8Array([0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,2,3,7]);

const bl_order =
  new Uint8Array([16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15]);
/* eslint-enable comma-spacing,array-bracket-spacing */

/* The lengths of the bit length codes are sent in order of decreasing
 * probability, to avoid transmitting the lengths for unused bit length codes.
 */

/* ===========================================================================
 * Local data. These are initialized only once.
 */

// We pre-fill arrays with 0 to avoid uninitialized gaps

const DIST_CODE_LEN = 512; /* see definition of array dist_code below */

// !!!! Use flat array instead of structure, Freq = i*2, Len = i*2+1
const static_ltree  = new Array((L_CODES$1 + 2) * 2);
zero$1(static_ltree);
/* The static literal tree. Since the bit lengths are imposed, there is no
 * need for the L_CODES extra codes used during heap construction. However
 * The codes 286 and 287 are needed to build a canonical tree (see _tr_init
 * below).
 */

const static_dtree  = new Array(D_CODES$1 * 2);
zero$1(static_dtree);
/* The static distance tree. (Actually a trivial tree since all codes use
 * 5 bits.)
 */

const _dist_code    = new Array(DIST_CODE_LEN);
zero$1(_dist_code);
/* Distance codes. The first 256 values correspond to the distances
 * 3 .. 258, the last 256 values correspond to the top 8 bits of
 * the 15 bit distances.
 */

const _length_code  = new Array(MAX_MATCH$1 - MIN_MATCH$1 + 1);
zero$1(_length_code);
/* length code for each normalized match length (0 == MIN_MATCH) */

const base_length   = new Array(LENGTH_CODES$1);
zero$1(base_length);
/* First normalized length for each code (0 = MIN_MATCH) */

const base_dist     = new Array(D_CODES$1);
zero$1(base_dist);
/* First normalized distance for each code (0 = distance of 1) */


function StaticTreeDesc(static_tree, extra_bits, extra_base, elems, max_length) {

  this.static_tree  = static_tree;  /* static tree or NULL */
  this.extra_bits   = extra_bits;   /* extra bits for each code or NULL */
  this.extra_base   = extra_base;   /* base index for extra_bits */
  this.elems        = elems;        /* max number of elements in the tree */
  this.max_length   = max_length;   /* max bit length for the codes */

  // show if `static_tree` has data or dummy - needed for monomorphic objects
  this.has_stree    = static_tree && static_tree.length;
}


let static_l_desc;
let static_d_desc;
let static_bl_desc;


function TreeDesc(dyn_tree, stat_desc) {
  this.dyn_tree = dyn_tree;     /* the dynamic tree */
  this.max_code = 0;            /* largest code with non zero frequency */
  this.stat_desc = stat_desc;   /* the corresponding static tree */
}



const d_code = (dist) => {

  return dist < 256 ? _dist_code[dist] : _dist_code[256 + (dist >>> 7)];
};


/* ===========================================================================
 * Output a short LSB first on the stream.
 * IN assertion: there is enough room in pendingBuf.
 */
const put_short = (s, w) => {
//    put_byte(s, (uch)((w) & 0xff));
//    put_byte(s, (uch)((ush)(w) >> 8));
  s.pending_buf[s.pending++] = (w) & 0xff;
  s.pending_buf[s.pending++] = (w >>> 8) & 0xff;
};


/* ===========================================================================
 * Send a value on a given number of bits.
 * IN assertion: length <= 16 and value fits in length bits.
 */
const send_bits = (s, value, length) => {

  if (s.bi_valid > (Buf_size - length)) {
    s.bi_buf |= (value << s.bi_valid) & 0xffff;
    put_short(s, s.bi_buf);
    s.bi_buf = value >> (Buf_size - s.bi_valid);
    s.bi_valid += length - Buf_size;
  } else {
    s.bi_buf |= (value << s.bi_valid) & 0xffff;
    s.bi_valid += length;
  }
};


const send_code = (s, c, tree) => {

  send_bits(s, tree[c * 2]/*.Code*/, tree[c * 2 + 1]/*.Len*/);
};


/* ===========================================================================
 * Reverse the first len bits of a code, using straightforward code (a faster
 * method would use a table)
 * IN assertion: 1 <= len <= 15
 */
const bi_reverse = (code, len) => {

  let res = 0;
  do {
    res |= code & 1;
    code >>>= 1;
    res <<= 1;
  } while (--len > 0);
  return res >>> 1;
};


/* ===========================================================================
 * Flush the bit buffer, keeping at most 7 bits in it.
 */
const bi_flush = (s) => {

  if (s.bi_valid === 16) {
    put_short(s, s.bi_buf);
    s.bi_buf = 0;
    s.bi_valid = 0;

  } else if (s.bi_valid >= 8) {
    s.pending_buf[s.pending++] = s.bi_buf & 0xff;
    s.bi_buf >>= 8;
    s.bi_valid -= 8;
  }
};


/* ===========================================================================
 * Compute the optimal bit lengths for a tree and update the total bit length
 * for the current block.
 * IN assertion: the fields freq and dad are set, heap[heap_max] and
 *    above are the tree nodes sorted by increasing frequency.
 * OUT assertions: the field len is set to the optimal bit length, the
 *     array bl_count contains the frequencies for each bit length.
 *     The length opt_len is updated; static_len is also updated if stree is
 *     not null.
 */
const gen_bitlen = (s, desc) => {
//    deflate_state *s;
//    tree_desc *desc;    /* the tree descriptor */

  const tree            = desc.dyn_tree;
  const max_code        = desc.max_code;
  const stree           = desc.stat_desc.static_tree;
  const has_stree       = desc.stat_desc.has_stree;
  const extra           = desc.stat_desc.extra_bits;
  const base            = desc.stat_desc.extra_base;
  const max_length      = desc.stat_desc.max_length;
  let h;              /* heap index */
  let n, m;           /* iterate over the tree elements */
  let bits;           /* bit length */
  let xbits;          /* extra bits */
  let f;              /* frequency */
  let overflow = 0;   /* number of elements with bit length too large */

  for (bits = 0; bits <= MAX_BITS$1; bits++) {
    s.bl_count[bits] = 0;
  }

  /* In a first pass, compute the optimal bit lengths (which may
   * overflow in the case of the bit length tree).
   */
  tree[s.heap[s.heap_max] * 2 + 1]/*.Len*/ = 0; /* root of the heap */

  for (h = s.heap_max + 1; h < HEAP_SIZE$1; h++) {
    n = s.heap[h];
    bits = tree[tree[n * 2 + 1]/*.Dad*/ * 2 + 1]/*.Len*/ + 1;
    if (bits > max_length) {
      bits = max_length;
      overflow++;
    }
    tree[n * 2 + 1]/*.Len*/ = bits;
    /* We overwrite tree[n].Dad which is no longer needed */

    if (n > max_code) { continue; } /* not a leaf node */

    s.bl_count[bits]++;
    xbits = 0;
    if (n >= base) {
      xbits = extra[n - base];
    }
    f = tree[n * 2]/*.Freq*/;
    s.opt_len += f * (bits + xbits);
    if (has_stree) {
      s.static_len += f * (stree[n * 2 + 1]/*.Len*/ + xbits);
    }
  }
  if (overflow === 0) { return; }

  // Tracev((stderr,"\nbit length overflow\n"));
  /* This happens for example on obj2 and pic of the Calgary corpus */

  /* Find the first bit length which could increase: */
  do {
    bits = max_length - 1;
    while (s.bl_count[bits] === 0) { bits--; }
    s.bl_count[bits]--;      /* move one leaf down the tree */
    s.bl_count[bits + 1] += 2; /* move one overflow item as its brother */
    s.bl_count[max_length]--;
    /* The brother of the overflow item also moves one step up,
     * but this does not affect bl_count[max_length]
     */
    overflow -= 2;
  } while (overflow > 0);

  /* Now recompute all bit lengths, scanning in increasing frequency.
   * h is still equal to HEAP_SIZE. (It is simpler to reconstruct all
   * lengths instead of fixing only the wrong ones. This idea is taken
   * from 'ar' written by Haruhiko Okumura.)
   */
  for (bits = max_length; bits !== 0; bits--) {
    n = s.bl_count[bits];
    while (n !== 0) {
      m = s.heap[--h];
      if (m > max_code) { continue; }
      if (tree[m * 2 + 1]/*.Len*/ !== bits) {
        // Tracev((stderr,"code %d bits %d->%d\n", m, tree[m].Len, bits));
        s.opt_len += (bits - tree[m * 2 + 1]/*.Len*/) * tree[m * 2]/*.Freq*/;
        tree[m * 2 + 1]/*.Len*/ = bits;
      }
      n--;
    }
  }
};


/* ===========================================================================
 * Generate the codes for a given tree and bit counts (which need not be
 * optimal).
 * IN assertion: the array bl_count contains the bit length statistics for
 * the given tree and the field len is set for all tree elements.
 * OUT assertion: the field code is set for all tree elements of non
 *     zero code length.
 */
const gen_codes = (tree, max_code, bl_count) => {
//    ct_data *tree;             /* the tree to decorate */
//    int max_code;              /* largest code with non zero frequency */
//    ushf *bl_count;            /* number of codes at each bit length */

  const next_code = new Array(MAX_BITS$1 + 1); /* next code value for each bit length */
  let code = 0;              /* running code value */
  let bits;                  /* bit index */
  let n;                     /* code index */

  /* The distribution counts are first used to generate the code values
   * without bit reversal.
   */
  for (bits = 1; bits <= MAX_BITS$1; bits++) {
    code = (code + bl_count[bits - 1]) << 1;
    next_code[bits] = code;
  }
  /* Check that the bit counts in bl_count are consistent. The last code
   * must be all ones.
   */
  //Assert (code + bl_count[MAX_BITS]-1 == (1<<MAX_BITS)-1,
  //        "inconsistent bit counts");
  //Tracev((stderr,"\ngen_codes: max_code %d ", max_code));

  for (n = 0;  n <= max_code; n++) {
    let len = tree[n * 2 + 1]/*.Len*/;
    if (len === 0) { continue; }
    /* Now reverse the bits */
    tree[n * 2]/*.Code*/ = bi_reverse(next_code[len]++, len);

    //Tracecv(tree != static_ltree, (stderr,"\nn %3d %c l %2d c %4x (%x) ",
    //     n, (isgraph(n) ? n : ' '), len, tree[n].Code, next_code[len]-1));
  }
};


/* ===========================================================================
 * Initialize the various 'constant' tables.
 */
const tr_static_init = () => {

  let n;        /* iterates over tree elements */
  let bits;     /* bit counter */
  let length;   /* length value */
  let code;     /* code value */
  let dist;     /* distance index */
  const bl_count = new Array(MAX_BITS$1 + 1);
  /* number of codes at each bit length for an optimal tree */

  // do check in _tr_init()
  //if (static_init_done) return;

  /* For some embedded targets, global variables are not initialized: */
/*#ifdef NO_INIT_GLOBAL_POINTERS
  static_l_desc.static_tree = static_ltree;
  static_l_desc.extra_bits = extra_lbits;
  static_d_desc.static_tree = static_dtree;
  static_d_desc.extra_bits = extra_dbits;
  static_bl_desc.extra_bits = extra_blbits;
#endif*/

  /* Initialize the mapping length (0..255) -> length code (0..28) */
  length = 0;
  for (code = 0; code < LENGTH_CODES$1 - 1; code++) {
    base_length[code] = length;
    for (n = 0; n < (1 << extra_lbits[code]); n++) {
      _length_code[length++] = code;
    }
  }
  //Assert (length == 256, "tr_static_init: length != 256");
  /* Note that the length 255 (match length 258) can be represented
   * in two different ways: code 284 + 5 bits or code 285, so we
   * overwrite length_code[255] to use the best encoding:
   */
  _length_code[length - 1] = code;

  /* Initialize the mapping dist (0..32K) -> dist code (0..29) */
  dist = 0;
  for (code = 0; code < 16; code++) {
    base_dist[code] = dist;
    for (n = 0; n < (1 << extra_dbits[code]); n++) {
      _dist_code[dist++] = code;
    }
  }
  //Assert (dist == 256, "tr_static_init: dist != 256");
  dist >>= 7; /* from now on, all distances are divided by 128 */
  for (; code < D_CODES$1; code++) {
    base_dist[code] = dist << 7;
    for (n = 0; n < (1 << (extra_dbits[code] - 7)); n++) {
      _dist_code[256 + dist++] = code;
    }
  }
  //Assert (dist == 256, "tr_static_init: 256+dist != 512");

  /* Construct the codes of the static literal tree */
  for (bits = 0; bits <= MAX_BITS$1; bits++) {
    bl_count[bits] = 0;
  }

  n = 0;
  while (n <= 143) {
    static_ltree[n * 2 + 1]/*.Len*/ = 8;
    n++;
    bl_count[8]++;
  }
  while (n <= 255) {
    static_ltree[n * 2 + 1]/*.Len*/ = 9;
    n++;
    bl_count[9]++;
  }
  while (n <= 279) {
    static_ltree[n * 2 + 1]/*.Len*/ = 7;
    n++;
    bl_count[7]++;
  }
  while (n <= 287) {
    static_ltree[n * 2 + 1]/*.Len*/ = 8;
    n++;
    bl_count[8]++;
  }
  /* Codes 286 and 287 do not exist, but we must include them in the
   * tree construction to get a canonical Huffman tree (longest code
   * all ones)
   */
  gen_codes(static_ltree, L_CODES$1 + 1, bl_count);

  /* The static distance tree is trivial: */
  for (n = 0; n < D_CODES$1; n++) {
    static_dtree[n * 2 + 1]/*.Len*/ = 5;
    static_dtree[n * 2]/*.Code*/ = bi_reverse(n, 5);
  }

  // Now data ready and we can init static trees
  static_l_desc = new StaticTreeDesc(static_ltree, extra_lbits, LITERALS$1 + 1, L_CODES$1, MAX_BITS$1);
  static_d_desc = new StaticTreeDesc(static_dtree, extra_dbits, 0,          D_CODES$1, MAX_BITS$1);
  static_bl_desc = new StaticTreeDesc(new Array(0), extra_blbits, 0,         BL_CODES$1, MAX_BL_BITS);

  //static_init_done = true;
};


/* ===========================================================================
 * Initialize a new block.
 */
const init_block = (s) => {

  let n; /* iterates over tree elements */

  /* Initialize the trees. */
  for (n = 0; n < L_CODES$1;  n++) { s.dyn_ltree[n * 2]/*.Freq*/ = 0; }
  for (n = 0; n < D_CODES$1;  n++) { s.dyn_dtree[n * 2]/*.Freq*/ = 0; }
  for (n = 0; n < BL_CODES$1; n++) { s.bl_tree[n * 2]/*.Freq*/ = 0; }

  s.dyn_ltree[END_BLOCK * 2]/*.Freq*/ = 1;
  s.opt_len = s.static_len = 0;
  s.sym_next = s.matches = 0;
};


/* ===========================================================================
 * Flush the bit buffer and align the output on a byte boundary
 */
const bi_windup = (s) =>
{
  if (s.bi_valid > 8) {
    put_short(s, s.bi_buf);
  } else if (s.bi_valid > 0) {
    //put_byte(s, (Byte)s->bi_buf);
    s.pending_buf[s.pending++] = s.bi_buf;
  }
  s.bi_buf = 0;
  s.bi_valid = 0;
};

/* ===========================================================================
 * Compares to subtrees, using the tree depth as tie breaker when
 * the subtrees have equal frequency. This minimizes the worst case length.
 */
const smaller = (tree, n, m, depth) => {

  const _n2 = n * 2;
  const _m2 = m * 2;
  return (tree[_n2]/*.Freq*/ < tree[_m2]/*.Freq*/ ||
         (tree[_n2]/*.Freq*/ === tree[_m2]/*.Freq*/ && depth[n] <= depth[m]));
};

/* ===========================================================================
 * Restore the heap property by moving down the tree starting at node k,
 * exchanging a node with the smallest of its two sons if necessary, stopping
 * when the heap property is re-established (each father smaller than its
 * two sons).
 */
const pqdownheap = (s, tree, k) => {
//    deflate_state *s;
//    ct_data *tree;  /* the tree to restore */
//    int k;               /* node to move down */

  const v = s.heap[k];
  let j = k << 1;  /* left son of k */
  while (j <= s.heap_len) {
    /* Set j to the smallest of the two sons: */
    if (j < s.heap_len &&
      smaller(tree, s.heap[j + 1], s.heap[j], s.depth)) {
      j++;
    }
    /* Exit if v is smaller than both sons */
    if (smaller(tree, v, s.heap[j], s.depth)) { break; }

    /* Exchange v with the smallest son */
    s.heap[k] = s.heap[j];
    k = j;

    /* And continue down the tree, setting j to the left son of k */
    j <<= 1;
  }
  s.heap[k] = v;
};


// inlined manually
// const SMALLEST = 1;

/* ===========================================================================
 * Send the block data compressed using the given Huffman trees
 */
const compress_block = (s, ltree, dtree) => {
//    deflate_state *s;
//    const ct_data *ltree; /* literal tree */
//    const ct_data *dtree; /* distance tree */

  let dist;           /* distance of matched string */
  let lc;             /* match length or unmatched char (if dist == 0) */
  let sx = 0;         /* running index in sym_buf */
  let code;           /* the code to send */
  let extra;          /* number of extra bits to send */

  if (s.sym_next !== 0) {
    do {
      dist = s.pending_buf[s.sym_buf + sx++] & 0xff;
      dist += (s.pending_buf[s.sym_buf + sx++] & 0xff) << 8;
      lc = s.pending_buf[s.sym_buf + sx++];
      if (dist === 0) {
        send_code(s, lc, ltree); /* send a literal byte */
        //Tracecv(isgraph(lc), (stderr," '%c' ", lc));
      } else {
        /* Here, lc is the match length - MIN_MATCH */
        code = _length_code[lc];
        send_code(s, code + LITERALS$1 + 1, ltree); /* send the length code */
        extra = extra_lbits[code];
        if (extra !== 0) {
          lc -= base_length[code];
          send_bits(s, lc, extra);       /* send the extra length bits */
        }
        dist--; /* dist is now the match distance - 1 */
        code = d_code(dist);
        //Assert (code < D_CODES, "bad d_code");

        send_code(s, code, dtree);       /* send the distance code */
        extra = extra_dbits[code];
        if (extra !== 0) {
          dist -= base_dist[code];
          send_bits(s, dist, extra);   /* send the extra distance bits */
        }
      } /* literal or match pair ? */

      /* Check that the overlay between pending_buf and sym_buf is ok: */
      //Assert(s->pending < s->lit_bufsize + sx, "pendingBuf overflow");

    } while (sx < s.sym_next);
  }

  send_code(s, END_BLOCK, ltree);
};


/* ===========================================================================
 * Construct one Huffman tree and assigns the code bit strings and lengths.
 * Update the total bit length for the current block.
 * IN assertion: the field freq is set for all tree elements.
 * OUT assertions: the fields len and code are set to the optimal bit length
 *     and corresponding code. The length opt_len is updated; static_len is
 *     also updated if stree is not null. The field max_code is set.
 */
const build_tree = (s, desc) => {
//    deflate_state *s;
//    tree_desc *desc; /* the tree descriptor */

  const tree     = desc.dyn_tree;
  const stree    = desc.stat_desc.static_tree;
  const has_stree = desc.stat_desc.has_stree;
  const elems    = desc.stat_desc.elems;
  let n, m;          /* iterate over heap elements */
  let max_code = -1; /* largest code with non zero frequency */
  let node;          /* new node being created */

  /* Construct the initial heap, with least frequent element in
   * heap[SMALLEST]. The sons of heap[n] are heap[2*n] and heap[2*n+1].
   * heap[0] is not used.
   */
  s.heap_len = 0;
  s.heap_max = HEAP_SIZE$1;

  for (n = 0; n < elems; n++) {
    if (tree[n * 2]/*.Freq*/ !== 0) {
      s.heap[++s.heap_len] = max_code = n;
      s.depth[n] = 0;

    } else {
      tree[n * 2 + 1]/*.Len*/ = 0;
    }
  }

  /* The pkzip format requires that at least one distance code exists,
   * and that at least one bit should be sent even if there is only one
   * possible code. So to avoid special checks later on we force at least
   * two codes of non zero frequency.
   */
  while (s.heap_len < 2) {
    node = s.heap[++s.heap_len] = (max_code < 2 ? ++max_code : 0);
    tree[node * 2]/*.Freq*/ = 1;
    s.depth[node] = 0;
    s.opt_len--;

    if (has_stree) {
      s.static_len -= stree[node * 2 + 1]/*.Len*/;
    }
    /* node is 0 or 1 so it does not have extra bits */
  }
  desc.max_code = max_code;

  /* The elements heap[heap_len/2+1 .. heap_len] are leaves of the tree,
   * establish sub-heaps of increasing lengths:
   */
  for (n = (s.heap_len >> 1/*int /2*/); n >= 1; n--) { pqdownheap(s, tree, n); }

  /* Construct the Huffman tree by repeatedly combining the least two
   * frequent nodes.
   */
  node = elems;              /* next internal node of the tree */
  do {
    //pqremove(s, tree, n);  /* n = node of least frequency */
    /*** pqremove ***/
    n = s.heap[1/*SMALLEST*/];
    s.heap[1/*SMALLEST*/] = s.heap[s.heap_len--];
    pqdownheap(s, tree, 1/*SMALLEST*/);
    /***/

    m = s.heap[1/*SMALLEST*/]; /* m = node of next least frequency */

    s.heap[--s.heap_max] = n; /* keep the nodes sorted by frequency */
    s.heap[--s.heap_max] = m;

    /* Create a new node father of n and m */
    tree[node * 2]/*.Freq*/ = tree[n * 2]/*.Freq*/ + tree[m * 2]/*.Freq*/;
    s.depth[node] = (s.depth[n] >= s.depth[m] ? s.depth[n] : s.depth[m]) + 1;
    tree[n * 2 + 1]/*.Dad*/ = tree[m * 2 + 1]/*.Dad*/ = node;

    /* and insert the new node in the heap */
    s.heap[1/*SMALLEST*/] = node++;
    pqdownheap(s, tree, 1/*SMALLEST*/);

  } while (s.heap_len >= 2);

  s.heap[--s.heap_max] = s.heap[1/*SMALLEST*/];

  /* At this point, the fields freq and dad are set. We can now
   * generate the bit lengths.
   */
  gen_bitlen(s, desc);

  /* The field len is now set, we can generate the bit codes */
  gen_codes(tree, max_code, s.bl_count);
};


/* ===========================================================================
 * Scan a literal or distance tree to determine the frequencies of the codes
 * in the bit length tree.
 */
const scan_tree = (s, tree, max_code) => {
//    deflate_state *s;
//    ct_data *tree;   /* the tree to be scanned */
//    int max_code;    /* and its largest code of non zero frequency */

  let n;                     /* iterates over all tree elements */
  let prevlen = -1;          /* last emitted length */
  let curlen;                /* length of current code */

  let nextlen = tree[0 * 2 + 1]/*.Len*/; /* length of next code */

  let count = 0;             /* repeat count of the current code */
  let max_count = 7;         /* max repeat count */
  let min_count = 4;         /* min repeat count */

  if (nextlen === 0) {
    max_count = 138;
    min_count = 3;
  }
  tree[(max_code + 1) * 2 + 1]/*.Len*/ = 0xffff; /* guard */

  for (n = 0; n <= max_code; n++) {
    curlen = nextlen;
    nextlen = tree[(n + 1) * 2 + 1]/*.Len*/;

    if (++count < max_count && curlen === nextlen) {
      continue;

    } else if (count < min_count) {
      s.bl_tree[curlen * 2]/*.Freq*/ += count;

    } else if (curlen !== 0) {

      if (curlen !== prevlen) { s.bl_tree[curlen * 2]/*.Freq*/++; }
      s.bl_tree[REP_3_6 * 2]/*.Freq*/++;

    } else if (count <= 10) {
      s.bl_tree[REPZ_3_10 * 2]/*.Freq*/++;

    } else {
      s.bl_tree[REPZ_11_138 * 2]/*.Freq*/++;
    }

    count = 0;
    prevlen = curlen;

    if (nextlen === 0) {
      max_count = 138;
      min_count = 3;

    } else if (curlen === nextlen) {
      max_count = 6;
      min_count = 3;

    } else {
      max_count = 7;
      min_count = 4;
    }
  }
};


/* ===========================================================================
 * Send a literal or distance tree in compressed form, using the codes in
 * bl_tree.
 */
const send_tree = (s, tree, max_code) => {
//    deflate_state *s;
//    ct_data *tree; /* the tree to be scanned */
//    int max_code;       /* and its largest code of non zero frequency */

  let n;                     /* iterates over all tree elements */
  let prevlen = -1;          /* last emitted length */
  let curlen;                /* length of current code */

  let nextlen = tree[0 * 2 + 1]/*.Len*/; /* length of next code */

  let count = 0;             /* repeat count of the current code */
  let max_count = 7;         /* max repeat count */
  let min_count = 4;         /* min repeat count */

  /* tree[max_code+1].Len = -1; */  /* guard already set */
  if (nextlen === 0) {
    max_count = 138;
    min_count = 3;
  }

  for (n = 0; n <= max_code; n++) {
    curlen = nextlen;
    nextlen = tree[(n + 1) * 2 + 1]/*.Len*/;

    if (++count < max_count && curlen === nextlen) {
      continue;

    } else if (count < min_count) {
      do { send_code(s, curlen, s.bl_tree); } while (--count !== 0);

    } else if (curlen !== 0) {
      if (curlen !== prevlen) {
        send_code(s, curlen, s.bl_tree);
        count--;
      }
      //Assert(count >= 3 && count <= 6, " 3_6?");
      send_code(s, REP_3_6, s.bl_tree);
      send_bits(s, count - 3, 2);

    } else if (count <= 10) {
      send_code(s, REPZ_3_10, s.bl_tree);
      send_bits(s, count - 3, 3);

    } else {
      send_code(s, REPZ_11_138, s.bl_tree);
      send_bits(s, count - 11, 7);
    }

    count = 0;
    prevlen = curlen;
    if (nextlen === 0) {
      max_count = 138;
      min_count = 3;

    } else if (curlen === nextlen) {
      max_count = 6;
      min_count = 3;

    } else {
      max_count = 7;
      min_count = 4;
    }
  }
};


/* ===========================================================================
 * Construct the Huffman tree for the bit lengths and return the index in
 * bl_order of the last bit length code to send.
 */
const build_bl_tree = (s) => {

  let max_blindex;  /* index of last bit length code of non zero freq */

  /* Determine the bit length frequencies for literal and distance trees */
  scan_tree(s, s.dyn_ltree, s.l_desc.max_code);
  scan_tree(s, s.dyn_dtree, s.d_desc.max_code);

  /* Build the bit length tree: */
  build_tree(s, s.bl_desc);
  /* opt_len now includes the length of the tree representations, except
   * the lengths of the bit lengths codes and the 5+5+4 bits for the counts.
   */

  /* Determine the number of bit length codes to send. The pkzip format
   * requires that at least 4 bit length codes be sent. (appnote.txt says
   * 3 but the actual value used is 4.)
   */
  for (max_blindex = BL_CODES$1 - 1; max_blindex >= 3; max_blindex--) {
    if (s.bl_tree[bl_order[max_blindex] * 2 + 1]/*.Len*/ !== 0) {
      break;
    }
  }
  /* Update opt_len to include the bit length tree and counts */
  s.opt_len += 3 * (max_blindex + 1) + 5 + 5 + 4;
  //Tracev((stderr, "\ndyn trees: dyn %ld, stat %ld",
  //        s->opt_len, s->static_len));

  return max_blindex;
};


/* ===========================================================================
 * Send the header for a block using dynamic Huffman trees: the counts, the
 * lengths of the bit length codes, the literal tree and the distance tree.
 * IN assertion: lcodes >= 257, dcodes >= 1, blcodes >= 4.
 */
const send_all_trees = (s, lcodes, dcodes, blcodes) => {
//    deflate_state *s;
//    int lcodes, dcodes, blcodes; /* number of codes for each tree */

  let rank;                    /* index in bl_order */

  //Assert (lcodes >= 257 && dcodes >= 1 && blcodes >= 4, "not enough codes");
  //Assert (lcodes <= L_CODES && dcodes <= D_CODES && blcodes <= BL_CODES,
  //        "too many codes");
  //Tracev((stderr, "\nbl counts: "));
  send_bits(s, lcodes - 257, 5); /* not +255 as stated in appnote.txt */
  send_bits(s, dcodes - 1,   5);
  send_bits(s, blcodes - 4,  4); /* not -3 as stated in appnote.txt */
  for (rank = 0; rank < blcodes; rank++) {
    //Tracev((stderr, "\nbl code %2d ", bl_order[rank]));
    send_bits(s, s.bl_tree[bl_order[rank] * 2 + 1]/*.Len*/, 3);
  }
  //Tracev((stderr, "\nbl tree: sent %ld", s->bits_sent));

  send_tree(s, s.dyn_ltree, lcodes - 1); /* literal tree */
  //Tracev((stderr, "\nlit tree: sent %ld", s->bits_sent));

  send_tree(s, s.dyn_dtree, dcodes - 1); /* distance tree */
  //Tracev((stderr, "\ndist tree: sent %ld", s->bits_sent));
};


/* ===========================================================================
 * Check if the data type is TEXT or BINARY, using the following algorithm:
 * - TEXT if the two conditions below are satisfied:
 *    a) There are no non-portable control characters belonging to the
 *       "block list" (0..6, 14..25, 28..31).
 *    b) There is at least one printable character belonging to the
 *       "allow list" (9 {TAB}, 10 {LF}, 13 {CR}, 32..255).
 * - BINARY otherwise.
 * - The following partially-portable control characters form a
 *   "gray list" that is ignored in this detection algorithm:
 *   (7 {BEL}, 8 {BS}, 11 {VT}, 12 {FF}, 26 {SUB}, 27 {ESC}).
 * IN assertion: the fields Freq of dyn_ltree are set.
 */
const detect_data_type = (s) => {
  /* block_mask is the bit mask of block-listed bytes
   * set bits 0..6, 14..25, and 28..31
   * 0xf3ffc07f = binary 11110011111111111100000001111111
   */
  let block_mask = 0xf3ffc07f;
  let n;

  /* Check for non-textual ("block-listed") bytes. */
  for (n = 0; n <= 31; n++, block_mask >>>= 1) {
    if ((block_mask & 1) && (s.dyn_ltree[n * 2]/*.Freq*/ !== 0)) {
      return Z_BINARY;
    }
  }

  /* Check for textual ("allow-listed") bytes. */
  if (s.dyn_ltree[9 * 2]/*.Freq*/ !== 0 || s.dyn_ltree[10 * 2]/*.Freq*/ !== 0 ||
      s.dyn_ltree[13 * 2]/*.Freq*/ !== 0) {
    return Z_TEXT;
  }
  for (n = 32; n < LITERALS$1; n++) {
    if (s.dyn_ltree[n * 2]/*.Freq*/ !== 0) {
      return Z_TEXT;
    }
  }

  /* There are no "block-listed" or "allow-listed" bytes:
   * this stream either is empty or has tolerated ("gray-listed") bytes only.
   */
  return Z_BINARY;
};


let static_init_done = false;

/* ===========================================================================
 * Initialize the tree data structures for a new zlib stream.
 */
const _tr_init$1 = (s) =>
{

  if (!static_init_done) {
    tr_static_init();
    static_init_done = true;
  }

  s.l_desc  = new TreeDesc(s.dyn_ltree, static_l_desc);
  s.d_desc  = new TreeDesc(s.dyn_dtree, static_d_desc);
  s.bl_desc = new TreeDesc(s.bl_tree, static_bl_desc);

  s.bi_buf = 0;
  s.bi_valid = 0;

  /* Initialize the first block of the first file: */
  init_block(s);
};


/* ===========================================================================
 * Send a stored block
 */
const _tr_stored_block$1 = (s, buf, stored_len, last) => {
//DeflateState *s;
//charf *buf;       /* input block */
//ulg stored_len;   /* length of input block */
//int last;         /* one if this is the last block for a file */

  send_bits(s, (STORED_BLOCK << 1) + (last ? 1 : 0), 3);    /* send block type */
  bi_windup(s);        /* align on byte boundary */
  put_short(s, stored_len);
  put_short(s, ~stored_len);
  if (stored_len) {
    s.pending_buf.set(s.window.subarray(buf, buf + stored_len), s.pending);
  }
  s.pending += stored_len;
};


/* ===========================================================================
 * Send one empty static block to give enough lookahead for inflate.
 * This takes 10 bits, of which 7 may remain in the bit buffer.
 */
const _tr_align$1 = (s) => {
  send_bits(s, STATIC_TREES << 1, 3);
  send_code(s, END_BLOCK, static_ltree);
  bi_flush(s);
};


/* ===========================================================================
 * Determine the best encoding for the current block: dynamic trees, static
 * trees or store, and write out the encoded block.
 */
const _tr_flush_block$1 = (s, buf, stored_len, last) => {
//DeflateState *s;
//charf *buf;       /* input block, or NULL if too old */
//ulg stored_len;   /* length of input block */
//int last;         /* one if this is the last block for a file */

  let opt_lenb, static_lenb;  /* opt_len and static_len in bytes */
  let max_blindex = 0;        /* index of last bit length code of non zero freq */

  /* Build the Huffman trees unless a stored block is forced */
  if (s.level > 0) {

    /* Check if the file is binary or text */
    if (s.strm.data_type === Z_UNKNOWN$1) {
      s.strm.data_type = detect_data_type(s);
    }

    /* Construct the literal and distance trees */
    build_tree(s, s.l_desc);
    // Tracev((stderr, "\nlit data: dyn %ld, stat %ld", s->opt_len,
    //        s->static_len));

    build_tree(s, s.d_desc);
    // Tracev((stderr, "\ndist data: dyn %ld, stat %ld", s->opt_len,
    //        s->static_len));
    /* At this point, opt_len and static_len are the total bit lengths of
     * the compressed block data, excluding the tree representations.
     */

    /* Build the bit length tree for the above two trees, and get the index
     * in bl_order of the last bit length code to send.
     */
    max_blindex = build_bl_tree(s);

    /* Determine the best encoding. Compute the block lengths in bytes. */
    opt_lenb = (s.opt_len + 3 + 7) >>> 3;
    static_lenb = (s.static_len + 3 + 7) >>> 3;

    // Tracev((stderr, "\nopt %lu(%lu) stat %lu(%lu) stored %lu lit %u ",
    //        opt_lenb, s->opt_len, static_lenb, s->static_len, stored_len,
    //        s->sym_next / 3));

    if (static_lenb <= opt_lenb) { opt_lenb = static_lenb; }

  } else {
    // Assert(buf != (char*)0, "lost buf");
    opt_lenb = static_lenb = stored_len + 5; /* force a stored block */
  }

  if ((stored_len + 4 <= opt_lenb) && (buf !== -1)) {
    /* 4: two words for the lengths */

    /* The test buf != NULL is only necessary if LIT_BUFSIZE > WSIZE.
     * Otherwise we can't have processed more than WSIZE input bytes since
     * the last block flush, because compression would have been
     * successful. If LIT_BUFSIZE <= WSIZE, it is never too late to
     * transform a block into a stored block.
     */
    _tr_stored_block$1(s, buf, stored_len, last);

  } else if (s.strategy === Z_FIXED$1 || static_lenb === opt_lenb) {

    send_bits(s, (STATIC_TREES << 1) + (last ? 1 : 0), 3);
    compress_block(s, static_ltree, static_dtree);

  } else {
    send_bits(s, (DYN_TREES << 1) + (last ? 1 : 0), 3);
    send_all_trees(s, s.l_desc.max_code + 1, s.d_desc.max_code + 1, max_blindex + 1);
    compress_block(s, s.dyn_ltree, s.dyn_dtree);
  }
  // Assert (s->compressed_len == s->bits_sent, "bad compressed size");
  /* The above check is made mod 2^32, for files larger than 512 MB
   * and uLong implemented on 32 bits.
   */
  init_block(s);

  if (last) {
    bi_windup(s);
  }
  // Tracev((stderr,"\ncomprlen %lu(%lu) ", s->compressed_len>>3,
  //       s->compressed_len-7*last));
};

/* ===========================================================================
 * Save the match info and tally the frequency counts. Return true if
 * the current block must be flushed.
 */
const _tr_tally$1 = (s, dist, lc) => {
//    deflate_state *s;
//    unsigned dist;  /* distance of matched string */
//    unsigned lc;    /* match length-MIN_MATCH or unmatched char (if dist==0) */

  s.pending_buf[s.sym_buf + s.sym_next++] = dist;
  s.pending_buf[s.sym_buf + s.sym_next++] = dist >> 8;
  s.pending_buf[s.sym_buf + s.sym_next++] = lc;
  if (dist === 0) {
    /* lc is the unmatched char */
    s.dyn_ltree[lc * 2]/*.Freq*/++;
  } else {
    s.matches++;
    /* Here, lc is the match length - MIN_MATCH */
    dist--;             /* dist = match distance - 1 */
    //Assert((ush)dist < (ush)MAX_DIST(s) &&
    //       (ush)lc <= (ush)(MAX_MATCH-MIN_MATCH) &&
    //       (ush)d_code(dist) < (ush)D_CODES,  "_tr_tally: bad match");

    s.dyn_ltree[(_length_code[lc] + LITERALS$1 + 1) * 2]/*.Freq*/++;
    s.dyn_dtree[d_code(dist) * 2]/*.Freq*/++;
  }

  return (s.sym_next === s.sym_end);
};

var _tr_init_1  = _tr_init$1;
var _tr_stored_block_1 = _tr_stored_block$1;
var _tr_flush_block_1  = _tr_flush_block$1;
var _tr_tally_1 = _tr_tally$1;
var _tr_align_1 = _tr_align$1;

var trees = {
	_tr_init: _tr_init_1,
	_tr_stored_block: _tr_stored_block_1,
	_tr_flush_block: _tr_flush_block_1,
	_tr_tally: _tr_tally_1,
	_tr_align: _tr_align_1
};

// Note: adler32 takes 12% for level 0 and 2% for level 6.
// It isn't worth it to make additional optimizations as in original.
// Small size is preferable.

// (C) 1995-2013 Jean-loup Gailly and Mark Adler
// (C) 2014-2017 Vitaly Puzrin and Andrey Tupitsin
//
// This software is provided 'as-is', without any express or implied
// warranty. In no event will the authors be held liable for any damages
// arising from the use of this software.
//
// Permission is granted to anyone to use this software for any purpose,
// including commercial applications, and to alter it and redistribute it
// freely, subject to the following restrictions:
//
// 1. The origin of this software must not be misrepresented; you must not
//   claim that you wrote the original software. If you use this software
//   in a product, an acknowledgment in the product documentation would be
//   appreciated but is not required.
// 2. Altered source versions must be plainly marked as such, and must not be
//   misrepresented as being the original software.
// 3. This notice may not be removed or altered from any source distribution.

const adler32 = (adler, buf, len, pos) => {
  let s1 = (adler & 0xffff) |0,
      s2 = ((adler >>> 16) & 0xffff) |0,
      n = 0;

  while (len !== 0) {
    // Set limit ~ twice less than 5552, to keep
    // s2 in 31-bits, because we force signed ints.
    // in other case %= will fail.
    n = len > 2000 ? 2000 : len;
    len -= n;

    do {
      s1 = (s1 + buf[pos++]) |0;
      s2 = (s2 + s1) |0;
    } while (--n);

    s1 %= 65521;
    s2 %= 65521;
  }

  return (s1 | (s2 << 16)) |0;
};


var adler32_1 = adler32;

// Note: we can't get significant speed boost here.
// So write code to minimize size - no pregenerated tables
// and array tools dependencies.

// (C) 1995-2013 Jean-loup Gailly and Mark Adler
// (C) 2014-2017 Vitaly Puzrin and Andrey Tupitsin
//
// This software is provided 'as-is', without any express or implied
// warranty. In no event will the authors be held liable for any damages
// arising from the use of this software.
//
// Permission is granted to anyone to use this software for any purpose,
// including commercial applications, and to alter it and redistribute it
// freely, subject to the following restrictions:
//
// 1. The origin of this software must not be misrepresented; you must not
//   claim that you wrote the original software. If you use this software
//   in a product, an acknowledgment in the product documentation would be
//   appreciated but is not required.
// 2. Altered source versions must be plainly marked as such, and must not be
//   misrepresented as being the original software.
// 3. This notice may not be removed or altered from any source distribution.

// Use ordinary array, since untyped makes no boost here
const makeTable = () => {
  let c, table = [];

  for (var n = 0; n < 256; n++) {
    c = n;
    for (var k = 0; k < 8; k++) {
      c = ((c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1));
    }
    table[n] = c;
  }

  return table;
};

// Create table on load. Just 255 signed longs. Not a problem.
const crcTable = new Uint32Array(makeTable());


const crc32 = (crc, buf, len, pos) => {
  const t = crcTable;
  const end = pos + len;

  crc ^= -1;

  for (let i = pos; i < end; i++) {
    crc = (crc >>> 8) ^ t[(crc ^ buf[i]) & 0xFF];
  }

  return (crc ^ (-1)); // >>> 0;
};


var crc32_1 = crc32;

// (C) 1995-2013 Jean-loup Gailly and Mark Adler
// (C) 2014-2017 Vitaly Puzrin and Andrey Tupitsin
//
// This software is provided 'as-is', without any express or implied
// warranty. In no event will the authors be held liable for any damages
// arising from the use of this software.
//
// Permission is granted to anyone to use this software for any purpose,
// including commercial applications, and to alter it and redistribute it
// freely, subject to the following restrictions:
//
// 1. The origin of this software must not be misrepresented; you must not
//   claim that you wrote the original software. If you use this software
//   in a product, an acknowledgment in the product documentation would be
//   appreciated but is not required.
// 2. Altered source versions must be plainly marked as such, and must not be
//   misrepresented as being the original software.
// 3. This notice may not be removed or altered from any source distribution.

var messages = {
  2:      'need dictionary',     /* Z_NEED_DICT       2  */
  1:      'stream end',          /* Z_STREAM_END      1  */
  0:      '',                    /* Z_OK              0  */
  '-1':   'file error',          /* Z_ERRNO         (-1) */
  '-2':   'stream error',        /* Z_STREAM_ERROR  (-2) */
  '-3':   'data error',          /* Z_DATA_ERROR    (-3) */
  '-4':   'insufficient memory', /* Z_MEM_ERROR     (-4) */
  '-5':   'buffer error',        /* Z_BUF_ERROR     (-5) */
  '-6':   'incompatible version' /* Z_VERSION_ERROR (-6) */
};

// (C) 1995-2013 Jean-loup Gailly and Mark Adler
// (C) 2014-2017 Vitaly Puzrin and Andrey Tupitsin
//
// This software is provided 'as-is', without any express or implied
// warranty. In no event will the authors be held liable for any damages
// arising from the use of this software.
//
// Permission is granted to anyone to use this software for any purpose,
// including commercial applications, and to alter it and redistribute it
// freely, subject to the following restrictions:
//
// 1. The origin of this software must not be misrepresented; you must not
//   claim that you wrote the original software. If you use this software
//   in a product, an acknowledgment in the product documentation would be
//   appreciated but is not required.
// 2. Altered source versions must be plainly marked as such, and must not be
//   misrepresented as being the original software.
// 3. This notice may not be removed or altered from any source distribution.

var constants$2 = {

  /* Allowed flush values; see deflate() and inflate() below for details */
  Z_NO_FLUSH:         0,
  Z_PARTIAL_FLUSH:    1,
  Z_SYNC_FLUSH:       2,
  Z_FULL_FLUSH:       3,
  Z_FINISH:           4,
  Z_BLOCK:            5,
  Z_TREES:            6,

  /* Return codes for the compression/decompression functions. Negative values
  * are errors, positive values are used for special but normal events.
  */
  Z_OK:               0,
  Z_STREAM_END:       1,
  Z_NEED_DICT:        2,
  Z_ERRNO:           -1,
  Z_STREAM_ERROR:    -2,
  Z_DATA_ERROR:      -3,
  Z_MEM_ERROR:       -4,
  Z_BUF_ERROR:       -5,
  //Z_VERSION_ERROR: -6,

  /* compression levels */
  Z_NO_COMPRESSION:         0,
  Z_BEST_SPEED:             1,
  Z_BEST_COMPRESSION:       9,
  Z_DEFAULT_COMPRESSION:   -1,


  Z_FILTERED:               1,
  Z_HUFFMAN_ONLY:           2,
  Z_RLE:                    3,
  Z_FIXED:                  4,
  Z_DEFAULT_STRATEGY:       0,

  /* Possible values of the data_type field (though see inflate()) */
  Z_BINARY:                 0,
  Z_TEXT:                   1,
  //Z_ASCII:                1, // = Z_TEXT (deprecated)
  Z_UNKNOWN:                2,

  /* The deflate compression method */
  Z_DEFLATED:               8
  //Z_NULL:                 null // Use -1 or null inline, depending on var type
};

// (C) 1995-2013 Jean-loup Gailly and Mark Adler
// (C) 2014-2017 Vitaly Puzrin and Andrey Tupitsin
//
// This software is provided 'as-is', without any express or implied
// warranty. In no event will the authors be held liable for any damages
// arising from the use of this software.
//
// Permission is granted to anyone to use this software for any purpose,
// including commercial applications, and to alter it and redistribute it
// freely, subject to the following restrictions:
//
// 1. The origin of this software must not be misrepresented; you must not
//   claim that you wrote the original software. If you use this software
//   in a product, an acknowledgment in the product documentation would be
//   appreciated but is not required.
// 2. Altered source versions must be plainly marked as such, and must not be
//   misrepresented as being the original software.
// 3. This notice may not be removed or altered from any source distribution.

const { _tr_init, _tr_stored_block, _tr_flush_block, _tr_tally, _tr_align } = trees;




/* Public constants ==========================================================*/
/* ===========================================================================*/

const {
  Z_NO_FLUSH: Z_NO_FLUSH$2, Z_PARTIAL_FLUSH, Z_FULL_FLUSH: Z_FULL_FLUSH$1, Z_FINISH: Z_FINISH$3, Z_BLOCK: Z_BLOCK$1,
  Z_OK: Z_OK$3, Z_STREAM_END: Z_STREAM_END$3, Z_STREAM_ERROR: Z_STREAM_ERROR$2, Z_DATA_ERROR: Z_DATA_ERROR$2, Z_BUF_ERROR: Z_BUF_ERROR$2,
  Z_DEFAULT_COMPRESSION: Z_DEFAULT_COMPRESSION$1,
  Z_FILTERED, Z_HUFFMAN_ONLY, Z_RLE, Z_FIXED, Z_DEFAULT_STRATEGY: Z_DEFAULT_STRATEGY$1,
  Z_UNKNOWN,
  Z_DEFLATED: Z_DEFLATED$2
} = constants$2;

/*============================================================================*/


const MAX_MEM_LEVEL = 9;
/* Maximum value for memLevel in deflateInit2 */
const MAX_WBITS$1 = 15;
/* 32K LZ77 window */
const DEF_MEM_LEVEL = 8;


const LENGTH_CODES  = 29;
/* number of length codes, not counting the special END_BLOCK code */
const LITERALS      = 256;
/* number of literal bytes 0..255 */
const L_CODES       = LITERALS + 1 + LENGTH_CODES;
/* number of Literal or Length codes, including the END_BLOCK code */
const D_CODES       = 30;
/* number of distance codes */
const BL_CODES      = 19;
/* number of codes used to transfer the bit lengths */
const HEAP_SIZE     = 2 * L_CODES + 1;
/* maximum heap size */
const MAX_BITS  = 15;
/* All codes must not exceed MAX_BITS bits */

const MIN_MATCH = 3;
const MAX_MATCH = 258;
const MIN_LOOKAHEAD = (MAX_MATCH + MIN_MATCH + 1);

const PRESET_DICT = 0x20;

const INIT_STATE    =  42;    /* zlib header -> BUSY_STATE */
//#ifdef GZIP
const GZIP_STATE    =  57;    /* gzip header -> BUSY_STATE | EXTRA_STATE */
//#endif
const EXTRA_STATE   =  69;    /* gzip extra block -> NAME_STATE */
const NAME_STATE    =  73;    /* gzip file name -> COMMENT_STATE */
const COMMENT_STATE =  91;    /* gzip comment -> HCRC_STATE */
const HCRC_STATE    = 103;    /* gzip header CRC -> BUSY_STATE */
const BUSY_STATE    = 113;    /* deflate -> FINISH_STATE */
const FINISH_STATE  = 666;    /* stream complete */

const BS_NEED_MORE      = 1; /* block not completed, need more input or more output */
const BS_BLOCK_DONE     = 2; /* block flush performed */
const BS_FINISH_STARTED = 3; /* finish started, need only more output at next deflate */
const BS_FINISH_DONE    = 4; /* finish done, accept no more input or output */

const OS_CODE = 0x03; // Unix :) . Don't detect, use this default.

const err = (strm, errorCode) => {
  strm.msg = messages[errorCode];
  return errorCode;
};

const rank = (f) => {
  return ((f) * 2) - ((f) > 4 ? 9 : 0);
};

const zero = (buf) => {
  let len = buf.length; while (--len >= 0) { buf[len] = 0; }
};

/* ===========================================================================
 * Slide the hash table when sliding the window down (could be avoided with 32
 * bit values at the expense of memory usage). We slide even when level == 0 to
 * keep the hash table consistent if we switch back to level > 0 later.
 */
const slide_hash = (s) => {
  let n, m;
  let p;
  let wsize = s.w_size;

  n = s.hash_size;
  p = n;
  do {
    m = s.head[--p];
    s.head[p] = (m >= wsize ? m - wsize : 0);
  } while (--n);
  n = wsize;
//#ifndef FASTEST
  p = n;
  do {
    m = s.prev[--p];
    s.prev[p] = (m >= wsize ? m - wsize : 0);
    /* If n is not on any hash chain, prev[n] is garbage but
     * its value will never be used.
     */
  } while (--n);
//#endif
};

/* eslint-disable new-cap */
let HASH = (s, prev, data) => ((prev << s.hash_shift) ^ data) & s.hash_mask;


/* ===========================================================================
 * Insert string str in the dictionary and set match_head to the previous head
 * of the hash chain (the most recent string with same hash key). Return
 * the previous length of the hash chain.
 * IN  assertion: all calls to INSERT_STRING are made with consecutive input
 *    characters and the first MIN_MATCH bytes of str are valid (except for
 *    the last MIN_MATCH-1 bytes of the input file).
 */
const INSERT_STRING = (s, str) => {
  let h;
  if (s.legacy_hash) {
    /* UPDATE_HASH(s, s->ins_h, s->window[(str) + (MIN_MATCH-1)]); */
    h = s.ins_h = HASH(s, s.ins_h, s.window[str + MIN_MATCH - 1]);
  } else {
    // ANZAC++ hash: reads 4 bytes, matches node.js zlib output (legacyHash
    // restores classic zlib hash). Faster, with fewer collisions.
    const w = s.window;
    // Read 4 bytes little-endian. Math.imul reproduces C uint32 overflow in
    // `(value * 66521 + 66521) >> 16` exactly.
    const value = w[str] | (w[str + 1] << 8) | (w[str + 2] << 16) | (w[str + 3] << 24);
    h = s.ins_h = ((Math.imul(value, 66521) + 66521) >>> 16) & s.hash_mask;
  }
  const hash_head = s.prev[str & s.w_mask] = s.head[h];
  s.head[h] = str;
  return hash_head;
};


/* =========================================================================
 * Flush as much pending output as possible. All deflate() output, except for
 * some deflate_stored() output, goes through this function so some
 * applications may wish to modify it to avoid allocating a large
 * strm->next_out buffer and copying into it. (See also read_buf()).
 */
const flush_pending = (strm) => {
  const s = strm.state;

  //_tr_flush_bits(s);
  let len = s.pending;
  if (len > strm.avail_out) {
    len = strm.avail_out;
  }
  if (len === 0) { return; }

  strm.output.set(s.pending_buf.subarray(s.pending_out, s.pending_out + len), strm.next_out);
  strm.next_out  += len;
  s.pending_out  += len;
  strm.total_out += len;
  strm.avail_out -= len;
  s.pending      -= len;
  if (s.pending === 0) {
    s.pending_out = 0;
  }
};


const flush_block_only = (s, last) => {
  _tr_flush_block(s, (s.block_start >= 0 ? s.block_start : -1), s.strstart - s.block_start, last);
  s.block_start = s.strstart;
  flush_pending(s.strm);
};


const put_byte = (s, b) => {
  s.pending_buf[s.pending++] = b;
};


/* =========================================================================
 * Put a short in the pending buffer. The 16-bit value is put in MSB order.
 * IN assertion: the stream state is correct and there is enough room in
 * pending_buf.
 */
const putShortMSB = (s, b) => {

  //  put_byte(s, (Byte)(b >> 8));
//  put_byte(s, (Byte)(b & 0xff));
  s.pending_buf[s.pending++] = (b >>> 8) & 0xff;
  s.pending_buf[s.pending++] = b & 0xff;
};


/* ===========================================================================
 * Read a new buffer from the current input stream, update the adler32
 * and total number of bytes read.  All deflate() input goes through
 * this function so some applications may wish to modify it to avoid
 * allocating a large strm->input buffer and copying from it.
 * (See also flush_pending()).
 */
const read_buf = (strm, buf, start, size) => {

  let len = strm.avail_in;

  if (len > size) { len = size; }
  if (len === 0) { return 0; }

  strm.avail_in -= len;

  // zmemcpy(buf, strm->next_in, len);
  buf.set(strm.input.subarray(strm.next_in, strm.next_in + len), start);
  if (strm.state.wrap === 1) {
    strm.adler = adler32_1(strm.adler, buf, len, start);
  }

  else if (strm.state.wrap === 2) {
    strm.adler = crc32_1(strm.adler, buf, len, start);
  }

  strm.next_in += len;
  strm.total_in += len;

  return len;
};


/* ===========================================================================
 * Set match_start to the longest match starting at the given string and
 * return its length. Matches shorter or equal to prev_length are discarded,
 * in which case the result is equal to prev_length and match_start is
 * garbage.
 * IN assertions: cur_match is the head of the hash chain for the current
 *   string (strstart) and its distance is <= MAX_DIST, and prev_length >= 1
 * OUT assertion: the match length is not greater than s->lookahead.
 */
const longest_match = (s, cur_match) => {

  let chain_length = s.max_chain_length;      /* max hash chain length */
  let scan = s.strstart; /* current string */
  let match;                       /* matched string */
  let len;                           /* length of current match */
  let best_len = s.prev_length;              /* best match length so far */
  let nice_match = s.nice_match;             /* stop if match long enough */
  const limit = (s.strstart > (s.w_size - MIN_LOOKAHEAD)) ?
      s.strstart - (s.w_size - MIN_LOOKAHEAD) : 0/*NIL*/;

  const _win = s.window; // shortcut

  const wmask = s.w_mask;
  const prev  = s.prev;

  /* Stop when cur_match becomes <= limit. To simplify the code,
   * we prevent matches with the string of window index 0.
   */

  const strend = s.strstart + MAX_MATCH;
  let scan_end1  = _win[scan + best_len - 1];
  let scan_end   = _win[scan + best_len];

  /* The code is optimized for HASH_BITS >= 8 and MAX_MATCH-2 multiple of 16.
   * It is easy to get rid of this optimization if necessary.
   */
  // Assert(s->hash_bits >= 8 && MAX_MATCH == 258, "Code too clever");

  /* Do not waste too much time if we already have a good match: */
  if (s.prev_length >= s.good_match) {
    chain_length >>= 2;
  }
  /* Do not look for matches beyond the end of the input. This is necessary
   * to make deflate deterministic.
   */
  if (nice_match > s.lookahead) { nice_match = s.lookahead; }

  // Assert((ulg)s->strstart <= s->window_size-MIN_LOOKAHEAD, "need lookahead");

  do {
    // Assert(cur_match < s->strstart, "no future");
    match = cur_match;

    /* Skip to next match if the match length cannot increase
     * or if the match length is less than 2.  Note that the checks below
     * for insufficient lookahead only occur occasionally for performance
     * reasons.  Therefore uninitialized memory will be accessed, and
     * conditional jumps will be made that depend on those values.
     * However the length of the match is limited to the lookahead, so
     * the output of deflate is not affected by the uninitialized values.
     */

    if (_win[match + best_len]     !== scan_end  ||
        _win[match + best_len - 1] !== scan_end1 ||
        _win[match]                !== _win[scan] ||
        _win[++match]              !== _win[scan + 1]) {
      continue;
    }

    /* The check at best_len-1 can be removed because it will be made
     * again later. (This heuristic is not always a win.)
     * It is not necessary to compare scan[2] and match[2] since they
     * are always equal when the other bytes match, given that
     * the hash keys are equal and that HASH_BITS >= 8.
     */
    scan += 2;
    match++;
    // Assert(*scan == *match, "match[2]?");

    /* We check for insufficient lookahead only every 8th comparison;
     * the 256th check will be made at strstart+258.
     */
    do {
      /*jshint noempty:false*/
    } while (_win[++scan] === _win[++match] && _win[++scan] === _win[++match] &&
             _win[++scan] === _win[++match] && _win[++scan] === _win[++match] &&
             _win[++scan] === _win[++match] && _win[++scan] === _win[++match] &&
             _win[++scan] === _win[++match] && _win[++scan] === _win[++match] &&
             scan < strend);

    // Assert(scan <= s->window+(unsigned)(s->window_size-1), "wild scan");

    len = MAX_MATCH - (strend - scan);
    scan = strend - MAX_MATCH;

    if (len > best_len) {
      s.match_start = cur_match;
      best_len = len;
      if (len >= nice_match) {
        break;
      }
      scan_end1  = _win[scan + best_len - 1];
      scan_end   = _win[scan + best_len];
    }
  } while ((cur_match = prev[cur_match & wmask]) > limit && --chain_length !== 0);

  if (best_len <= s.lookahead) {
    return best_len;
  }
  return s.lookahead;
};


/* ===========================================================================
 * Fill the window when the lookahead becomes insufficient.
 * Updates strstart and lookahead.
 *
 * IN assertion: lookahead < MIN_LOOKAHEAD
 * OUT assertions: strstart <= window_size-MIN_LOOKAHEAD
 *    At least one byte has been read, or avail_in == 0; reads are
 *    performed for at least two bytes (required for the zip translate_eol
 *    option -- not supported here).
 */
const fill_window = (s) => {

  const _w_size = s.w_size;
  let n, more, str;

  //Assert(s->lookahead < MIN_LOOKAHEAD, "already enough lookahead");

  do {
    more = s.window_size - s.lookahead - s.strstart;

    // JS ints have 32 bit, block below not needed
    /* Deal with !@#$% 64K limit: */
    //if (sizeof(int) <= 2) {
    //    if (more == 0 && s->strstart == 0 && s->lookahead == 0) {
    //        more = wsize;
    //
    //  } else if (more == (unsigned)(-1)) {
    //        /* Very unlikely, but possible on 16 bit machine if
    //         * strstart == 0 && lookahead == 1 (input done a byte at time)
    //         */
    //        more--;
    //    }
    //}


    /* If the window is almost full and there is insufficient lookahead,
     * move the upper half to the lower one to make room in the upper half.
     */
    if (s.strstart >= _w_size + (_w_size - MIN_LOOKAHEAD)) {

      s.window.set(s.window.subarray(_w_size, _w_size + _w_size - more), 0);
      s.match_start -= _w_size;
      s.strstart -= _w_size;
      /* we now have strstart >= MAX_DIST */
      s.block_start -= _w_size;
      if (s.insert > s.strstart) {
        s.insert = s.strstart;
      }
      slide_hash(s);
      more += _w_size;
    }
    if (s.strm.avail_in === 0) {
      break;
    }

    /* If there was no sliding:
     *    strstart <= WSIZE+MAX_DIST-1 && lookahead <= MIN_LOOKAHEAD - 1 &&
     *    more == window_size - lookahead - strstart
     * => more >= window_size - (MIN_LOOKAHEAD-1 + WSIZE + MAX_DIST-1)
     * => more >= window_size - 2*WSIZE + 2
     * In the BIG_MEM or MMAP case (not yet supported),
     *   window_size == input_size + MIN_LOOKAHEAD  &&
     *   strstart + s->lookahead <= input_size => more >= MIN_LOOKAHEAD.
     * Otherwise, window_size == 2*WSIZE so more >= 2.
     * If there was sliding, more >= WSIZE. So in all cases, more >= 2.
     */
    //Assert(more >= 2, "more < 2");
    n = read_buf(s.strm, s.window, s.strstart + s.lookahead, more);
    s.lookahead += n;

    /* Initialize the hash value now that we have some input: */
    if (!s.legacy_hash) {
      /* The 4-byte hash reads one extra byte, so it needs one more available. */
      if (s.lookahead + s.insert > MIN_MATCH) {
        str = s.strstart - s.insert;
        while (s.insert) {
          INSERT_STRING(s, str);
          str++;
          s.insert--;
          if (s.lookahead + s.insert <= MIN_MATCH) {
            break;
          }
        }
      }
    } else if (s.lookahead + s.insert >= MIN_MATCH) {
      str = s.strstart - s.insert;
      s.ins_h = s.window[str];

      /* UPDATE_HASH(s, s->ins_h, s->window[str + 1]); */
      s.ins_h = HASH(s, s.ins_h, s.window[str + 1]);
//#if MIN_MATCH != 3
//        Call update_hash() MIN_MATCH-3 more times
//#endif
      while (s.insert) {
        INSERT_STRING(s, str);
        str++;
        s.insert--;
        if (s.lookahead + s.insert < MIN_MATCH) {
          break;
        }
      }
    }
    /* If the whole input has less than MIN_MATCH bytes, ins_h is garbage,
     * but this is not important since only literal bytes will be emitted.
     */

  } while (s.lookahead < MIN_LOOKAHEAD && s.strm.avail_in !== 0);

  /* If the WIN_INIT bytes after the end of the current data have never been
   * written, then zero those bytes in order to avoid memory check reports of
   * the use of uninitialized (or uninitialised as Julian writes) bytes by
   * the longest match routines.  Update the high water mark for the next
   * time through here.  WIN_INIT is set to MAX_MATCH since the longest match
   * routines allow scanning to strstart + MAX_MATCH, ignoring lookahead.
   */
//  if (s.high_water < s.window_size) {
//    const curr = s.strstart + s.lookahead;
//    let init = 0;
//
//    if (s.high_water < curr) {
//      /* Previous high water mark below current data -- zero WIN_INIT
//       * bytes or up to end of window, whichever is less.
//       */
//      init = s.window_size - curr;
//      if (init > WIN_INIT)
//        init = WIN_INIT;
//      zmemzero(s->window + curr, (unsigned)init);
//      s->high_water = curr + init;
//    }
//    else if (s->high_water < (ulg)curr + WIN_INIT) {
//      /* High water mark at or above current data, but below current data
//       * plus WIN_INIT -- zero out to current data plus WIN_INIT, or up
//       * to end of window, whichever is less.
//       */
//      init = (ulg)curr + WIN_INIT - s->high_water;
//      if (init > s->window_size - s->high_water)
//        init = s->window_size - s->high_water;
//      zmemzero(s->window + s->high_water, (unsigned)init);
//      s->high_water += init;
//    }
//  }
//
//  Assert((ulg)s->strstart <= s->window_size - MIN_LOOKAHEAD,
//    "not enough room for search");
};

/* ===========================================================================
 * Copy without compression as much as possible from the input stream, return
 * the current block state.
 *
 * In case deflateParams() is used to later switch to a non-zero compression
 * level, s->matches (otherwise unused when storing) keeps track of the number
 * of hash table slides to perform. If s->matches is 1, then one hash table
 * slide will be done when switching. If s->matches is 2, the maximum value
 * allowed here, then the hash table will be cleared, since two or more slides
 * is the same as a clear.
 *
 * deflate_stored() is written to minimize the number of times an input byte is
 * copied. It is most efficient with large input and output buffers, which
 * maximizes the opportunites to have a single copy from next_in to next_out.
 */
const deflate_stored = (s, flush) => {

  /* Smallest worthy block size when not flushing or finishing. By default
   * this is 32K. This can be as small as 507 bytes for memLevel == 1. For
   * large input and output buffers, the stored block size will be larger.
   */
  let min_block = s.pending_buf_size - 5 > s.w_size ? s.w_size : s.pending_buf_size - 5;

  /* Copy as many min_block or larger stored blocks directly to next_out as
   * possible. If flushing, copy the remaining available input to next_out as
   * stored blocks, if there is enough space.
   */
  let len, left, have, last = 0;
  let used = s.strm.avail_in;
  do {
    /* Set len to the maximum size block that we can copy directly with the
     * available input data and output space. Set left to how much of that
     * would be copied from what's left in the window.
     */
    len = 65535/* MAX_STORED */;     /* maximum deflate stored block length */
    have = (s.bi_valid + 42) >> 3;     /* number of header bytes */
    if (s.strm.avail_out < have) {         /* need room for header */
      break;
    }
      /* maximum stored block length that will fit in avail_out: */
    have = s.strm.avail_out - have;
    left = s.strstart - s.block_start;  /* bytes left in window */
    if (len > left + s.strm.avail_in) {
      len = left + s.strm.avail_in;   /* limit len to the input */
    }
    if (len > have) {
      len = have;             /* limit len to the output */
    }

    /* If the stored block would be less than min_block in length, or if
     * unable to copy all of the available input when flushing, then try
     * copying to the window and the pending buffer instead. Also don't
     * write an empty block when flushing -- deflate() does that.
     */
    if (len < min_block && ((len === 0 && flush !== Z_FINISH$3) ||
                        flush === Z_NO_FLUSH$2 ||
                        len !== left + s.strm.avail_in)) {
      break;
    }

    /* Make a dummy stored block in pending to get the header bytes,
     * including any pending bits. This also updates the debugging counts.
     */
    last = flush === Z_FINISH$3 && len === left + s.strm.avail_in ? 1 : 0;
    _tr_stored_block(s, 0, 0, last);

    /* Replace the lengths in the dummy stored block with len. */
    s.pending_buf[s.pending - 4] = len;
    s.pending_buf[s.pending - 3] = len >> 8;
    s.pending_buf[s.pending - 2] = ~len;
    s.pending_buf[s.pending - 1] = ~len >> 8;

    /* Write the stored block header bytes. */
    flush_pending(s.strm);

//#ifdef ZLIB_DEBUG
//    /* Update debugging counts for the data about to be copied. */
//    s->compressed_len += len << 3;
//    s->bits_sent += len << 3;
//#endif

    /* Copy uncompressed bytes from the window to next_out. */
    if (left) {
      if (left > len) {
        left = len;
      }
      //zmemcpy(s->strm->next_out, s->window + s->block_start, left);
      s.strm.output.set(s.window.subarray(s.block_start, s.block_start + left), s.strm.next_out);
      s.strm.next_out += left;
      s.strm.avail_out -= left;
      s.strm.total_out += left;
      s.block_start += left;
      len -= left;
    }

    /* Copy uncompressed bytes directly from next_in to next_out, updating
     * the check value.
     */
    if (len) {
      read_buf(s.strm, s.strm.output, s.strm.next_out, len);
      s.strm.next_out += len;
      s.strm.avail_out -= len;
      s.strm.total_out += len;
    }
  } while (last === 0);

  /* Update the sliding window with the last s->w_size bytes of the copied
   * data, or append all of the copied data to the existing window if less
   * than s->w_size bytes were copied. Also update the number of bytes to
   * insert in the hash tables, in the event that deflateParams() switches to
   * a non-zero compression level.
   */
  used -= s.strm.avail_in;    /* number of input bytes directly copied */
  if (used) {
    /* If any input was used, then no unused input remains in the window,
     * therefore s->block_start == s->strstart.
     */
    if (used >= s.w_size) {  /* supplant the previous history */
      s.matches = 2;     /* clear hash */
      //zmemcpy(s->window, s->strm->next_in - s->w_size, s->w_size);
      s.window.set(s.strm.input.subarray(s.strm.next_in - s.w_size, s.strm.next_in), 0);
      s.strstart = s.w_size;
      s.insert = s.strstart;
    }
    else {
      if (s.window_size - s.strstart <= used) {
        /* Slide the window down. */
        s.strstart -= s.w_size;
        //zmemcpy(s->window, s->window + s->w_size, s->strstart);
        s.window.set(s.window.subarray(s.w_size, s.w_size + s.strstart), 0);
        if (s.matches < 2) {
          s.matches++;   /* add a pending slide_hash() */
        }
        if (s.insert > s.strstart) {
          s.insert = s.strstart;
        }
      }
      //zmemcpy(s->window + s->strstart, s->strm->next_in - used, used);
      s.window.set(s.strm.input.subarray(s.strm.next_in - used, s.strm.next_in), s.strstart);
      s.strstart += used;
      s.insert += used > s.w_size - s.insert ? s.w_size - s.insert : used;
    }
    s.block_start = s.strstart;
  }
  if (s.high_water < s.strstart) {
    s.high_water = s.strstart;
  }

  /* If the last block was written to next_out, then done. */
  if (last) {
    return BS_FINISH_DONE;
  }

  /* If flushing and all input has been consumed, then done. */
  if (flush !== Z_NO_FLUSH$2 && flush !== Z_FINISH$3 &&
    s.strm.avail_in === 0 && s.strstart === s.block_start) {
    return BS_BLOCK_DONE;
  }

  /* Fill the window with any remaining input. */
  have = s.window_size - s.strstart;
  if (s.strm.avail_in > have && s.block_start >= s.w_size) {
    /* Slide the window down. */
    s.block_start -= s.w_size;
    s.strstart -= s.w_size;
    //zmemcpy(s->window, s->window + s->w_size, s->strstart);
    s.window.set(s.window.subarray(s.w_size, s.w_size + s.strstart), 0);
    if (s.matches < 2) {
      s.matches++;       /* add a pending slide_hash() */
    }
    have += s.w_size;      /* more space now */
    if (s.insert > s.strstart) {
      s.insert = s.strstart;
    }
  }
  if (have > s.strm.avail_in) {
    have = s.strm.avail_in;
  }
  if (have) {
    read_buf(s.strm, s.window, s.strstart, have);
    s.strstart += have;
    s.insert += have > s.w_size - s.insert ? s.w_size - s.insert : have;
  }
  if (s.high_water < s.strstart) {
    s.high_water = s.strstart;
  }

  /* There was not enough avail_out to write a complete worthy or flushed
   * stored block to next_out. Write a stored block to pending instead, if we
   * have enough input for a worthy block, or if flushing and there is enough
   * room for the remaining input as a stored block in the pending buffer.
   */
  have = (s.bi_valid + 42) >> 3;     /* number of header bytes */
    /* maximum stored block length that will fit in pending: */
  have = s.pending_buf_size - have > 65535/* MAX_STORED */ ? 65535/* MAX_STORED */ : s.pending_buf_size - have;
  min_block = have > s.w_size ? s.w_size : have;
  left = s.strstart - s.block_start;
  if (left >= min_block ||
     ((left || flush === Z_FINISH$3) && flush !== Z_NO_FLUSH$2 &&
     s.strm.avail_in === 0 && left <= have)) {
    len = left > have ? have : left;
    last = flush === Z_FINISH$3 && s.strm.avail_in === 0 &&
         len === left ? 1 : 0;
    _tr_stored_block(s, s.block_start, len, last);
    s.block_start += len;
    flush_pending(s.strm);
  }

  /* We've done all we can with the available input and output. */
  return last ? BS_FINISH_STARTED : BS_NEED_MORE;
};


/* ===========================================================================
 * Compress as much as possible from the input stream, return the current
 * block state.
 * This function does not perform lazy evaluation of matches and inserts
 * new strings in the dictionary only for unmatched strings or for short
 * matches. It is used only for the fast compression options.
 */
const deflate_fast = (s, flush) => {

  let hash_head;        /* head of the hash chain */
  let bflush;           /* set if current block must be flushed */

  for (;;) {
    /* Make sure that we always have enough lookahead, except
     * at the end of the input file. We need MAX_MATCH bytes
     * for the next match, plus MIN_MATCH bytes to insert the
     * string following the next match.
     */
    if (s.lookahead < MIN_LOOKAHEAD) {
      fill_window(s);
      if (s.lookahead < MIN_LOOKAHEAD && flush === Z_NO_FLUSH$2) {
        return BS_NEED_MORE;
      }
      if (s.lookahead === 0) {
        break; /* flush the current block */
      }
    }

    /* Insert the string window[strstart .. strstart+2] in the
     * dictionary, and set hash_head to the head of the hash chain:
     */
    hash_head = 0/*NIL*/;
    if (s.lookahead >= MIN_MATCH) {
      hash_head = INSERT_STRING(s, s.strstart);
    }

    /* Find the longest match, discarding those <= prev_length.
     * At this point we have always match_length < MIN_MATCH
     */
    if (hash_head !== 0/*NIL*/ && ((s.strstart - hash_head) <= (s.w_size - MIN_LOOKAHEAD))) {
      /* To simplify the code, we prevent matches with the string
       * of window index 0 (in particular we have to avoid a match
       * of the string with itself at the start of the input file).
       */
      s.match_length = longest_match(s, hash_head);
      /* longest_match() sets match_start */
    }
    if (s.match_length >= MIN_MATCH) {
      // check_match(s, s.strstart, s.match_start, s.match_length); // for debug only

      /*** _tr_tally_dist(s, s.strstart - s.match_start,
                     s.match_length - MIN_MATCH, bflush); ***/
      bflush = _tr_tally(s, s.strstart - s.match_start, s.match_length - MIN_MATCH);

      s.lookahead -= s.match_length;

      /* Insert new strings in the hash table only if the match length
       * is not too large. This saves time but degrades compression.
       */
      if (s.match_length <= s.max_lazy_match/*max_insert_length*/ && s.lookahead >= MIN_MATCH) {
        s.match_length--; /* string at strstart already in table */
        do {
          s.strstart++;
          hash_head = INSERT_STRING(s, s.strstart);
          /* strstart never exceeds WSIZE-MAX_MATCH, so there are
           * always MIN_MATCH bytes ahead.
           */
        } while (--s.match_length !== 0);
        s.strstart++;
      } else
      {
        s.strstart += s.match_length;
        s.match_length = 0;
        if (s.legacy_hash) {
          s.ins_h = s.window[s.strstart];
          /* UPDATE_HASH(s, s.ins_h, s.window[s.strstart+1]); */
          s.ins_h = HASH(s, s.ins_h, s.window[s.strstart + 1]);

//#if MIN_MATCH != 3
//                Call UPDATE_HASH() MIN_MATCH-3 more times
//#endif
          /* If lookahead < MIN_MATCH, ins_h is garbage, but it does not
           * matter since it will be recomputed at next deflate call.
           */
        }
      }
    } else {
      /* No match, output a literal byte */
      //Tracevv((stderr,"%c", s.window[s.strstart]));
      /*** _tr_tally_lit(s, s.window[s.strstart], bflush); ***/
      bflush = _tr_tally(s, 0, s.window[s.strstart]);

      s.lookahead--;
      s.strstart++;
    }
    if (bflush) {
      /*** FLUSH_BLOCK(s, 0); ***/
      flush_block_only(s, false);
      if (s.strm.avail_out === 0) {
        return BS_NEED_MORE;
      }
      /***/
    }
  }
  s.insert = ((s.strstart < (MIN_MATCH - 1)) ? s.strstart : MIN_MATCH - 1);
  if (flush === Z_FINISH$3) {
    /*** FLUSH_BLOCK(s, 1); ***/
    flush_block_only(s, true);
    if (s.strm.avail_out === 0) {
      return BS_FINISH_STARTED;
    }
    /***/
    return BS_FINISH_DONE;
  }
  if (s.sym_next) {
    /*** FLUSH_BLOCK(s, 0); ***/
    flush_block_only(s, false);
    if (s.strm.avail_out === 0) {
      return BS_NEED_MORE;
    }
    /***/
  }
  return BS_BLOCK_DONE;
};

/* ===========================================================================
 * Same as above, but achieves better compression. We use a lazy
 * evaluation for matches: a match is finally adopted only if there is
 * no better match at the next window position.
 */
const deflate_slow = (s, flush) => {

  let hash_head;          /* head of hash chain */
  let bflush;              /* set if current block must be flushed */

  let max_insert;

  /* Process the input block. */
  for (;;) {
    /* Make sure that we always have enough lookahead, except
     * at the end of the input file. We need MAX_MATCH bytes
     * for the next match, plus MIN_MATCH bytes to insert the
     * string following the next match.
     */
    if (s.lookahead < MIN_LOOKAHEAD) {
      fill_window(s);
      if (s.lookahead < MIN_LOOKAHEAD && flush === Z_NO_FLUSH$2) {
        return BS_NEED_MORE;
      }
      if (s.lookahead === 0) { break; } /* flush the current block */
    }

    /* Insert the string window[strstart .. strstart+2] in the
     * dictionary, and set hash_head to the head of the hash chain:
     */
    hash_head = 0/*NIL*/;
    if (s.lookahead >= MIN_MATCH) {
      hash_head = INSERT_STRING(s, s.strstart);
    }

    /* Find the longest match, discarding those <= prev_length.
     */
    s.prev_length = s.match_length;
    s.prev_match = s.match_start;
    s.match_length = MIN_MATCH - 1;

    if (hash_head !== 0/*NIL*/ && s.prev_length < s.max_lazy_match &&
        s.strstart - hash_head <= (s.w_size - MIN_LOOKAHEAD)/*MAX_DIST(s)*/) {
      /* To simplify the code, we prevent matches with the string
       * of window index 0 (in particular we have to avoid a match
       * of the string with itself at the start of the input file).
       */
      s.match_length = longest_match(s, hash_head);
      /* longest_match() sets match_start */

      if (s.match_length <= 5 &&
         (s.strategy === Z_FILTERED || (s.match_length === MIN_MATCH && s.strstart - s.match_start > 4096/*TOO_FAR*/))) {

        /* If prev_match is also MIN_MATCH, match_start is garbage
         * but we will ignore the current match anyway.
         */
        s.match_length = MIN_MATCH - 1;
      }
    }
    /* If there was a match at the previous step and the current
     * match is not better, output the previous match:
     */
    if (s.prev_length >= MIN_MATCH && s.match_length <= s.prev_length) {
      max_insert = s.strstart + s.lookahead - MIN_MATCH;
      /* Do not insert strings in hash table beyond this. */

      //check_match(s, s.strstart-1, s.prev_match, s.prev_length);

      /***_tr_tally_dist(s, s.strstart - 1 - s.prev_match,
                     s.prev_length - MIN_MATCH, bflush);***/
      bflush = _tr_tally(s, s.strstart - 1 - s.prev_match, s.prev_length - MIN_MATCH);
      /* Insert in hash table all strings up to the end of the match.
       * strstart-1 and strstart are already inserted. If there is not
       * enough lookahead, the last two strings are not inserted in
       * the hash table.
       */
      s.lookahead -= s.prev_length - 1;
      s.prev_length -= 2;
      do {
        if (++s.strstart <= max_insert) {
          hash_head = INSERT_STRING(s, s.strstart);
        }
      } while (--s.prev_length !== 0);
      s.match_available = 0;
      s.match_length = MIN_MATCH - 1;
      s.strstart++;

      if (bflush) {
        /*** FLUSH_BLOCK(s, 0); ***/
        flush_block_only(s, false);
        if (s.strm.avail_out === 0) {
          return BS_NEED_MORE;
        }
        /***/
      }

    } else if (s.match_available) {
      /* If there was no match at the previous position, output a
       * single literal. If there was a match but the current match
       * is longer, truncate the previous match to a single literal.
       */
      //Tracevv((stderr,"%c", s->window[s->strstart-1]));
      /*** _tr_tally_lit(s, s.window[s.strstart-1], bflush); ***/
      bflush = _tr_tally(s, 0, s.window[s.strstart - 1]);

      if (bflush) {
        /*** FLUSH_BLOCK_ONLY(s, 0) ***/
        flush_block_only(s, false);
        /***/
      }
      s.strstart++;
      s.lookahead--;
      if (s.strm.avail_out === 0) {
        return BS_NEED_MORE;
      }
    } else {
      /* There is no previous match to compare with, wait for
       * the next step to decide.
       */
      s.match_available = 1;
      s.strstart++;
      s.lookahead--;
    }
  }
  //Assert (flush != Z_NO_FLUSH, "no flush?");
  if (s.match_available) {
    //Tracevv((stderr,"%c", s->window[s->strstart-1]));
    /*** _tr_tally_lit(s, s.window[s.strstart-1], bflush); ***/
    bflush = _tr_tally(s, 0, s.window[s.strstart - 1]);

    s.match_available = 0;
  }
  s.insert = s.strstart < MIN_MATCH - 1 ? s.strstart : MIN_MATCH - 1;
  if (flush === Z_FINISH$3) {
    /*** FLUSH_BLOCK(s, 1); ***/
    flush_block_only(s, true);
    if (s.strm.avail_out === 0) {
      return BS_FINISH_STARTED;
    }
    /***/
    return BS_FINISH_DONE;
  }
  if (s.sym_next) {
    /*** FLUSH_BLOCK(s, 0); ***/
    flush_block_only(s, false);
    if (s.strm.avail_out === 0) {
      return BS_NEED_MORE;
    }
    /***/
  }

  return BS_BLOCK_DONE;
};


/* ===========================================================================
 * For Z_RLE, simply look for runs of bytes, generate matches only of distance
 * one.  Do not maintain a hash table.  (It will be regenerated if this run of
 * deflate switches away from Z_RLE.)
 */
const deflate_rle = (s, flush) => {

  let bflush;            /* set if current block must be flushed */
  let prev;              /* byte at distance one to match */
  let scan, strend;      /* scan goes up to strend for length of run */

  const _win = s.window;

  for (;;) {
    /* Make sure that we always have enough lookahead, except
     * at the end of the input file. We need MAX_MATCH bytes
     * for the longest run, plus one for the unrolled loop.
     */
    if (s.lookahead <= MAX_MATCH) {
      fill_window(s);
      if (s.lookahead <= MAX_MATCH && flush === Z_NO_FLUSH$2) {
        return BS_NEED_MORE;
      }
      if (s.lookahead === 0) { break; } /* flush the current block */
    }

    /* See how many times the previous byte repeats */
    s.match_length = 0;
    if (s.lookahead >= MIN_MATCH && s.strstart > 0) {
      scan = s.strstart - 1;
      prev = _win[scan];
      if (prev === _win[++scan] && prev === _win[++scan] && prev === _win[++scan]) {
        strend = s.strstart + MAX_MATCH;
        do {
          /*jshint noempty:false*/
        } while (prev === _win[++scan] && prev === _win[++scan] &&
                 prev === _win[++scan] && prev === _win[++scan] &&
                 prev === _win[++scan] && prev === _win[++scan] &&
                 prev === _win[++scan] && prev === _win[++scan] &&
                 scan < strend);
        s.match_length = MAX_MATCH - (strend - scan);
        if (s.match_length > s.lookahead) {
          s.match_length = s.lookahead;
        }
      }
      //Assert(scan <= s->window+(uInt)(s->window_size-1), "wild scan");
    }

    /* Emit match if have run of MIN_MATCH or longer, else emit literal */
    if (s.match_length >= MIN_MATCH) {
      //check_match(s, s.strstart, s.strstart - 1, s.match_length);

      /*** _tr_tally_dist(s, 1, s.match_length - MIN_MATCH, bflush); ***/
      bflush = _tr_tally(s, 1, s.match_length - MIN_MATCH);

      s.lookahead -= s.match_length;
      s.strstart += s.match_length;
      s.match_length = 0;
    } else {
      /* No match, output a literal byte */
      //Tracevv((stderr,"%c", s->window[s->strstart]));
      /*** _tr_tally_lit(s, s.window[s.strstart], bflush); ***/
      bflush = _tr_tally(s, 0, s.window[s.strstart]);

      s.lookahead--;
      s.strstart++;
    }
    if (bflush) {
      /*** FLUSH_BLOCK(s, 0); ***/
      flush_block_only(s, false);
      if (s.strm.avail_out === 0) {
        return BS_NEED_MORE;
      }
      /***/
    }
  }
  s.insert = 0;
  if (flush === Z_FINISH$3) {
    /*** FLUSH_BLOCK(s, 1); ***/
    flush_block_only(s, true);
    if (s.strm.avail_out === 0) {
      return BS_FINISH_STARTED;
    }
    /***/
    return BS_FINISH_DONE;
  }
  if (s.sym_next) {
    /*** FLUSH_BLOCK(s, 0); ***/
    flush_block_only(s, false);
    if (s.strm.avail_out === 0) {
      return BS_NEED_MORE;
    }
    /***/
  }
  return BS_BLOCK_DONE;
};

/* ===========================================================================
 * For Z_HUFFMAN_ONLY, do not look for matches.  Do not maintain a hash table.
 * (It will be regenerated if this run of deflate switches away from Huffman.)
 */
const deflate_huff = (s, flush) => {

  let bflush;             /* set if current block must be flushed */

  for (;;) {
    /* Make sure that we have a literal to write. */
    if (s.lookahead === 0) {
      fill_window(s);
      if (s.lookahead === 0) {
        if (flush === Z_NO_FLUSH$2) {
          return BS_NEED_MORE;
        }
        break;      /* flush the current block */
      }
    }

    /* Output a literal byte */
    s.match_length = 0;
    //Tracevv((stderr,"%c", s->window[s->strstart]));
    /*** _tr_tally_lit(s, s.window[s.strstart], bflush); ***/
    bflush = _tr_tally(s, 0, s.window[s.strstart]);
    s.lookahead--;
    s.strstart++;
    if (bflush) {
      /*** FLUSH_BLOCK(s, 0); ***/
      flush_block_only(s, false);
      if (s.strm.avail_out === 0) {
        return BS_NEED_MORE;
      }
      /***/
    }
  }
  s.insert = 0;
  if (flush === Z_FINISH$3) {
    /*** FLUSH_BLOCK(s, 1); ***/
    flush_block_only(s, true);
    if (s.strm.avail_out === 0) {
      return BS_FINISH_STARTED;
    }
    /***/
    return BS_FINISH_DONE;
  }
  if (s.sym_next) {
    /*** FLUSH_BLOCK(s, 0); ***/
    flush_block_only(s, false);
    if (s.strm.avail_out === 0) {
      return BS_NEED_MORE;
    }
    /***/
  }
  return BS_BLOCK_DONE;
};

/* Values for max_lazy_match, good_match and max_chain_length, depending on
 * the desired pack level (0..9). The values given below have been tuned to
 * exclude worst case performance for pathological files. Better values may be
 * found for specific files.
 */
function Config(good_length, max_lazy, nice_length, max_chain, func) {

  this.good_length = good_length;
  this.max_lazy = max_lazy;
  this.nice_length = nice_length;
  this.max_chain = max_chain;
  this.func = func;
}

const configuration_table = [
  /*      good lazy nice chain */
  new Config(0, 0, 0, 0, deflate_stored),          /* 0 store only */
  new Config(4, 4, 8, 4, deflate_fast),            /* 1 max speed, no lazy matches */
  new Config(4, 5, 16, 8, deflate_fast),           /* 2 */
  new Config(4, 6, 32, 32, deflate_fast),          /* 3 */

  new Config(4, 4, 16, 16, deflate_slow),          /* 4 lazy matches */
  new Config(8, 16, 32, 32, deflate_slow),         /* 5 */
  new Config(8, 16, 128, 128, deflate_slow),       /* 6 */
  new Config(8, 32, 128, 256, deflate_slow),       /* 7 */
  new Config(32, 128, 258, 1024, deflate_slow),    /* 8 */
  new Config(32, 258, 258, 4096, deflate_slow)     /* 9 max compression */
];


/* ===========================================================================
 * Initialize the "longest match" routines for a new zlib stream
 */
const lm_init = (s) => {

  s.window_size = 2 * s.w_size;

  /*** CLEAR_HASH(s); ***/
  zero(s.head); // Fill with NIL (= 0);

  /* Set the default configuration parameters:
   */
  s.max_lazy_match = configuration_table[s.level].max_lazy;
  s.good_match = configuration_table[s.level].good_length;
  s.nice_match = configuration_table[s.level].nice_length;
  s.max_chain_length = configuration_table[s.level].max_chain;

  s.strstart = 0;
  s.block_start = 0;
  s.lookahead = 0;
  s.insert = 0;
  s.match_length = s.prev_length = MIN_MATCH - 1;
  s.match_available = 0;
  s.ins_h = 0;
};


function DeflateState() {
  this.strm = null;            /* pointer back to this zlib stream */
  this.status = 0;            /* as the name implies */
  this.pending_buf = null;      /* output still pending */
  this.pending_buf_size = 0;  /* size of pending_buf */
  this.pending_out = 0;       /* next pending byte to output to the stream */
  this.pending = 0;           /* nb of bytes in the pending buffer */
  this.wrap = 0;              /* bit 0 true for zlib, bit 1 true for gzip */
  this.gzhead = null;         /* gzip header information to write */
  this.gzindex = 0;           /* where in extra, name, or comment */
  this.method = Z_DEFLATED$2; /* can only be DEFLATED */
  this.last_flush = -1;   /* value of flush param for previous deflate call */

  this.w_size = 0;  /* LZ77 window size (32K by default) */
  this.w_bits = 0;  /* log2(w_size)  (8..16) */
  this.w_mask = 0;  /* w_size - 1 */

  this.window = null;
  /* Sliding window. Input bytes are read into the second half of the window,
   * and move to the first half later to keep a dictionary of at least wSize
   * bytes. With this organization, matches are limited to a distance of
   * wSize-MAX_MATCH bytes, but this ensures that IO is always
   * performed with a length multiple of the block size.
   */

  this.window_size = 0;
  /* Actual size of window: 2*wSize, except when the user input buffer
   * is directly used as sliding window.
   */

  this.prev = null;
  /* Link to older string with same hash index. To limit the size of this
   * array to 64K, this link is maintained only for the last 32K strings.
   * An index in this array is thus a window index modulo 32K.
   */

  this.head = null;   /* Heads of the hash chains or NIL. */

  this.ins_h = 0;       /* hash index of string to be inserted */
  this.legacy_hash = 0; /* use classic zlib hash instead of default ANZAC++ */
  this.hash_size = 0;   /* number of elements in hash table */
  this.hash_bits = 0;   /* log2(hash_size) */
  this.hash_mask = 0;   /* hash_size-1 */

  this.hash_shift = 0;
  /* Number of bits by which ins_h must be shifted at each input
   * step. It must be such that after MIN_MATCH steps, the oldest
   * byte no longer takes part in the hash key, that is:
   *   hash_shift * MIN_MATCH >= hash_bits
   */

  this.block_start = 0;
  /* Window position at the beginning of the current output block. Gets
   * negative when the window is moved backwards.
   */

  this.match_length = 0;      /* length of best match */
  this.prev_match = 0;        /* previous match */
  this.match_available = 0;   /* set if previous match exists */
  this.strstart = 0;          /* start of string to insert */
  this.match_start = 0;       /* start of matching string */
  this.lookahead = 0;         /* number of valid bytes ahead in window */

  this.prev_length = 0;
  /* Length of the best match at previous step. Matches not greater than this
   * are discarded. This is used in the lazy match evaluation.
   */

  this.max_chain_length = 0;
  /* To speed up deflation, hash chains are never searched beyond this
   * length.  A higher limit improves compression ratio but degrades the
   * speed.
   */

  this.max_lazy_match = 0;
  /* Attempt to find a better match only when the current match is strictly
   * smaller than this value. This mechanism is used only for compression
   * levels >= 4.
   */
  // That's alias to max_lazy_match, don't use directly
  //this.max_insert_length = 0;
  /* Insert new strings in the hash table only if the match length is not
   * greater than this length. This saves time but degrades compression.
   * max_insert_length is used only for compression levels <= 3.
   */

  this.level = 0;     /* compression level (1..9) */
  this.strategy = 0;  /* favor or force Huffman coding*/

  this.good_match = 0;
  /* Use a faster search when the previous match is longer than this */

  this.nice_match = 0; /* Stop searching when current match exceeds this */

              /* used by trees.c: */

  /* Didn't use ct_data typedef below to suppress compiler warning */

  // struct ct_data_s dyn_ltree[HEAP_SIZE];   /* literal and length tree */
  // struct ct_data_s dyn_dtree[2*D_CODES+1]; /* distance tree */
  // struct ct_data_s bl_tree[2*BL_CODES+1];  /* Huffman tree for bit lengths */

  // Use flat array of DOUBLE size, with interleaved fata,
  // because JS does not support effective
  this.dyn_ltree  = new Uint16Array(HEAP_SIZE * 2);
  this.dyn_dtree  = new Uint16Array((2 * D_CODES + 1) * 2);
  this.bl_tree    = new Uint16Array((2 * BL_CODES + 1) * 2);
  zero(this.dyn_ltree);
  zero(this.dyn_dtree);
  zero(this.bl_tree);

  this.l_desc   = null;         /* desc. for literal tree */
  this.d_desc   = null;         /* desc. for distance tree */
  this.bl_desc  = null;         /* desc. for bit length tree */

  //ush bl_count[MAX_BITS+1];
  this.bl_count = new Uint16Array(MAX_BITS + 1);
  /* number of codes at each bit length for an optimal tree */

  //int heap[2*L_CODES+1];      /* heap used to build the Huffman trees */
  this.heap = new Uint16Array(2 * L_CODES + 1);  /* heap used to build the Huffman trees */
  zero(this.heap);

  this.heap_len = 0;               /* number of elements in the heap */
  this.heap_max = 0;               /* element of largest frequency */
  /* The sons of heap[n] are heap[2*n] and heap[2*n+1]. heap[0] is not used.
   * The same heap array is used to build all trees.
   */

  this.depth = new Uint16Array(2 * L_CODES + 1); //uch depth[2*L_CODES+1];
  zero(this.depth);
  /* Depth of each subtree used as tie breaker for trees of equal frequency
   */

  this.sym_buf = 0;        /* buffer for distances and literals/lengths */

  this.lit_bufsize = 0;
  /* Size of match buffer for literals/lengths.  There are 4 reasons for
   * limiting lit_bufsize to 64K:
   *   - frequencies can be kept in 16 bit counters
   *   - if compression is not successful for the first block, all input
   *     data is still in the window so we can still emit a stored block even
   *     when input comes from standard input.  (This can also be done for
   *     all blocks if lit_bufsize is not greater than 32K.)
   *   - if compression is not successful for a file smaller than 64K, we can
   *     even emit a stored file instead of a stored block (saving 5 bytes).
   *     This is applicable only for zip (not gzip or zlib).
   *   - creating new Huffman trees less frequently may not provide fast
   *     adaptation to changes in the input data statistics. (Take for
   *     example a binary file with poorly compressible code followed by
   *     a highly compressible string table.) Smaller buffer sizes give
   *     fast adaptation but have of course the overhead of transmitting
   *     trees more frequently.
   *   - I can't count above 4
   */

  this.sym_next = 0;      /* running index in sym_buf */
  this.sym_end = 0;       /* symbol table full when sym_next reaches this */

  this.opt_len = 0;       /* bit length of current block with optimal trees */
  this.static_len = 0;    /* bit length of current block with static trees */
  this.matches = 0;       /* number of string matches in current block */
  this.insert = 0;        /* bytes at end of window left to insert */


  this.bi_buf = 0;
  /* Output buffer. bits are inserted starting at the bottom (least
   * significant bits).
   */
  this.bi_valid = 0;
  /* Number of valid bits in bi_buf.  All bits above the last valid bit
   * are always zero.
   */

  // Used for window memory init. We safely ignore it for JS. That makes
  // sense only for pointers and memory check tools.
  //this.high_water = 0;
  /* High water mark offset in window for initialized bytes -- bytes above
   * this are set to zero in order to avoid memory check warnings when
   * longest match routines access bytes past the input.  This is then
   * updated to the new high water mark.
   */
}


/* =========================================================================
 * Check for a valid deflate stream state. Return 0 if ok, 1 if not.
 */
const deflateStateCheck = (strm) => {

  if (!strm) {
    return 1;
  }
  const s = strm.state;
  if (!s || s.strm !== strm || (s.status !== INIT_STATE &&
//#ifdef GZIP
                                s.status !== GZIP_STATE &&
//#endif
                                s.status !== EXTRA_STATE &&
                                s.status !== NAME_STATE &&
                                s.status !== COMMENT_STATE &&
                                s.status !== HCRC_STATE &&
                                s.status !== BUSY_STATE &&
                                s.status !== FINISH_STATE)) {
    return 1;
  }
  return 0;
};


const deflateResetKeep = (strm) => {

  if (deflateStateCheck(strm)) {
    return err(strm, Z_STREAM_ERROR$2);
  }

  strm.total_in = strm.total_out = 0;
  strm.data_type = Z_UNKNOWN;

  const s = strm.state;
  s.pending = 0;
  s.pending_out = 0;

  if (s.wrap < 0) {
    s.wrap = -s.wrap;
    /* was made negative by deflate(..., Z_FINISH); */
  }
  s.status =
//#ifdef GZIP
    s.wrap === 2 ? GZIP_STATE :
//#endif
    s.wrap ? INIT_STATE : BUSY_STATE;
  strm.adler = (s.wrap === 2) ?
    0  // crc32(0, Z_NULL, 0)
  :
    1; // adler32(0, Z_NULL, 0)
  s.last_flush = -2;
  _tr_init(s);
  return Z_OK$3;
};


const deflateReset = (strm) => {

  const ret = deflateResetKeep(strm);
  if (ret === Z_OK$3) {
    lm_init(strm.state);
  }
  return ret;
};


const deflateSetHeader = (strm, head) => {

  if (deflateStateCheck(strm) || strm.state.wrap !== 2) {
    return Z_STREAM_ERROR$2;
  }
  strm.state.gzhead = head;
  return Z_OK$3;
};


const deflateInit2 = (strm, level, method, windowBits, memLevel, strategy, legacyHash) => {

  if (!strm) { // === Z_NULL
    return Z_STREAM_ERROR$2;
  }
  let wrap = 1;

  if (level === Z_DEFAULT_COMPRESSION$1) {
    level = 6;
  }

  if (windowBits < 0) { /* suppress zlib wrapper */
    wrap = 0;
    windowBits = -windowBits;
  }

  else if (windowBits > 15) {
    wrap = 2;           /* write gzip wrapper instead */
    windowBits -= 16;
  }


  if (memLevel < 1 || memLevel > MAX_MEM_LEVEL || method !== Z_DEFLATED$2 ||
    windowBits < 8 || windowBits > 15 || level < 0 || level > 9 ||
    strategy < 0 || strategy > Z_FIXED || (windowBits === 8 && wrap !== 1)) {
    return err(strm, Z_STREAM_ERROR$2);
  }


  if (windowBits === 8) {
    windowBits = 9;
  }
  /* until 256-byte window bug fixed */

  const s = new DeflateState();

  strm.state = s;
  s.strm = strm;
  s.status = INIT_STATE;     /* to pass state test in deflateReset() */

  s.wrap = wrap;
  s.gzhead = null;
  s.w_bits = windowBits;
  s.w_size = 1 << s.w_bits;
  s.w_mask = s.w_size - 1;

  s.legacy_hash = legacyHash ? 1 : 0;

  s.hash_bits = memLevel + 7;
  /* ANZAC++ hash needs >= 15 hash bits to span its 4 read bytes. */
  if (!s.legacy_hash && s.hash_bits < 15) {
    s.hash_bits = 15;
  }
  s.hash_size = 1 << s.hash_bits;
  s.hash_mask = s.hash_size - 1;
  s.hash_shift = ~~((s.hash_bits + MIN_MATCH - 1) / MIN_MATCH);

  s.window = new Uint8Array(s.w_size * 2);
  s.head = new Uint16Array(s.hash_size);
  s.prev = new Uint16Array(s.w_size);

  // Don't need mem init magic for JS.
  //s.high_water = 0;  /* nothing written to s->window yet */

  s.lit_bufsize = 1 << (memLevel + 6); /* 16K elements by default */

  /* We overlay pending_buf and sym_buf. This works since the average size
   * for length/distance pairs over any compressed block is assured to be 31
   * bits or less.
   *
   * Analysis: The longest fixed codes are a length code of 8 bits plus 5
   * extra bits, for lengths 131 to 257. The longest fixed distance codes are
   * 5 bits plus 13 extra bits, for distances 16385 to 32768. The longest
   * possible fixed-codes length/distance pair is then 31 bits total.
   *
   * sym_buf starts one-fourth of the way into pending_buf. So there are
   * three bytes in sym_buf for every four bytes in pending_buf. Each symbol
   * in sym_buf is three bytes -- two for the distance and one for the
   * literal/length. As each symbol is consumed, the pointer to the next
   * sym_buf value to read moves forward three bytes. From that symbol, up to
   * 31 bits are written to pending_buf. The closest the written pending_buf
   * bits gets to the next sym_buf symbol to read is just before the last
   * code is written. At that time, 31*(n-2) bits have been written, just
   * after 24*(n-2) bits have been consumed from sym_buf. sym_buf starts at
   * 8*n bits into pending_buf. (Note that the symbol buffer fills when n-1
   * symbols are written.) The closest the writing gets to what is unread is
   * then n+14 bits. Here n is lit_bufsize, which is 16384 by default, and
   * can range from 128 to 32768.
   *
   * Therefore, at a minimum, there are 142 bits of space between what is
   * written and what is read in the overlain buffers, so the symbols cannot
   * be overwritten by the compressed data. That space is actually 139 bits,
   * due to the three-bit fixed-code block header.
   *
   * That covers the case where either Z_FIXED is specified, forcing fixed
   * codes, or when the use of fixed codes is chosen, because that choice
   * results in a smaller compressed block than dynamic codes. That latter
   * condition then assures that the above analysis also covers all dynamic
   * blocks. A dynamic-code block will only be chosen to be emitted if it has
   * fewer bits than a fixed-code block would for the same set of symbols.
   * Therefore its average symbol length is assured to be less than 31. So
   * the compressed data for a dynamic block also cannot overwrite the
   * symbols from which it is being constructed.
   */

  s.pending_buf_size = s.lit_bufsize * 4;
  s.pending_buf = new Uint8Array(s.pending_buf_size);

  // It is offset from `s.pending_buf` (size is `s.lit_bufsize * 2`)
  //s->sym_buf = s->pending_buf + s->lit_bufsize;
  s.sym_buf = s.lit_bufsize;

  //s->sym_end = (s->lit_bufsize - 1) * 3;
  s.sym_end = (s.lit_bufsize - 1) * 3;
  /* We avoid equality with lit_bufsize*3 because of wraparound at 64K
   * on 16 bit machines and because stored blocks are restricted to
   * 64K-1 bytes.
   */

  s.level = level;
  s.strategy = strategy;
  s.method = method;

  return deflateReset(strm);
};

const deflateInit = (strm, level) => {

  return deflateInit2(strm, level, Z_DEFLATED$2, MAX_WBITS$1, DEF_MEM_LEVEL, Z_DEFAULT_STRATEGY$1);
};


/* ========================================================================= */
const deflate$2 = (strm, flush) => {

  if (deflateStateCheck(strm) || flush > Z_BLOCK$1 || flush < 0) {
    return strm ? err(strm, Z_STREAM_ERROR$2) : Z_STREAM_ERROR$2;
  }

  const s = strm.state;

  if (!strm.output ||
      (strm.avail_in !== 0 && !strm.input) ||
      (s.status === FINISH_STATE && flush !== Z_FINISH$3)) {
    return err(strm, (strm.avail_out === 0) ? Z_BUF_ERROR$2 : Z_STREAM_ERROR$2);
  }

  const old_flush = s.last_flush;
  s.last_flush = flush;

  /* Flush as much pending output as possible */
  if (s.pending !== 0) {
    flush_pending(strm);
    if (strm.avail_out === 0) {
      /* Since avail_out is 0, deflate will be called again with
       * more output space, but possibly with both pending and
       * avail_in equal to zero. There won't be anything to do,
       * but this is not an error situation so make sure we
       * return OK instead of BUF_ERROR at next call of deflate:
       */
      s.last_flush = -1;
      return Z_OK$3;
    }

    /* Make sure there is something to do and avoid duplicate consecutive
     * flushes. For repeated and useless calls with Z_FINISH, we keep
     * returning Z_STREAM_END instead of Z_BUF_ERROR.
     */
  } else if (strm.avail_in === 0 && rank(flush) <= rank(old_flush) &&
    flush !== Z_FINISH$3) {
    return err(strm, Z_BUF_ERROR$2);
  }

  /* User must not provide more input after the first FINISH: */
  if (s.status === FINISH_STATE && strm.avail_in !== 0) {
    return err(strm, Z_BUF_ERROR$2);
  }

  /* Write the header */
  if (s.status === INIT_STATE && s.wrap === 0) {
    s.status = BUSY_STATE;
  }
  if (s.status === INIT_STATE) {
    /* zlib header */
    let header = (Z_DEFLATED$2 + ((s.w_bits - 8) << 4)) << 8;
    let level_flags = -1;

    if (s.strategy >= Z_HUFFMAN_ONLY || s.level < 2) {
      level_flags = 0;
    } else if (s.level < 6) {
      level_flags = 1;
    } else if (s.level === 6) {
      level_flags = 2;
    } else {
      level_flags = 3;
    }
    header |= (level_flags << 6);
    if (s.strstart !== 0) { header |= PRESET_DICT; }
    header += 31 - (header % 31);

    putShortMSB(s, header);

    /* Save the adler32 of the preset dictionary: */
    if (s.strstart !== 0) {
      putShortMSB(s, strm.adler >>> 16);
      putShortMSB(s, strm.adler & 0xffff);
    }
    strm.adler = 1; // adler32(0L, Z_NULL, 0);
    s.status = BUSY_STATE;

    /* Compression must start with an empty pending buffer */
    flush_pending(strm);
    if (s.pending !== 0) {
      s.last_flush = -1;
      return Z_OK$3;
    }
  }
//#ifdef GZIP
  if (s.status === GZIP_STATE) {
    /* gzip header */
    strm.adler = 0;  //crc32(0L, Z_NULL, 0);
    put_byte(s, 31);
    put_byte(s, 139);
    put_byte(s, 8);
    if (!s.gzhead) { // s->gzhead == Z_NULL
      put_byte(s, 0);
      put_byte(s, 0);
      put_byte(s, 0);
      put_byte(s, 0);
      put_byte(s, 0);
      put_byte(s, s.level === 9 ? 2 :
                  (s.strategy >= Z_HUFFMAN_ONLY || s.level < 2 ?
                   4 : 0));
      put_byte(s, OS_CODE);
      s.status = BUSY_STATE;

      /* Compression must start with an empty pending buffer */
      flush_pending(strm);
      if (s.pending !== 0) {
        s.last_flush = -1;
        return Z_OK$3;
      }
    }
    else {
      put_byte(s, (s.gzhead.text ? 1 : 0) +
                  (s.gzhead.hcrc ? 2 : 0) +
                  (!s.gzhead.extra ? 0 : 4) +
                  (!s.gzhead.name ? 0 : 8) +
                  (!s.gzhead.comment ? 0 : 16)
      );
      put_byte(s, s.gzhead.time & 0xff);
      put_byte(s, (s.gzhead.time >> 8) & 0xff);
      put_byte(s, (s.gzhead.time >> 16) & 0xff);
      put_byte(s, (s.gzhead.time >> 24) & 0xff);
      put_byte(s, s.level === 9 ? 2 :
                  (s.strategy >= Z_HUFFMAN_ONLY || s.level < 2 ?
                   4 : 0));
      put_byte(s, s.gzhead.os & 0xff);
      if (s.gzhead.extra && s.gzhead.extra.length) {
        put_byte(s, s.gzhead.extra.length & 0xff);
        put_byte(s, (s.gzhead.extra.length >> 8) & 0xff);
      }
      if (s.gzhead.hcrc) {
        strm.adler = crc32_1(strm.adler, s.pending_buf, s.pending, 0);
      }
      s.gzindex = 0;
      s.status = EXTRA_STATE;
    }
  }
  if (s.status === EXTRA_STATE) {
    if (s.gzhead.extra/* != Z_NULL*/) {
      let beg = s.pending;   /* start of bytes to update crc */
      let left = (s.gzhead.extra.length & 0xffff) - s.gzindex;
      while (s.pending + left > s.pending_buf_size) {
        let copy = s.pending_buf_size - s.pending;
        // zmemcpy(s.pending_buf + s.pending,
        //    s.gzhead.extra + s.gzindex, copy);
        s.pending_buf.set(s.gzhead.extra.subarray(s.gzindex, s.gzindex + copy), s.pending);
        s.pending = s.pending_buf_size;
        //--- HCRC_UPDATE(beg) ---//
        if (s.gzhead.hcrc && s.pending > beg) {
          strm.adler = crc32_1(strm.adler, s.pending_buf, s.pending - beg, beg);
        }
        //---//
        s.gzindex += copy;
        flush_pending(strm);
        if (s.pending !== 0) {
          s.last_flush = -1;
          return Z_OK$3;
        }
        beg = 0;
        left -= copy;
      }
      // JS specific: s.gzhead.extra may be TypedArray or Array for backward compatibility
      //              TypedArray.slice and TypedArray.from don't exist in IE10-IE11
      let gzhead_extra = new Uint8Array(s.gzhead.extra);
      // zmemcpy(s->pending_buf + s->pending,
      //     s->gzhead->extra + s->gzindex, left);
      s.pending_buf.set(gzhead_extra.subarray(s.gzindex, s.gzindex + left), s.pending);
      s.pending += left;
      //--- HCRC_UPDATE(beg) ---//
      if (s.gzhead.hcrc && s.pending > beg) {
        strm.adler = crc32_1(strm.adler, s.pending_buf, s.pending - beg, beg);
      }
      //---//
      s.gzindex = 0;
    }
    s.status = NAME_STATE;
  }
  if (s.status === NAME_STATE) {
    if (s.gzhead.name/* != Z_NULL*/) {
      let beg = s.pending;   /* start of bytes to update crc */
      let val;
      do {
        if (s.pending === s.pending_buf_size) {
          //--- HCRC_UPDATE(beg) ---//
          if (s.gzhead.hcrc && s.pending > beg) {
            strm.adler = crc32_1(strm.adler, s.pending_buf, s.pending - beg, beg);
          }
          //---//
          flush_pending(strm);
          if (s.pending !== 0) {
            s.last_flush = -1;
            return Z_OK$3;
          }
          beg = 0;
        }
        // JS specific: little magic to add zero terminator to end of string
        if (s.gzindex < s.gzhead.name.length) {
          val = s.gzhead.name.charCodeAt(s.gzindex++) & 0xff;
        } else {
          val = 0;
        }
        put_byte(s, val);
      } while (val !== 0);
      //--- HCRC_UPDATE(beg) ---//
      if (s.gzhead.hcrc && s.pending > beg) {
        strm.adler = crc32_1(strm.adler, s.pending_buf, s.pending - beg, beg);
      }
      //---//
      s.gzindex = 0;
    }
    s.status = COMMENT_STATE;
  }
  if (s.status === COMMENT_STATE) {
    if (s.gzhead.comment/* != Z_NULL*/) {
      let beg = s.pending;   /* start of bytes to update crc */
      let val;
      do {
        if (s.pending === s.pending_buf_size) {
          //--- HCRC_UPDATE(beg) ---//
          if (s.gzhead.hcrc && s.pending > beg) {
            strm.adler = crc32_1(strm.adler, s.pending_buf, s.pending - beg, beg);
          }
          //---//
          flush_pending(strm);
          if (s.pending !== 0) {
            s.last_flush = -1;
            return Z_OK$3;
          }
          beg = 0;
        }
        // JS specific: little magic to add zero terminator to end of string
        if (s.gzindex < s.gzhead.comment.length) {
          val = s.gzhead.comment.charCodeAt(s.gzindex++) & 0xff;
        } else {
          val = 0;
        }
        put_byte(s, val);
      } while (val !== 0);
      //--- HCRC_UPDATE(beg) ---//
      if (s.gzhead.hcrc && s.pending > beg) {
        strm.adler = crc32_1(strm.adler, s.pending_buf, s.pending - beg, beg);
      }
      //---//
    }
    s.status = HCRC_STATE;
  }
  if (s.status === HCRC_STATE) {
    if (s.gzhead.hcrc) {
      if (s.pending + 2 > s.pending_buf_size) {
        flush_pending(strm);
        if (s.pending !== 0) {
          s.last_flush = -1;
          return Z_OK$3;
        }
      }
      put_byte(s, strm.adler & 0xff);
      put_byte(s, (strm.adler >> 8) & 0xff);
      strm.adler = 0; //crc32(0L, Z_NULL, 0);
    }
    s.status = BUSY_STATE;

    /* Compression must start with an empty pending buffer */
    flush_pending(strm);
    if (s.pending !== 0) {
      s.last_flush = -1;
      return Z_OK$3;
    }
  }
//#endif

  /* Start a new block or continue the current one.
   */
  if (strm.avail_in !== 0 || s.lookahead !== 0 ||
    (flush !== Z_NO_FLUSH$2 && s.status !== FINISH_STATE)) {
    let bstate = s.level === 0 ? deflate_stored(s, flush) :
                 s.strategy === Z_HUFFMAN_ONLY ? deflate_huff(s, flush) :
                 s.strategy === Z_RLE ? deflate_rle(s, flush) :
                 configuration_table[s.level].func(s, flush);

    if (bstate === BS_FINISH_STARTED || bstate === BS_FINISH_DONE) {
      s.status = FINISH_STATE;
    }
    if (bstate === BS_NEED_MORE || bstate === BS_FINISH_STARTED) {
      if (strm.avail_out === 0) {
        s.last_flush = -1;
        /* avoid BUF_ERROR next call, see above */
      }
      return Z_OK$3;
      /* If flush != Z_NO_FLUSH && avail_out == 0, the next call
       * of deflate should use the same flush parameter to make sure
       * that the flush is complete. So we don't have to output an
       * empty block here, this will be done at next call. This also
       * ensures that for a very small output buffer, we emit at most
       * one empty block.
       */
    }
    if (bstate === BS_BLOCK_DONE) {
      if (flush === Z_PARTIAL_FLUSH) {
        _tr_align(s);
      }
      else if (flush !== Z_BLOCK$1) { /* FULL_FLUSH or SYNC_FLUSH */

        _tr_stored_block(s, 0, 0, false);
        /* For a full flush, this empty block will be recognized
         * as a special marker by inflate_sync().
         */
        if (flush === Z_FULL_FLUSH$1) {
          /*** CLEAR_HASH(s); ***/             /* forget history */
          zero(s.head); // Fill with NIL (= 0);

          if (s.lookahead === 0) {
            s.strstart = 0;
            s.block_start = 0;
            s.insert = 0;
          }
        }
      }
      flush_pending(strm);
      if (strm.avail_out === 0) {
        s.last_flush = -1; /* avoid BUF_ERROR at next call, see above */
        return Z_OK$3;
      }
    }
  }

  if (flush !== Z_FINISH$3) { return Z_OK$3; }
  if (s.wrap <= 0) { return Z_STREAM_END$3; }

  /* Write the trailer */
  if (s.wrap === 2) {
    put_byte(s, strm.adler & 0xff);
    put_byte(s, (strm.adler >> 8) & 0xff);
    put_byte(s, (strm.adler >> 16) & 0xff);
    put_byte(s, (strm.adler >> 24) & 0xff);
    put_byte(s, strm.total_in & 0xff);
    put_byte(s, (strm.total_in >> 8) & 0xff);
    put_byte(s, (strm.total_in >> 16) & 0xff);
    put_byte(s, (strm.total_in >> 24) & 0xff);
  }
  else
  {
    putShortMSB(s, strm.adler >>> 16);
    putShortMSB(s, strm.adler & 0xffff);
  }

  flush_pending(strm);
  /* If avail_out is zero, the application will call deflate again
   * to flush the rest.
   */
  if (s.wrap > 0) { s.wrap = -s.wrap; }
  /* write the trailer only once! */
  return s.pending !== 0 ? Z_OK$3 : Z_STREAM_END$3;
};


const deflateEnd = (strm) => {

  if (deflateStateCheck(strm)) {
    return Z_STREAM_ERROR$2;
  }

  const status = strm.state.status;

  strm.state = null;

  return status === BUSY_STATE ? err(strm, Z_DATA_ERROR$2) : Z_OK$3;
};


/* =========================================================================
 * Initializes the compression dictionary from the given byte
 * sequence without producing any compressed output.
 */
const deflateSetDictionary = (strm, dictionary) => {

  let dictLength = dictionary.length;

  if (deflateStateCheck(strm)) {
    return Z_STREAM_ERROR$2;
  }

  const s = strm.state;
  const wrap = s.wrap;

  if (wrap === 2 || (wrap === 1 && s.status !== INIT_STATE) || s.lookahead) {
    return Z_STREAM_ERROR$2;
  }

  /* when using zlib wrappers, compute Adler-32 for provided dictionary */
  if (wrap === 1) {
    /* adler32(strm->adler, dictionary, dictLength); */
    strm.adler = adler32_1(strm.adler, dictionary, dictLength, 0);
  }

  s.wrap = 0;   /* avoid computing Adler-32 in read_buf */

  /* if dictionary would fill window, just replace the history */
  if (dictLength >= s.w_size) {
    if (wrap === 0) {            /* already empty otherwise */
      /*** CLEAR_HASH(s); ***/
      zero(s.head); // Fill with NIL (= 0);
      s.strstart = 0;
      s.block_start = 0;
      s.insert = 0;
    }
    /* use the tail */
    // dictionary = dictionary.slice(dictLength - s.w_size);
    let tmpDict = new Uint8Array(s.w_size);
    tmpDict.set(dictionary.subarray(dictLength - s.w_size, dictLength), 0);
    dictionary = tmpDict;
    dictLength = s.w_size;
  }
  /* insert dictionary into window and hash */
  const avail = strm.avail_in;
  const next = strm.next_in;
  const input = strm.input;
  strm.avail_in = dictLength;
  strm.next_in = 0;
  strm.input = dictionary;
  fill_window(s);
  while (s.lookahead >= MIN_MATCH) {
    let str = s.strstart;
    let n = s.lookahead - (MIN_MATCH - 1);
    do {
      INSERT_STRING(s, str);
      str++;
    } while (--n);
    s.strstart = str;
    s.lookahead = MIN_MATCH - 1;
    fill_window(s);
  }
  s.strstart += s.lookahead;
  s.block_start = s.strstart;
  s.insert = s.lookahead;
  s.lookahead = 0;
  s.match_length = s.prev_length = MIN_MATCH - 1;
  s.match_available = 0;
  strm.next_in = next;
  strm.input = input;
  strm.avail_in = avail;
  s.wrap = wrap;
  return Z_OK$3;
};


var deflateInit_1 = deflateInit;
var deflateInit2_1 = deflateInit2;
var deflateReset_1 = deflateReset;
var deflateResetKeep_1 = deflateResetKeep;
var deflateSetHeader_1 = deflateSetHeader;
var deflate_2$1 = deflate$2;
var deflateEnd_1 = deflateEnd;
var deflateSetDictionary_1 = deflateSetDictionary;
var deflateInfo = 'pako deflate (from Nodeca project)';

/* Not implemented
module.exports.deflateBound = deflateBound;
module.exports.deflateCopy = deflateCopy;
module.exports.deflateGetDictionary = deflateGetDictionary;
module.exports.deflateParams = deflateParams;
module.exports.deflatePending = deflatePending;
module.exports.deflatePrime = deflatePrime;
module.exports.deflateTune = deflateTune;
*/

var deflate_1$2 = {
	deflateInit: deflateInit_1,
	deflateInit2: deflateInit2_1,
	deflateReset: deflateReset_1,
	deflateResetKeep: deflateResetKeep_1,
	deflateSetHeader: deflateSetHeader_1,
	deflate: deflate_2$1,
	deflateEnd: deflateEnd_1,
	deflateSetDictionary: deflateSetDictionary_1,
	deflateInfo: deflateInfo
};

const _has = (obj, key) => {
  return Object.prototype.hasOwnProperty.call(obj, key);
};

var assign = function (obj /*from1, from2, from3, ...*/) {
  const sources = Array.prototype.slice.call(arguments, 1);
  while (sources.length) {
    const source = sources.shift();
    if (!source) { continue; }

    if (typeof source !== 'object') {
      throw new TypeError(source + 'must be non-object');
    }

    for (const p in source) {
      if (_has(source, p)) {
        obj[p] = source[p];
      }
    }
  }

  return obj;
};


// Join array of chunks to single array.
var flattenChunks = (chunks) => {
  // calculate data length
  let len = 0;

  for (let i = 0, l = chunks.length; i < l; i++) {
    len += chunks[i].length;
  }

  // join chunks
  const result = new Uint8Array(len);

  for (let i = 0, pos = 0, l = chunks.length; i < l; i++) {
    let chunk = chunks[i];
    result.set(chunk, pos);
    pos += chunk.length;
  }

  return result;
};

var common = {
	assign: assign,
	flattenChunks: flattenChunks
};

// String encode/decode helpers


// Quick check if we can use fast array to bin string conversion
//
// - apply(Array) can fail on Android 2.2
// - apply(Uint8Array) can fail on iOS 5.1 Safari
//
let STR_APPLY_UIA_OK = true;

try { String.fromCharCode.apply(null, new Uint8Array(1)); } catch (__) { STR_APPLY_UIA_OK = false; }


// Table with utf8 lengths (calculated by first byte of sequence)
// Note, that 5 & 6-byte values and some 4-byte values can not be represented in JS,
// because max possible codepoint is 0x10ffff
const _utf8len = new Uint8Array(256);
for (let q = 0; q < 256; q++) {
  _utf8len[q] = (q >= 252 ? 6 : q >= 248 ? 5 : q >= 240 ? 4 : q >= 224 ? 3 : q >= 192 ? 2 : 1);
}
_utf8len[254] = _utf8len[255] = 1; // Invalid sequence start


// convert string to array (typed, when possible)
var string2buf = (str) => {
  if (typeof TextEncoder === 'function' && TextEncoder.prototype.encode) {
    return new TextEncoder().encode(str);
  }

  let buf, c, c2, m_pos, i, str_len = str.length, buf_len = 0;

  // count binary size
  for (m_pos = 0; m_pos < str_len; m_pos++) {
    c = str.charCodeAt(m_pos);
    if ((c & 0xfc00) === 0xd800 && (m_pos + 1 < str_len)) {
      c2 = str.charCodeAt(m_pos + 1);
      if ((c2 & 0xfc00) === 0xdc00) {
        c = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
        m_pos++;
      }
    }
    buf_len += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
  }

  // allocate buffer
  buf = new Uint8Array(buf_len);

  // convert
  for (i = 0, m_pos = 0; i < buf_len; m_pos++) {
    c = str.charCodeAt(m_pos);
    if ((c & 0xfc00) === 0xd800 && (m_pos + 1 < str_len)) {
      c2 = str.charCodeAt(m_pos + 1);
      if ((c2 & 0xfc00) === 0xdc00) {
        c = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
        m_pos++;
      }
    }
    if (c < 0x80) {
      /* one byte */
      buf[i++] = c;
    } else if (c < 0x800) {
      /* two bytes */
      buf[i++] = 0xC0 | (c >>> 6);
      buf[i++] = 0x80 | (c & 0x3f);
    } else if (c < 0x10000) {
      /* three bytes */
      buf[i++] = 0xE0 | (c >>> 12);
      buf[i++] = 0x80 | (c >>> 6 & 0x3f);
      buf[i++] = 0x80 | (c & 0x3f);
    } else {
      /* four bytes */
      buf[i++] = 0xf0 | (c >>> 18);
      buf[i++] = 0x80 | (c >>> 12 & 0x3f);
      buf[i++] = 0x80 | (c >>> 6 & 0x3f);
      buf[i++] = 0x80 | (c & 0x3f);
    }
  }

  return buf;
};

// Helper
const buf2binstring = (buf, len) => {
  // On Chrome, the arguments in a function call that are allowed is `65534`.
  // If the length of the buffer is smaller than that, we can use this optimization,
  // otherwise we will take a slower path.
  if (len < 65534) {
    if (buf.subarray && STR_APPLY_UIA_OK) {
      return String.fromCharCode.apply(null, buf.length === len ? buf : buf.subarray(0, len));
    }
  }

  let result = '';
  for (let i = 0; i < len; i++) {
    result += String.fromCharCode(buf[i]);
  }
  return result;
};


// convert array to string
var buf2string = (buf, max) => {
  const len = max || buf.length;

  if (typeof TextDecoder === 'function' && TextDecoder.prototype.decode) {
    return new TextDecoder().decode(buf.subarray(0, max));
  }

  let i, out;

  // Reserve max possible length (2 words per char)
  // NB: by unknown reasons, Array is significantly faster for
  //     String.fromCharCode.apply than Uint16Array.
  const utf16buf = new Array(len * 2);

  for (out = 0, i = 0; i < len;) {
    let c = buf[i++];
    // quick process ascii
    if (c < 0x80) { utf16buf[out++] = c; continue; }

    let c_len = _utf8len[c];
    // skip 5 & 6 byte codes
    if (c_len > 4) { utf16buf[out++] = 0xfffd; i += c_len - 1; continue; }

    // apply mask on first byte
    c &= c_len === 2 ? 0x1f : c_len === 3 ? 0x0f : 0x07;
    // join the rest
    while (c_len > 1 && i < len) {
      c = (c << 6) | (buf[i++] & 0x3f);
      c_len--;
    }

    // terminated by end of string?
    if (c_len > 1) { utf16buf[out++] = 0xfffd; continue; }

    if (c < 0x10000) {
      utf16buf[out++] = c;
    } else {
      c -= 0x10000;
      utf16buf[out++] = 0xd800 | ((c >> 10) & 0x3ff);
      utf16buf[out++] = 0xdc00 | (c & 0x3ff);
    }
  }

  return buf2binstring(utf16buf, out);
};


// Calculate max possible position in utf8 buffer,
// that will not break sequence. If that's not possible
// - (very small limits) return max size as is.
//
// buf[] - utf8 bytes array
// max   - length limit (mandatory);
var utf8border = (buf, max) => {

  max = max || buf.length;
  if (max > buf.length) { max = buf.length; }

  // go back from last position, until start of sequence found
  let pos = max - 1;
  while (pos >= 0 && (buf[pos] & 0xC0) === 0x80) { pos--; }

  // Very small and broken sequence,
  // return max, because we should return something anyway.
  if (pos < 0) { return max; }

  // If we came to start of buffer - that means buffer is too small,
  // return max too.
  if (pos === 0) { return max; }

  return (pos + _utf8len[buf[pos]] > max) ? pos : max;
};

var strings = {
	string2buf: string2buf,
	buf2string: buf2string,
	utf8border: utf8border
};

// (C) 1995-2013 Jean-loup Gailly and Mark Adler
// (C) 2014-2017 Vitaly Puzrin and Andrey Tupitsin
//
// This software is provided 'as-is', without any express or implied
// warranty. In no event will the authors be held liable for any damages
// arising from the use of this software.
//
// Permission is granted to anyone to use this software for any purpose,
// including commercial applications, and to alter it and redistribute it
// freely, subject to the following restrictions:
//
// 1. The origin of this software must not be misrepresented; you must not
//   claim that you wrote the original software. If you use this software
//   in a product, an acknowledgment in the product documentation would be
//   appreciated but is not required.
// 2. Altered source versions must be plainly marked as such, and must not be
//   misrepresented as being the original software.
// 3. This notice may not be removed or altered from any source distribution.

function ZStream() {
  /* next input byte */
  this.input = null; // JS specific, because we have no pointers
  this.next_in = 0;
  /* number of bytes available at input */
  this.avail_in = 0;
  /* total number of input bytes read so far */
  this.total_in = 0;
  /* next output byte should be put there */
  this.output = null; // JS specific, because we have no pointers
  this.next_out = 0;
  /* remaining free space at output */
  this.avail_out = 0;
  /* total number of bytes output so far */
  this.total_out = 0;
  /* last error message, NULL if no error */
  this.msg = ''/*Z_NULL*/;
  /* not visible by applications */
  this.state = null;
  /* best guess about the data type: binary or text */
  this.data_type = 2/*Z_UNKNOWN*/;
  /* adler32 value of the uncompressed data */
  this.adler = 0;
}

var zstream = ZStream;

const toString$1$1 = Object.prototype.toString;

/* Public constants ==========================================================*/
/* ===========================================================================*/

const {
  Z_NO_FLUSH: Z_NO_FLUSH$1, Z_SYNC_FLUSH, Z_FULL_FLUSH, Z_FINISH: Z_FINISH$2,
  Z_OK: Z_OK$2, Z_STREAM_END: Z_STREAM_END$2,
  Z_DEFAULT_COMPRESSION,
  Z_DEFAULT_STRATEGY,
  Z_DEFLATED: Z_DEFLATED$1
} = constants$2;

/* ===========================================================================*/

const defaultOptions$1 = {
  level: Z_DEFAULT_COMPRESSION,
  method: Z_DEFLATED$1,
  chunkSize: 16384,
  windowBits: 15,
  memLevel: 8,
  strategy: Z_DEFAULT_STRATEGY,
  legacyHash: true
};

/**
 * class Deflate
 *
 * Generic JS-style wrapper for zlib calls. If you don't need
 * streaming behaviour - use more simple functions: [[deflate]],
 * [[deflateRaw]] and [[gzip]].
 **/

/* internal
 * Deflate.chunks -> Array
 *
 * Chunks of output data, if [[Deflate#onData]] not overridden.
 **/

/**
 * Deflate.result -> Uint8Array
 *
 * Compressed result, generated by default [[Deflate#onData]]
 * and [[Deflate#onEnd]] handlers. Filled after you push last chunk
 * (call [[Deflate#push]] with `Z_FINISH` / `true` param).
 **/

/**
 * Deflate.err -> Number
 *
 * Error code after deflate finished. 0 (Z_OK) on success.
 * You will not need it in real life, because deflate errors
 * are possible only on wrong options or bad `onData` / `onEnd`
 * custom handlers.
 **/

/**
 * Deflate.msg -> String
 *
 * Error message, if [[Deflate.err]] != 0
 **/


/**
 * new Deflate(options)
 * - options (Object): zlib deflate options.
 *
 * Creates new deflator instance with specified params. Throws exception
 * on bad params. Supported options:
 *
 * - `level`
 * - `windowBits`
 * - `memLevel`
 * - `strategy`
 * - `dictionary`
 *
 * [http://zlib.net/manual.html#Advanced](http://zlib.net/manual.html#Advanced)
 * for more information on these.
 *
 * - `legacyHash` (Boolean) - use the classic zlib hash (default), which matches
 *   canonical zlib output byte-for-byte. Set to `false` to use the faster
 *   ANZAC++ hash, which matches recent (chromium) node.js output instead.
 *
 * Additional options, for internal needs:
 *
 * - `chunkSize` - size of generated data chunks (16K by default)
 * - `raw` (Boolean) - do raw deflate
 * - `gzip` (Boolean) - create gzip wrapper
 * - `header` (Object) - custom header for gzip
 *   - `text` (Boolean) - true if compressed data believed to be text
 *   - `time` (Number) - modification time, unix timestamp
 *   - `os` (Number) - operation system code
 *   - `extra` (Array) - array of bytes with extra data (max 65536)
 *   - `name` (String) - file name (binary string)
 *   - `comment` (String) - comment (binary string)
 *   - `hcrc` (Boolean) - true if header crc should be added
 *
 * ##### Example:
 *
 * ```javascript
 * const pako = require('pako')
 *   , chunk1 = new Uint8Array([1,2,3,4,5,6,7,8,9])
 *   , chunk2 = new Uint8Array([10,11,12,13,14,15,16,17,18,19]);
 *
 * const deflate = new pako.Deflate({ level: 3});
 *
 * deflate.push(chunk1, false);
 * deflate.push(chunk2, true);  // true -> last chunk
 *
 * if (deflate.err) { throw new Error(deflate.err); }
 *
 * console.log(deflate.result);
 * ```
 **/
function Deflate$1(options) {
  this.options = common.assign({}, defaultOptions$1, options || {});

  let opt = this.options;

  if (opt.raw && (opt.windowBits > 0)) {
    opt.windowBits = -opt.windowBits;
  }

  else if (opt.gzip && (opt.windowBits > 0) && (opt.windowBits < 16)) {
    opt.windowBits += 16;
  }

  this.err    = 0;      // error code, if happens (0 = Z_OK)
  this.msg    = '';     // error message
  this.ended  = false;  // used to avoid multiple onEnd() calls
  this.chunks = [];     // chunks of compressed data

  this.strm = new zstream();
  this.strm.avail_out = 0;

  let status = deflate_1$2.deflateInit2(
    this.strm,
    opt.level,
    opt.method,
    opt.windowBits,
    opt.memLevel,
    opt.strategy,
    opt.legacyHash
  );

  if (status !== Z_OK$2) {
    throw new Error(messages[status]);
  }

  if (opt.header) {
    deflate_1$2.deflateSetHeader(this.strm, opt.header);
  }

  if (opt.dictionary) {
    let dict;
    // Convert data if needed
    if (typeof opt.dictionary === 'string') {
      // If we need to compress text, change encoding to utf8.
      dict = strings.string2buf(opt.dictionary);
    } else if (toString$1$1.call(opt.dictionary) === '[object ArrayBuffer]') {
      dict = new Uint8Array(opt.dictionary);
    } else {
      dict = opt.dictionary;
    }

    status = deflate_1$2.deflateSetDictionary(this.strm, dict);

    if (status !== Z_OK$2) {
      throw new Error(messages[status]);
    }

    this._dict_set = true;
  }
}

/**
 * Deflate#push(data[, flush_mode]) -> Boolean
 * - data (Uint8Array|ArrayBuffer|String): input data. Strings will be
 *   converted to utf8 byte sequence.
 * - flush_mode (Number|Boolean): 0..6 for corresponding Z_NO_FLUSH..Z_TREE modes.
 *   See constants. Skipped or `false` means Z_NO_FLUSH, `true` means Z_FINISH.
 *
 * Sends input data to deflate pipe, generating [[Deflate#onData]] calls with
 * new compressed chunks. Returns `true` on success. The last data block must
 * have `flush_mode` Z_FINISH (or `true`). That will flush internal pending
 * buffers and call [[Deflate#onEnd]].
 *
 * On fail call [[Deflate#onEnd]] with error code and return false.
 *
 * ##### Example
 *
 * ```javascript
 * push(chunk, false); // push one of data chunks
 * ...
 * push(chunk, true);  // push last chunk
 * ```
 **/
Deflate$1.prototype.push = function (data, flush_mode) {
  const strm = this.strm;
  const chunkSize = this.options.chunkSize;
  let status, _flush_mode;

  if (this.ended) { return false; }

  if (flush_mode === ~~flush_mode) _flush_mode = flush_mode;
  else _flush_mode = flush_mode === true ? Z_FINISH$2 : Z_NO_FLUSH$1;

  // Convert data if needed
  if (typeof data === 'string') {
    // If we need to compress text, change encoding to utf8.
    strm.input = strings.string2buf(data);
  } else if (toString$1$1.call(data) === '[object ArrayBuffer]') {
    strm.input = new Uint8Array(data);
  } else {
    strm.input = data;
  }

  strm.next_in = 0;
  strm.avail_in = strm.input.length;

  for (;;) {
    if (strm.avail_out === 0) {
      strm.output = new Uint8Array(chunkSize);
      strm.next_out = 0;
      strm.avail_out = chunkSize;
    }

    // Make sure avail_out > 6 to avoid repeating markers
    if ((_flush_mode === Z_SYNC_FLUSH || _flush_mode === Z_FULL_FLUSH) && strm.avail_out <= 6) {
      this.onData(strm.output.subarray(0, strm.next_out));
      strm.avail_out = 0;
      continue;
    }

    status = deflate_1$2.deflate(strm, _flush_mode);

    // Ended => flush and finish
    if (status === Z_STREAM_END$2) {
      if (strm.next_out > 0) {
        this.onData(strm.output.subarray(0, strm.next_out));
      }
      status = deflate_1$2.deflateEnd(this.strm);
      this.onEnd(status);
      this.ended = true;
      return status === Z_OK$2;
    }

    // Flush if out buffer full
    if (strm.avail_out === 0) {
      this.onData(strm.output);
      continue;
    }

    // Flush if requested and has data
    if (_flush_mode > 0 && strm.next_out > 0) {
      this.onData(strm.output.subarray(0, strm.next_out));
      strm.avail_out = 0;
      continue;
    }

    if (strm.avail_in === 0) break;
  }

  return true;
};


/**
 * Deflate#onData(chunk) -> Void
 * - chunk (Uint8Array): output data.
 *
 * By default, stores data blocks in `chunks[]` property and glue
 * those in `onEnd`. Override this handler, if you need another behaviour.
 **/
Deflate$1.prototype.onData = function (chunk) {
  this.chunks.push(chunk);
};


/**
 * Deflate#onEnd(status) -> Void
 * - status (Number): deflate status. 0 (Z_OK) on success,
 *   other if not.
 *
 * Called once after you tell deflate that the input stream is
 * complete (Z_FINISH). By default - join collected chunks,
 * free memory and fill `results` / `err` properties.
 **/
Deflate$1.prototype.onEnd = function (status) {
  // On success - join
  if (status === Z_OK$2) {
    this.result = common.flattenChunks(this.chunks);
  }
  this.chunks = [];
  this.err = status;
  this.msg = this.strm.msg;
};


/**
 * deflate(data[, options]) -> Uint8Array
 * - data (Uint8Array|ArrayBuffer|String): input data to compress.
 * - options (Object): zlib deflate options.
 *
 * Compress `data` with deflate algorithm and `options`.
 *
 * Supported options are:
 *
 * - level
 * - windowBits
 * - memLevel
 * - strategy
 * - dictionary
 *
 * [http://zlib.net/manual.html#Advanced](http://zlib.net/manual.html#Advanced)
 * for more information on these.
 *
 * Sugar (options):
 *
 * - `raw` (Boolean) - say that we work with raw stream, if you don't wish to specify
 *   negative windowBits implicitly.
 *
 * ##### Example:
 *
 * ```javascript
 * const pako = require('pako')
 * const data = new Uint8Array([1,2,3,4,5,6,7,8,9]);
 *
 * console.log(pako.deflate(data));
 * ```
 **/
function deflate$1(input, options) {
  const deflator = new Deflate$1(options);

  deflator.push(input, true);

  // That will never happens, if you don't cheat with options :)
  if (deflator.err) { throw deflator.msg || messages[deflator.err]; }

  return deflator.result;
}


/**
 * deflateRaw(data[, options]) -> Uint8Array
 * - data (Uint8Array|ArrayBuffer|String): input data to compress.
 * - options (Object): zlib deflate options.
 *
 * The same as [[deflate]], but creates raw data, without wrapper
 * (header and adler32 crc).
 **/
function deflateRaw$1(input, options) {
  options = options || {};
  options.raw = true;
  return deflate$1(input, options);
}


/**
 * gzip(data[, options]) -> Uint8Array
 * - data (Uint8Array|ArrayBuffer|String): input data to compress.
 * - options (Object): zlib deflate options.
 *
 * The same as [[deflate]], but create gzip wrapper instead of
 * deflate one.
 **/
function gzip$1(input, options) {
  options = options || {};
  options.gzip = true;
  return deflate$1(input, options);
}


var Deflate_1$1 = Deflate$1;
var deflate_2 = deflate$1;
var deflateRaw_1$1 = deflateRaw$1;
var gzip_1$1 = gzip$1;

var deflate_1$1 = {
	Deflate: Deflate_1$1,
	deflate: deflate_2,
	deflateRaw: deflateRaw_1$1,
	gzip: gzip_1$1};

// (C) 1995-2013 Jean-loup Gailly and Mark Adler
// (C) 2014-2017 Vitaly Puzrin and Andrey Tupitsin
//
// This software is provided 'as-is', without any express or implied
// warranty. In no event will the authors be held liable for any damages
// arising from the use of this software.
//
// Permission is granted to anyone to use this software for any purpose,
// including commercial applications, and to alter it and redistribute it
// freely, subject to the following restrictions:
//
// 1. The origin of this software must not be misrepresented; you must not
//   claim that you wrote the original software. If you use this software
//   in a product, an acknowledgment in the product documentation would be
//   appreciated but is not required.
// 2. Altered source versions must be plainly marked as such, and must not be
//   misrepresented as being the original software.
// 3. This notice may not be removed or altered from any source distribution.

// See state defs from inflate.js
const BAD$1 = 16209;       /* got a data error -- remain here until reset */
const TYPE$1 = 16191;      /* i: waiting for type bits, including last-flag bit */

/*
   Decode literal, length, and distance codes and write out the resulting
   literal and match bytes until either not enough input or output is
   available, an end-of-block is encountered, or a data error is encountered.
   When large enough input and output buffers are supplied to inflate(), for
   example, a 16K input buffer and a 64K output buffer, more than 95% of the
   inflate execution time is spent in this routine.

   Entry assumptions:

        state.mode === LEN
        strm.avail_in >= 6
        strm.avail_out >= 258
        start >= strm.avail_out
        state.bits < 8

   On return, state.mode is one of:

        LEN -- ran out of enough output space or enough available input
        TYPE -- reached end of block code, inflate() to interpret next block
        BAD -- error in block data

   Notes:

    - The maximum input bits used by a length/distance pair is 15 bits for the
      length code, 5 bits for the length extra, 15 bits for the distance code,
      and 13 bits for the distance extra.  This totals 48 bits, or six bytes.
      Therefore if strm.avail_in >= 6, then there is enough input to avoid
      checking for available input while decoding.

    - The maximum bytes that a single length/distance pair can output is 258
      bytes, which is the maximum length that can be coded.  inflate_fast()
      requires strm.avail_out >= 258 for each loop to avoid checking for
      output space.
 */
var inffast = function inflate_fast(strm, start) {
  let _in;                    /* local strm.input */
  let last;                   /* have enough input while in < last */
  let _out;                   /* local strm.output */
  let beg;                    /* inflate()'s initial strm.output */
  let end;                    /* while out < end, enough space available */
//#ifdef INFLATE_STRICT
  let dmax;                   /* maximum distance from zlib header */
//#endif
  let wsize;                  /* window size or zero if not using window */
  let whave;                  /* valid bytes in the window */
  let wnext;                  /* window write index */
  // Use `s_window` instead `window`, avoid conflict with instrumentation tools
  let s_window;               /* allocated sliding window, if wsize != 0 */
  let hold;                   /* local strm.hold */
  let bits;                   /* local strm.bits */
  let lcode;                  /* local strm.lencode */
  let dcode;                  /* local strm.distcode */
  let lmask;                  /* mask for first level of length codes */
  let dmask;                  /* mask for first level of distance codes */
  let here;                   /* retrieved table entry */
  let op;                     /* code bits, operation, extra bits, or */
                              /*  window position, window bytes to copy */
  let len;                    /* match length, unused bytes */
  let dist;                   /* match distance */
  let from;                   /* where to copy match from */
  let from_source;


  let input, output; // JS specific, because we have no pointers

  /* copy state to local variables */
  const state = strm.state;
  //here = state.here;
  _in = strm.next_in;
  input = strm.input;
  last = _in + (strm.avail_in - 5);
  _out = strm.next_out;
  output = strm.output;
  beg = _out - (start - strm.avail_out);
  end = _out + (strm.avail_out - 257);
//#ifdef INFLATE_STRICT
  dmax = state.dmax;
//#endif
  wsize = state.wsize;
  whave = state.whave;
  wnext = state.wnext;
  s_window = state.window;
  hold = state.hold;
  bits = state.bits;
  lcode = state.lencode;
  dcode = state.distcode;
  lmask = (1 << state.lenbits) - 1;
  dmask = (1 << state.distbits) - 1;


  /* decode literals and length/distances until end-of-block or not enough
     input data or output space */

  top:
  do {
    if (bits < 15) {
      hold += input[_in++] << bits;
      bits += 8;
      hold += input[_in++] << bits;
      bits += 8;
    }

    here = lcode[hold & lmask];

    dolen:
    for (;;) { // Goto emulation
      op = here >>> 24/*here.bits*/;
      hold >>>= op;
      bits -= op;
      op = (here >>> 16) & 0xff/*here.op*/;
      if (op === 0) {                          /* literal */
        //Tracevv((stderr, here.val >= 0x20 && here.val < 0x7f ?
        //        "inflate:         literal '%c'\n" :
        //        "inflate:         literal 0x%02x\n", here.val));
        output[_out++] = here & 0xffff/*here.val*/;
      }
      else if (op & 16) {                     /* length base */
        len = here & 0xffff/*here.val*/;
        op &= 15;                           /* number of extra bits */
        if (op) {
          if (bits < op) {
            hold += input[_in++] << bits;
            bits += 8;
          }
          len += hold & ((1 << op) - 1);
          hold >>>= op;
          bits -= op;
        }
        //Tracevv((stderr, "inflate:         length %u\n", len));
        if (bits < 15) {
          hold += input[_in++] << bits;
          bits += 8;
          hold += input[_in++] << bits;
          bits += 8;
        }
        here = dcode[hold & dmask];

        dodist:
        for (;;) { // goto emulation
          op = here >>> 24/*here.bits*/;
          hold >>>= op;
          bits -= op;
          op = (here >>> 16) & 0xff/*here.op*/;

          if (op & 16) {                      /* distance base */
            dist = here & 0xffff/*here.val*/;
            op &= 15;                       /* number of extra bits */
            if (bits < op) {
              hold += input[_in++] << bits;
              bits += 8;
              if (bits < op) {
                hold += input[_in++] << bits;
                bits += 8;
              }
            }
            dist += hold & ((1 << op) - 1);
//#ifdef INFLATE_STRICT
            if (dist > dmax) {
              strm.msg = 'invalid distance too far back';
              state.mode = BAD$1;
              break top;
            }
//#endif
            hold >>>= op;
            bits -= op;
            //Tracevv((stderr, "inflate:         distance %u\n", dist));
            op = _out - beg;                /* max distance in output */
            if (dist > op) {                /* see if copy from window */
              op = dist - op;               /* distance back in window */
              if (op > whave) {
                if (state.sane) {
                  strm.msg = 'invalid distance too far back';
                  state.mode = BAD$1;
                  break top;
                }

// (!) This block is disabled in zlib defaults,
// don't enable it for binary compatibility
//#ifdef INFLATE_ALLOW_INVALID_DISTANCE_TOOFAR_ARRR
//                if (len <= op - whave) {
//                  do {
//                    output[_out++] = 0;
//                  } while (--len);
//                  continue top;
//                }
//                len -= op - whave;
//                do {
//                  output[_out++] = 0;
//                } while (--op > whave);
//                if (op === 0) {
//                  from = _out - dist;
//                  do {
//                    output[_out++] = output[from++];
//                  } while (--len);
//                  continue top;
//                }
//#endif
              }
              from = 0; // window index
              from_source = s_window;
              if (wnext === 0) {           /* very common case */
                from += wsize - op;
                if (op < len) {         /* some from window */
                  len -= op;
                  do {
                    output[_out++] = s_window[from++];
                  } while (--op);
                  from = _out - dist;  /* rest from output */
                  from_source = output;
                }
              }
              else if (wnext < op) {      /* wrap around window */
                from += wsize + wnext - op;
                op -= wnext;
                if (op < len) {         /* some from end of window */
                  len -= op;
                  do {
                    output[_out++] = s_window[from++];
                  } while (--op);
                  from = 0;
                  if (wnext < len) {  /* some from start of window */
                    op = wnext;
                    len -= op;
                    do {
                      output[_out++] = s_window[from++];
                    } while (--op);
                    from = _out - dist;      /* rest from output */
                    from_source = output;
                  }
                }
              }
              else {                      /* contiguous in window */
                from += wnext - op;
                if (op < len) {         /* some from window */
                  len -= op;
                  do {
                    output[_out++] = s_window[from++];
                  } while (--op);
                  from = _out - dist;  /* rest from output */
                  from_source = output;
                }
              }
              while (len > 2) {
                output[_out++] = from_source[from++];
                output[_out++] = from_source[from++];
                output[_out++] = from_source[from++];
                len -= 3;
              }
              if (len) {
                output[_out++] = from_source[from++];
                if (len > 1) {
                  output[_out++] = from_source[from++];
                }
              }
            }
            else {
              from = _out - dist;          /* copy direct from output */
              do {                        /* minimum length is three */
                output[_out++] = output[from++];
                output[_out++] = output[from++];
                output[_out++] = output[from++];
                len -= 3;
              } while (len > 2);
              if (len) {
                output[_out++] = output[from++];
                if (len > 1) {
                  output[_out++] = output[from++];
                }
              }
            }
          }
          else if ((op & 64) === 0) {          /* 2nd level distance code */
            here = dcode[(here & 0xffff)/*here.val*/ + (hold & ((1 << op) - 1))];
            continue dodist;
          }
          else {
            strm.msg = 'invalid distance code';
            state.mode = BAD$1;
            break top;
          }

          break; // need to emulate goto via "continue"
        }
      }
      else if ((op & 64) === 0) {              /* 2nd level length code */
        here = lcode[(here & 0xffff)/*here.val*/ + (hold & ((1 << op) - 1))];
        continue dolen;
      }
      else if (op & 32) {                     /* end-of-block */
        //Tracevv((stderr, "inflate:         end of block\n"));
        state.mode = TYPE$1;
        break top;
      }
      else {
        strm.msg = 'invalid literal/length code';
        state.mode = BAD$1;
        break top;
      }

      break; // need to emulate goto via "continue"
    }
  } while (_in < last && _out < end);

  /* return unused bytes (on entry, bits < 8, so in won't go too far back) */
  len = bits >> 3;
  _in -= len;
  bits -= len << 3;
  hold &= (1 << bits) - 1;

  /* update state and return */
  strm.next_in = _in;
  strm.next_out = _out;
  strm.avail_in = (_in < last ? 5 + (last - _in) : 5 - (_in - last));
  strm.avail_out = (_out < end ? 257 + (end - _out) : 257 - (_out - end));
  state.hold = hold;
  state.bits = bits;
  return;
};

// (C) 1995-2013 Jean-loup Gailly and Mark Adler
// (C) 2014-2017 Vitaly Puzrin and Andrey Tupitsin
//
// This software is provided 'as-is', without any express or implied
// warranty. In no event will the authors be held liable for any damages
// arising from the use of this software.
//
// Permission is granted to anyone to use this software for any purpose,
// including commercial applications, and to alter it and redistribute it
// freely, subject to the following restrictions:
//
// 1. The origin of this software must not be misrepresented; you must not
//   claim that you wrote the original software. If you use this software
//   in a product, an acknowledgment in the product documentation would be
//   appreciated but is not required.
// 2. Altered source versions must be plainly marked as such, and must not be
//   misrepresented as being the original software.
// 3. This notice may not be removed or altered from any source distribution.

const MAXBITS = 15;
const ENOUGH_LENS$1 = 852;
const ENOUGH_DISTS$1 = 592;
//const ENOUGH = (ENOUGH_LENS+ENOUGH_DISTS);

const CODES$1 = 0;
const LENS$1 = 1;
const DISTS$1 = 2;

const lbase = new Uint16Array([ /* Length codes 257..285 base */
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258, 0, 0
]);

const lext = new Uint8Array([ /* Length codes 257..285 extra */
  16, 16, 16, 16, 16, 16, 16, 16, 17, 17, 17, 17, 18, 18, 18, 18,
  19, 19, 19, 19, 20, 20, 20, 20, 21, 21, 21, 21, 16, 199, 75
]);

const dbase = new Uint16Array([ /* Distance codes 0..29 base */
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145,
  8193, 12289, 16385, 24577, 0, 0
]);

const dext = new Uint8Array([ /* Distance codes 0..29 extra */
  16, 16, 16, 16, 17, 17, 18, 18, 19, 19, 20, 20, 21, 21, 22, 22,
  23, 23, 24, 24, 25, 25, 26, 26, 27, 27,
  28, 28, 29, 29, 64, 64
]);

const inflate_table = (type, lens, lens_index, codes, table, table_index, work, opts) =>
{
  const bits = opts.bits;
      //here = opts.here; /* table entry for duplication */

  let len = 0;               /* a code's length in bits */
  let sym = 0;               /* index of code symbols */
  let min = 0, max = 0;          /* minimum and maximum code lengths */
  let root = 0;              /* number of index bits for root table */
  let curr = 0;              /* number of index bits for current table */
  let drop = 0;              /* code bits to drop for sub-table */
  let left = 0;                   /* number of prefix codes available */
  let used = 0;              /* code entries in table used */
  let huff = 0;              /* Huffman code */
  let incr;              /* for incrementing code, index */
  let fill;              /* index for replicating entries */
  let low;               /* low bits for current root entry */
  let mask;              /* mask for low root bits */
  let next;             /* next available space in table */
  let base = null;     /* base value table to use */
//  let shoextra;    /* extra bits table to use */
  let match;                  /* use base and extra for symbol >= match */
  const count = new Uint16Array(MAXBITS + 1); //[MAXBITS+1];    /* number of codes of each length */
  const offs = new Uint16Array(MAXBITS + 1); //[MAXBITS+1];     /* offsets in table for each length */
  let extra = null;

  let here_bits, here_op, here_val;

  /*
   Process a set of code lengths to create a canonical Huffman code.  The
   code lengths are lens[0..codes-1].  Each length corresponds to the
   symbols 0..codes-1.  The Huffman code is generated by first sorting the
   symbols by length from short to long, and retaining the symbol order
   for codes with equal lengths.  Then the code starts with all zero bits
   for the first code of the shortest length, and the codes are integer
   increments for the same length, and zeros are appended as the length
   increases.  For the deflate format, these bits are stored backwards
   from their more natural integer increment ordering, and so when the
   decoding tables are built in the large loop below, the integer codes
   are incremented backwards.

   This routine assumes, but does not check, that all of the entries in
   lens[] are in the range 0..MAXBITS.  The caller must assure this.
   1..MAXBITS is interpreted as that code length.  zero means that that
   symbol does not occur in this code.

   The codes are sorted by computing a count of codes for each length,
   creating from that a table of starting indices for each length in the
   sorted table, and then entering the symbols in order in the sorted
   table.  The sorted table is work[], with that space being provided by
   the caller.

   The length counts are used for other purposes as well, i.e. finding
   the minimum and maximum length codes, determining if there are any
   codes at all, checking for a valid set of lengths, and looking ahead
   at length counts to determine sub-table sizes when building the
   decoding tables.
   */

  /* accumulate lengths for codes (assumes lens[] all in 0..MAXBITS) */
  for (len = 0; len <= MAXBITS; len++) {
    count[len] = 0;
  }
  for (sym = 0; sym < codes; sym++) {
    count[lens[lens_index + sym]]++;
  }

  /* bound code lengths, force root to be within code lengths */
  root = bits;
  for (max = MAXBITS; max >= 1; max--) {
    if (count[max] !== 0) { break; }
  }
  if (root > max) {
    root = max;
  }
  if (max === 0) {                     /* no symbols to code at all */
    //table.op[opts.table_index] = 64;  //here.op = (var char)64;    /* invalid code marker */
    //table.bits[opts.table_index] = 1;   //here.bits = (var char)1;
    //table.val[opts.table_index++] = 0;   //here.val = (var short)0;
    table[table_index++] = (1 << 24) | (64 << 16) | 0;


    //table.op[opts.table_index] = 64;
    //table.bits[opts.table_index] = 1;
    //table.val[opts.table_index++] = 0;
    table[table_index++] = (1 << 24) | (64 << 16) | 0;

    opts.bits = 1;
    return 0;     /* no symbols, but wait for decoding to report error */
  }
  for (min = 1; min < max; min++) {
    if (count[min] !== 0) { break; }
  }
  if (root < min) {
    root = min;
  }

  /* check for an over-subscribed or incomplete set of lengths */
  left = 1;
  for (len = 1; len <= MAXBITS; len++) {
    left <<= 1;
    left -= count[len];
    if (left < 0) {
      return -1;
    }        /* over-subscribed */
  }
  if (left > 0 && (type === CODES$1 || max !== 1)) {
    return -1;                      /* incomplete set */
  }

  /* generate offsets into symbol table for each length for sorting */
  offs[1] = 0;
  for (len = 1; len < MAXBITS; len++) {
    offs[len + 1] = offs[len] + count[len];
  }

  /* sort symbols by length, by symbol order within each length */
  for (sym = 0; sym < codes; sym++) {
    if (lens[lens_index + sym] !== 0) {
      work[offs[lens[lens_index + sym]]++] = sym;
    }
  }

  /*
   Create and fill in decoding tables.  In this loop, the table being
   filled is at next and has curr index bits.  The code being used is huff
   with length len.  That code is converted to an index by dropping drop
   bits off of the bottom.  For codes where len is less than drop + curr,
   those top drop + curr - len bits are incremented through all values to
   fill the table with replicated entries.

   root is the number of index bits for the root table.  When len exceeds
   root, sub-tables are created pointed to by the root entry with an index
   of the low root bits of huff.  This is saved in low to check for when a
   new sub-table should be started.  drop is zero when the root table is
   being filled, and drop is root when sub-tables are being filled.

   When a new sub-table is needed, it is necessary to look ahead in the
   code lengths to determine what size sub-table is needed.  The length
   counts are used for this, and so count[] is decremented as codes are
   entered in the tables.

   used keeps track of how many table entries have been allocated from the
   provided *table space.  It is checked for LENS and DIST tables against
   the constants ENOUGH_LENS and ENOUGH_DISTS to guard against changes in
   the initial root table size constants.  See the comments in inftrees.h
   for more information.

   sym increments through all symbols, and the loop terminates when
   all codes of length max, i.e. all codes, have been processed.  This
   routine permits incomplete codes, so another loop after this one fills
   in the rest of the decoding tables with invalid code markers.
   */

  /* set up for code type */
  // poor man optimization - use if-else instead of switch,
  // to avoid deopts in old v8
  if (type === CODES$1) {
    base = extra = work;    /* dummy value--not used */
    match = 20;

  } else if (type === LENS$1) {
    base = lbase;
    extra = lext;
    match = 257;

  } else {                    /* DISTS */
    base = dbase;
    extra = dext;
    match = 0;
  }

  /* initialize opts for loop */
  huff = 0;                   /* starting code */
  sym = 0;                    /* starting code symbol */
  len = min;                  /* starting code length */
  next = table_index;              /* current table to fill in */
  curr = root;                /* current table index bits */
  drop = 0;                   /* current bits to drop from code for index */
  low = -1;                   /* trigger new sub-table when len > root */
  used = 1 << root;          /* use root table entries */
  mask = used - 1;            /* mask for comparing low */

  /* check available table space */
  if ((type === LENS$1 && used > ENOUGH_LENS$1) ||
    (type === DISTS$1 && used > ENOUGH_DISTS$1)) {
    return 1;
  }

  /* process all codes and make table entries */
  for (;;) {
    /* create table entry */
    here_bits = len - drop;
    if (work[sym] + 1 < match) {
      here_op = 0;
      here_val = work[sym];
    }
    else if (work[sym] >= match) {
      here_op = extra[work[sym] - match];
      here_val = base[work[sym] - match];
    }
    else {
      here_op = 32 + 64;         /* end of block */
      here_val = 0;
    }

    /* replicate for those indices with low len bits equal to huff */
    incr = 1 << (len - drop);
    fill = 1 << curr;
    min = fill;                 /* save offset to next table */
    do {
      fill -= incr;
      table[next + (huff >> drop) + fill] = (here_bits << 24) | (here_op << 16) | here_val |0;
    } while (fill !== 0);

    /* backwards increment the len-bit code huff */
    incr = 1 << (len - 1);
    while (huff & incr) {
      incr >>= 1;
    }
    if (incr !== 0) {
      huff &= incr - 1;
      huff += incr;
    } else {
      huff = 0;
    }

    /* go to next symbol, update count, len */
    sym++;
    if (--count[len] === 0) {
      if (len === max) { break; }
      len = lens[lens_index + work[sym]];
    }

    /* create new sub-table if needed */
    if (len > root && (huff & mask) !== low) {
      /* if first time, transition to sub-tables */
      if (drop === 0) {
        drop = root;
      }

      /* increment past last table */
      next += min;            /* here min is 1 << curr */

      /* determine length of next table */
      curr = len - drop;
      left = 1 << curr;
      while (curr + drop < max) {
        left -= count[curr + drop];
        if (left <= 0) { break; }
        curr++;
        left <<= 1;
      }

      /* check for enough space */
      used += 1 << curr;
      if ((type === LENS$1 && used > ENOUGH_LENS$1) ||
        (type === DISTS$1 && used > ENOUGH_DISTS$1)) {
        return 1;
      }

      /* point entry in root table to sub-table */
      low = huff & mask;
      /*table.op[low] = curr;
      table.bits[low] = root;
      table.val[low] = next - opts.table_index;*/
      table[low] = (root << 24) | (curr << 16) | (next - table_index) |0;
    }
  }

  /* fill in remaining table entry if code is incomplete (guaranteed to have
   at most one remaining entry, since if the code is incomplete, the
   maximum code length that was allowed to get this far is one bit) */
  if (huff !== 0) {
    //table.op[next + huff] = 64;            /* invalid code marker */
    //table.bits[next + huff] = len - drop;
    //table.val[next + huff] = 0;
    table[next + huff] = ((len - drop) << 24) | (64 << 16) |0;
  }

  /* set return parameters */
  //opts.table_index += used;
  opts.bits = root;
  return 0;
};


var inftrees = inflate_table;

// (C) 1995-2013 Jean-loup Gailly and Mark Adler
// (C) 2014-2017 Vitaly Puzrin and Andrey Tupitsin
//
// This software is provided 'as-is', without any express or implied
// warranty. In no event will the authors be held liable for any damages
// arising from the use of this software.
//
// Permission is granted to anyone to use this software for any purpose,
// including commercial applications, and to alter it and redistribute it
// freely, subject to the following restrictions:
//
// 1. The origin of this software must not be misrepresented; you must not
//   claim that you wrote the original software. If you use this software
//   in a product, an acknowledgment in the product documentation would be
//   appreciated but is not required.
// 2. Altered source versions must be plainly marked as such, and must not be
//   misrepresented as being the original software.
// 3. This notice may not be removed or altered from any source distribution.






const CODES = 0;
const LENS = 1;
const DISTS = 2;

/* Public constants ==========================================================*/
/* ===========================================================================*/

const {
  Z_FINISH: Z_FINISH$1, Z_BLOCK, Z_TREES,
  Z_OK: Z_OK$1, Z_STREAM_END: Z_STREAM_END$1, Z_NEED_DICT: Z_NEED_DICT$1, Z_STREAM_ERROR: Z_STREAM_ERROR$1, Z_DATA_ERROR: Z_DATA_ERROR$1, Z_MEM_ERROR: Z_MEM_ERROR$1, Z_BUF_ERROR: Z_BUF_ERROR$1,
  Z_DEFLATED
} = constants$2;


/* STATES ====================================================================*/
/* ===========================================================================*/


const    HEAD = 16180;       /* i: waiting for magic header */
const    FLAGS = 16181;      /* i: waiting for method and flags (gzip) */
const    TIME = 16182;       /* i: waiting for modification time (gzip) */
const    OS = 16183;         /* i: waiting for extra flags and operating system (gzip) */
const    EXLEN = 16184;      /* i: waiting for extra length (gzip) */
const    EXTRA = 16185;      /* i: waiting for extra bytes (gzip) */
const    NAME = 16186;       /* i: waiting for end of file name (gzip) */
const    COMMENT = 16187;    /* i: waiting for end of comment (gzip) */
const    HCRC = 16188;       /* i: waiting for header crc (gzip) */
const    DICTID = 16189;    /* i: waiting for dictionary check value */
const    DICT = 16190;      /* waiting for inflateSetDictionary() call */
const        TYPE = 16191;      /* i: waiting for type bits, including last-flag bit */
const        TYPEDO = 16192;    /* i: same, but skip check to exit inflate on new block */
const        STORED = 16193;    /* i: waiting for stored size (length and complement) */
const        COPY_ = 16194;     /* i/o: same as COPY below, but only first time in */
const        COPY = 16195;      /* i/o: waiting for input or output to copy stored block */
const        TABLE = 16196;     /* i: waiting for dynamic block table lengths */
const        LENLENS = 16197;   /* i: waiting for code length code lengths */
const        CODELENS = 16198;  /* i: waiting for length/lit and distance code lengths */
const            LEN_ = 16199;      /* i: same as LEN below, but only first time in */
const            LEN = 16200;       /* i: waiting for length/lit/eob code */
const            LENEXT = 16201;    /* i: waiting for length extra bits */
const            DIST = 16202;      /* i: waiting for distance code */
const            DISTEXT = 16203;   /* i: waiting for distance extra bits */
const            MATCH = 16204;     /* o: waiting for output space to copy string */
const            LIT = 16205;       /* o: waiting for output space to write literal */
const    CHECK = 16206;     /* i: waiting for 32-bit check value */
const    LENGTH = 16207;    /* i: waiting for 32-bit length (gzip) */
const    DONE = 16208;      /* finished check, done -- remain here until reset */
const    BAD = 16209;       /* got a data error -- remain here until reset */
const    MEM = 16210;       /* got an inflate() memory error -- remain here until reset */
const    SYNC = 16211;      /* looking for synchronization bytes to restart inflate() */

/* ===========================================================================*/



const ENOUGH_LENS = 852;
const ENOUGH_DISTS = 592;
//const ENOUGH =  (ENOUGH_LENS+ENOUGH_DISTS);

const MAX_WBITS = 15;
/* 32K LZ77 window */
const DEF_WBITS = MAX_WBITS;


const zswap32 = (q) => {

  return  (((q >>> 24) & 0xff) +
          ((q >>> 8) & 0xff00) +
          ((q & 0xff00) << 8) +
          ((q & 0xff) << 24));
};


function InflateState() {
  this.strm = null;           /* pointer back to this zlib stream */
  this.mode = 0;              /* current inflate mode */
  this.last = false;          /* true if processing last block */
  this.wrap = 0;              /* bit 0 true for zlib, bit 1 true for gzip,
                                 bit 2 true to validate check value */
  this.havedict = false;      /* true if dictionary provided */
  this.flags = 0;             /* gzip header method and flags (0 if zlib), or
                                 -1 if raw or no header yet */
  this.dmax = 0;              /* zlib header max distance (INFLATE_STRICT) */
  this.check = 0;             /* protected copy of check value */
  this.total = 0;             /* protected copy of output count */
  // TODO: may be {}
  this.head = null;           /* where to save gzip header information */

  /* sliding window */
  this.wbits = 0;             /* log base 2 of requested window size */
  this.wsize = 0;             /* window size or zero if not using window */
  this.whave = 0;             /* valid bytes in the window */
  this.wnext = 0;             /* window write index */
  this.window = null;         /* allocated sliding window, if needed */

  /* bit accumulator */
  this.hold = 0;              /* input bit accumulator */
  this.bits = 0;              /* number of bits in "in" */

  /* for string and stored block copying */
  this.length = 0;            /* literal or length of data to copy */
  this.offset = 0;            /* distance back to copy string from */

  /* for table and code decoding */
  this.extra = 0;             /* extra bits needed */

  /* fixed and dynamic code tables */
  this.lencode = null;          /* starting table for length/literal codes */
  this.distcode = null;         /* starting table for distance codes */
  this.lenbits = 0;           /* index bits for lencode */
  this.distbits = 0;          /* index bits for distcode */

  /* dynamic table building */
  this.ncode = 0;             /* number of code length code lengths */
  this.nlen = 0;              /* number of length code lengths */
  this.ndist = 0;             /* number of distance code lengths */
  this.have = 0;              /* number of code lengths in lens[] */
  this.next = null;              /* next available space in codes[] */

  this.lens = new Uint16Array(320); /* temporary storage for code lengths */
  this.work = new Uint16Array(288); /* work area for code table building */

  /*
   because we don't have pointers in js, we use lencode and distcode directly
   as buffers so we don't need codes
  */
  //this.codes = new Int32Array(ENOUGH);       /* space for code tables */
  this.lendyn = null;              /* dynamic table for length/literal codes (JS specific) */
  this.distdyn = null;             /* dynamic table for distance codes (JS specific) */
  this.sane = 0;                   /* if false, allow invalid distance too far */
  this.back = 0;                   /* bits back of last unprocessed length/lit */
  this.was = 0;                    /* initial length of match */
}


const inflateStateCheck = (strm) => {

  if (!strm) {
    return 1;
  }
  const state = strm.state;
  if (!state || state.strm !== strm ||
    state.mode < HEAD || state.mode > SYNC) {
    return 1;
  }
  return 0;
};


const inflateResetKeep = (strm) => {

  if (inflateStateCheck(strm)) { return Z_STREAM_ERROR$1; }
  const state = strm.state;
  strm.total_in = strm.total_out = state.total = 0;
  strm.msg = ''; /*Z_NULL*/
  if (state.wrap) {       /* to support ill-conceived Java test suite */
    strm.adler = state.wrap & 1;
  }
  state.mode = HEAD;
  state.last = 0;
  state.havedict = 0;
  state.flags = -1;
  state.dmax = 32768;
  state.head = null/*Z_NULL*/;
  state.hold = 0;
  state.bits = 0;
  //state.lencode = state.distcode = state.next = state.codes;
  state.lencode = state.lendyn = new Int32Array(ENOUGH_LENS);
  state.distcode = state.distdyn = new Int32Array(ENOUGH_DISTS);

  state.sane = 1;
  state.back = -1;
  //Tracev((stderr, "inflate: reset\n"));
  return Z_OK$1;
};


const inflateReset = (strm) => {

  if (inflateStateCheck(strm)) { return Z_STREAM_ERROR$1; }
  const state = strm.state;
  state.wsize = 0;
  state.whave = 0;
  state.wnext = 0;
  return inflateResetKeep(strm);

};


const inflateReset2 = (strm, windowBits) => {
  let wrap;

  /* get the state */
  if (inflateStateCheck(strm)) { return Z_STREAM_ERROR$1; }
  const state = strm.state;

  /* extract wrap request from windowBits parameter */
  if (windowBits < 0) {
    wrap = 0;
    windowBits = -windowBits;
  }
  else {
    wrap = (windowBits >> 4) + 5;
    if (windowBits < 48) {
      windowBits &= 15;
    }
  }

  /* set number of window bits, free window if different */
  if (windowBits && (windowBits < 8 || windowBits > 15)) {
    return Z_STREAM_ERROR$1;
  }
  if (state.window !== null && state.wbits !== windowBits) {
    state.window = null;
  }

  /* update state and reset the rest of it */
  state.wrap = wrap;
  state.wbits = windowBits;
  return inflateReset(strm);
};


const inflateInit2 = (strm, windowBits) => {

  if (!strm) { return Z_STREAM_ERROR$1; }
  //strm.msg = Z_NULL;                 /* in case we return an error */

  const state = new InflateState();

  //if (state === Z_NULL) return Z_MEM_ERROR;
  //Tracev((stderr, "inflate: allocated\n"));
  strm.state = state;
  state.strm = strm;
  state.window = null/*Z_NULL*/;
  state.mode = HEAD;     /* to pass state test in inflateReset2() */
  const ret = inflateReset2(strm, windowBits);
  if (ret !== Z_OK$1) {
    strm.state = null/*Z_NULL*/;
  }
  return ret;
};


const inflateInit = (strm) => {

  return inflateInit2(strm, DEF_WBITS);
};


/*
 Return state with length and distance decoding tables and index sizes set to
 fixed code decoding.  Normally this returns fixed tables from inffixed.h.
 If BUILDFIXED is defined, then instead this routine builds the tables the
 first time it's called, and returns those tables the first time and
 thereafter.  This reduces the size of the code by about 2K bytes, in
 exchange for a little execution time.  However, BUILDFIXED should not be
 used for threaded applications, since the rewriting of the tables and virgin
 may not be thread-safe.
 */
let virgin = true;

let lenfix, distfix; // We have no pointers in JS, so keep tables separate


const fixedtables = (state) => {

  /* build fixed huffman tables if first call (may not be thread safe) */
  if (virgin) {
    lenfix = new Int32Array(512);
    distfix = new Int32Array(32);

    /* literal/length table */
    let sym = 0;
    while (sym < 144) { state.lens[sym++] = 8; }
    while (sym < 256) { state.lens[sym++] = 9; }
    while (sym < 280) { state.lens[sym++] = 7; }
    while (sym < 288) { state.lens[sym++] = 8; }

    inftrees(LENS,  state.lens, 0, 288, lenfix,   0, state.work, { bits: 9 });

    /* distance table */
    sym = 0;
    while (sym < 32) { state.lens[sym++] = 5; }

    inftrees(DISTS, state.lens, 0, 32,   distfix, 0, state.work, { bits: 5 });

    /* do this just once */
    virgin = false;
  }

  state.lencode = lenfix;
  state.lenbits = 9;
  state.distcode = distfix;
  state.distbits = 5;
};


/*
 Update the window with the last wsize (normally 32K) bytes written before
 returning.  If window does not exist yet, create it.  This is only called
 when a window is already in use, or when output has been written during this
 inflate call, but the end of the deflate stream has not been reached yet.
 It is also called to create a window for dictionary data when a dictionary
 is loaded.

 Providing output buffers larger than 32K to inflate() should provide a speed
 advantage, since only the last 32K of output is copied to the sliding window
 upon return from inflate(), and since all distances after the first 32K of
 output will fall in the output data, making match copies simpler and faster.
 The advantage may be dependent on the size of the processor's data caches.
 */
const updatewindow = (strm, src, end, copy) => {

  let dist;
  const state = strm.state;

  /* if it hasn't been done already, allocate space for the window */
  if (state.window === null) {
    state.window = new Uint8Array(1 << state.wbits);
  }

  /* if window not in use yet, initialize */
  if (state.wsize === 0) {
    state.wsize = 1 << state.wbits;
    state.wnext = 0;
    state.whave = 0;
  }

  /* copy state->wsize or less output bytes into the circular window */
  if (copy >= state.wsize) {
    state.window.set(src.subarray(end - state.wsize, end), 0);
    state.wnext = 0;
    state.whave = state.wsize;
  }
  else {
    dist = state.wsize - state.wnext;
    if (dist > copy) {
      dist = copy;
    }
    //zmemcpy(state->window + state->wnext, end - copy, dist);
    state.window.set(src.subarray(end - copy, end - copy + dist), state.wnext);
    copy -= dist;
    if (copy) {
      //zmemcpy(state->window, end - copy, copy);
      state.window.set(src.subarray(end - copy, end), 0);
      state.wnext = copy;
      state.whave = state.wsize;
    }
    else {
      state.wnext += dist;
      if (state.wnext === state.wsize) { state.wnext = 0; }
      if (state.whave < state.wsize) { state.whave += dist; }
    }
  }
  return 0;
};


const inflate$2 = (strm, flush) => {

  let state;
  let input, output;          // input/output buffers
  let next;                   /* next input INDEX */
  let put;                    /* next output INDEX */
  let have, left;             /* available input and output */
  let hold;                   /* bit buffer */
  let bits;                   /* bits in bit buffer */
  let _in, _out;              /* save starting available input and output */
  let copy;                   /* number of stored or match bytes to copy */
  let from;                   /* where to copy match bytes from */
  let from_source;
  let here = 0;               /* current decoding table entry */
  let here_bits, here_op, here_val; // paked "here" denormalized (JS specific)
  //let last;                   /* parent table entry */
  let last_bits, last_op, last_val; // paked "last" denormalized (JS specific)
  let len;                    /* length to copy for repeats, bits to drop */
  let ret;                    /* return code */
  const hbuf = new Uint8Array(4);    /* buffer for gzip header crc calculation */
  let opts;

  let n; // temporary variable for NEED_BITS

  const order = /* permutation of code lengths */
    new Uint8Array([ 16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15 ]);


  if (inflateStateCheck(strm) || !strm.output ||
      (!strm.input && strm.avail_in !== 0)) {
    return Z_STREAM_ERROR$1;
  }

  state = strm.state;
  if (state.mode === TYPE) { state.mode = TYPEDO; }    /* skip check */


  //--- LOAD() ---
  put = strm.next_out;
  output = strm.output;
  left = strm.avail_out;
  next = strm.next_in;
  input = strm.input;
  have = strm.avail_in;
  hold = state.hold;
  bits = state.bits;
  //---

  _in = have;
  _out = left;
  ret = Z_OK$1;

  inf_leave: // goto emulation
  for (;;) {
    switch (state.mode) {
      case HEAD:
        if (state.wrap === 0) {
          state.mode = TYPEDO;
          break;
        }
        //=== NEEDBITS(16);
        while (bits < 16) {
          if (have === 0) { break inf_leave; }
          have--;
          hold += input[next++] << bits;
          bits += 8;
        }
        //===//
        if ((state.wrap & 2) && hold === 0x8b1f) {  /* gzip header */
          if (state.wbits === 0) {
            state.wbits = 15;
          }
          state.check = 0/*crc32(0L, Z_NULL, 0)*/;
          //=== CRC2(state.check, hold);
          hbuf[0] = hold & 0xff;
          hbuf[1] = (hold >>> 8) & 0xff;
          state.check = crc32_1(state.check, hbuf, 2, 0);
          //===//

          //=== INITBITS();
          hold = 0;
          bits = 0;
          //===//
          state.mode = FLAGS;
          break;
        }
        if (state.head) {
          state.head.done = false;
        }
        if (!(state.wrap & 1) ||   /* check if zlib header allowed */
          (((hold & 0xff)/*BITS(8)*/ << 8) + (hold >> 8)) % 31) {
          strm.msg = 'incorrect header check';
          state.mode = BAD;
          break;
        }
        if ((hold & 0x0f)/*BITS(4)*/ !== Z_DEFLATED) {
          strm.msg = 'unknown compression method';
          state.mode = BAD;
          break;
        }
        //--- DROPBITS(4) ---//
        hold >>>= 4;
        bits -= 4;
        //---//
        len = (hold & 0x0f)/*BITS(4)*/ + 8;
        if (state.wbits === 0) {
          state.wbits = len;
        }
        if (len > 15 || len > state.wbits) {
          strm.msg = 'invalid window size';
          state.mode = BAD;
          break;
        }

        // !!! pako patch. Force use `options.windowBits` if passed.
        // Required to always use max window size by default.
        state.dmax = 1 << state.wbits;
        //state.dmax = 1 << len;

        state.flags = 0;               /* indicate zlib header */
        //Tracev((stderr, "inflate:   zlib header ok\n"));
        strm.adler = state.check = 1/*adler32(0L, Z_NULL, 0)*/;
        state.mode = hold & 0x200 ? DICTID : TYPE;
        //=== INITBITS();
        hold = 0;
        bits = 0;
        //===//
        break;
      case FLAGS:
        //=== NEEDBITS(16); */
        while (bits < 16) {
          if (have === 0) { break inf_leave; }
          have--;
          hold += input[next++] << bits;
          bits += 8;
        }
        //===//
        state.flags = hold;
        if ((state.flags & 0xff) !== Z_DEFLATED) {
          strm.msg = 'unknown compression method';
          state.mode = BAD;
          break;
        }
        if (state.flags & 0xe000) {
          strm.msg = 'unknown header flags set';
          state.mode = BAD;
          break;
        }
        if (state.head) {
          state.head.text = ((hold >> 8) & 1);
        }
        if ((state.flags & 0x0200) && (state.wrap & 4)) {
          //=== CRC2(state.check, hold);
          hbuf[0] = hold & 0xff;
          hbuf[1] = (hold >>> 8) & 0xff;
          state.check = crc32_1(state.check, hbuf, 2, 0);
          //===//
        }
        //=== INITBITS();
        hold = 0;
        bits = 0;
        //===//
        state.mode = TIME;
        /* falls through */
      case TIME:
        //=== NEEDBITS(32); */
        while (bits < 32) {
          if (have === 0) { break inf_leave; }
          have--;
          hold += input[next++] << bits;
          bits += 8;
        }
        //===//
        if (state.head) {
          state.head.time = hold;
        }
        if ((state.flags & 0x0200) && (state.wrap & 4)) {
          //=== CRC4(state.check, hold)
          hbuf[0] = hold & 0xff;
          hbuf[1] = (hold >>> 8) & 0xff;
          hbuf[2] = (hold >>> 16) & 0xff;
          hbuf[3] = (hold >>> 24) & 0xff;
          state.check = crc32_1(state.check, hbuf, 4, 0);
          //===
        }
        //=== INITBITS();
        hold = 0;
        bits = 0;
        //===//
        state.mode = OS;
        /* falls through */
      case OS:
        //=== NEEDBITS(16); */
        while (bits < 16) {
          if (have === 0) { break inf_leave; }
          have--;
          hold += input[next++] << bits;
          bits += 8;
        }
        //===//
        if (state.head) {
          state.head.xflags = (hold & 0xff);
          state.head.os = (hold >> 8);
        }
        if ((state.flags & 0x0200) && (state.wrap & 4)) {
          //=== CRC2(state.check, hold);
          hbuf[0] = hold & 0xff;
          hbuf[1] = (hold >>> 8) & 0xff;
          state.check = crc32_1(state.check, hbuf, 2, 0);
          //===//
        }
        //=== INITBITS();
        hold = 0;
        bits = 0;
        //===//
        state.mode = EXLEN;
        /* falls through */
      case EXLEN:
        if (state.flags & 0x0400) {
          //=== NEEDBITS(16); */
          while (bits < 16) {
            if (have === 0) { break inf_leave; }
            have--;
            hold += input[next++] << bits;
            bits += 8;
          }
          //===//
          state.length = hold;
          if (state.head) {
            state.head.extra_len = hold;
          }
          if ((state.flags & 0x0200) && (state.wrap & 4)) {
            //=== CRC2(state.check, hold);
            hbuf[0] = hold & 0xff;
            hbuf[1] = (hold >>> 8) & 0xff;
            state.check = crc32_1(state.check, hbuf, 2, 0);
            //===//
          }
          //=== INITBITS();
          hold = 0;
          bits = 0;
          //===//
        }
        else if (state.head) {
          state.head.extra = null/*Z_NULL*/;
        }
        state.mode = EXTRA;
        /* falls through */
      case EXTRA:
        if (state.flags & 0x0400) {
          copy = state.length;
          if (copy > have) { copy = have; }
          if (copy) {
            if (state.head) {
              len = state.head.extra_len - state.length;
              if (!state.head.extra) {
                // Use untyped array for more convenient processing later
                state.head.extra = new Uint8Array(state.head.extra_len);
              }
              state.head.extra.set(
                input.subarray(
                  next,
                  // extra field is limited to 65536 bytes
                  // - no need for additional size check
                  next + copy
                ),
                /*len + copy > state.head.extra_max - len ? state.head.extra_max : copy,*/
                len
              );
              //zmemcpy(state.head.extra + len, next,
              //        len + copy > state.head.extra_max ?
              //        state.head.extra_max - len : copy);
            }
            if ((state.flags & 0x0200) && (state.wrap & 4)) {
              state.check = crc32_1(state.check, input, copy, next);
            }
            have -= copy;
            next += copy;
            state.length -= copy;
          }
          if (state.length) { break inf_leave; }
        }
        state.length = 0;
        state.mode = NAME;
        /* falls through */
      case NAME:
        if (state.flags & 0x0800) {
          if (have === 0) { break inf_leave; }
          copy = 0;
          do {
            // TODO: 2 or 1 bytes?
            len = input[next + copy++];
            /* use constant limit because in js we should not preallocate memory */
            if (state.head && len &&
                (state.length < 65536 /*state.head.name_max*/)) {
              state.head.name += String.fromCharCode(len);
            }
          } while (len && copy < have);

          if ((state.flags & 0x0200) && (state.wrap & 4)) {
            state.check = crc32_1(state.check, input, copy, next);
          }
          have -= copy;
          next += copy;
          if (len) { break inf_leave; }
        }
        else if (state.head) {
          state.head.name = null;
        }
        state.length = 0;
        state.mode = COMMENT;
        /* falls through */
      case COMMENT:
        if (state.flags & 0x1000) {
          if (have === 0) { break inf_leave; }
          copy = 0;
          do {
            len = input[next + copy++];
            /* use constant limit because in js we should not preallocate memory */
            if (state.head && len &&
                (state.length < 65536 /*state.head.comm_max*/)) {
              state.head.comment += String.fromCharCode(len);
            }
          } while (len && copy < have);
          if ((state.flags & 0x0200) && (state.wrap & 4)) {
            state.check = crc32_1(state.check, input, copy, next);
          }
          have -= copy;
          next += copy;
          if (len) { break inf_leave; }
        }
        else if (state.head) {
          state.head.comment = null;
        }
        state.mode = HCRC;
        /* falls through */
      case HCRC:
        if (state.flags & 0x0200) {
          //=== NEEDBITS(16); */
          while (bits < 16) {
            if (have === 0) { break inf_leave; }
            have--;
            hold += input[next++] << bits;
            bits += 8;
          }
          //===//
          if ((state.wrap & 4) && hold !== (state.check & 0xffff)) {
            strm.msg = 'header crc mismatch';
            state.mode = BAD;
            break;
          }
          //=== INITBITS();
          hold = 0;
          bits = 0;
          //===//
        }
        if (state.head) {
          state.head.hcrc = ((state.flags >> 9) & 1);
          state.head.done = true;
        }
        strm.adler = state.check = 0;
        state.mode = TYPE;
        break;
      case DICTID:
        //=== NEEDBITS(32); */
        while (bits < 32) {
          if (have === 0) { break inf_leave; }
          have--;
          hold += input[next++] << bits;
          bits += 8;
        }
        //===//
        strm.adler = state.check = zswap32(hold);
        //=== INITBITS();
        hold = 0;
        bits = 0;
        //===//
        state.mode = DICT;
        /* falls through */
      case DICT:
        if (state.havedict === 0) {
          //--- RESTORE() ---
          strm.next_out = put;
          strm.avail_out = left;
          strm.next_in = next;
          strm.avail_in = have;
          state.hold = hold;
          state.bits = bits;
          //---
          return Z_NEED_DICT$1;
        }
        strm.adler = state.check = 1/*adler32(0L, Z_NULL, 0)*/;
        state.mode = TYPE;
        /* falls through */
      case TYPE:
        if (flush === Z_BLOCK || flush === Z_TREES) { break inf_leave; }
        /* falls through */
      case TYPEDO:
        if (state.last) {
          //--- BYTEBITS() ---//
          hold >>>= bits & 7;
          bits -= bits & 7;
          //---//
          state.mode = CHECK;
          break;
        }
        //=== NEEDBITS(3); */
        while (bits < 3) {
          if (have === 0) { break inf_leave; }
          have--;
          hold += input[next++] << bits;
          bits += 8;
        }
        //===//
        state.last = (hold & 0x01)/*BITS(1)*/;
        //--- DROPBITS(1) ---//
        hold >>>= 1;
        bits -= 1;
        //---//

        switch ((hold & 0x03)/*BITS(2)*/) {
          case 0:                             /* stored block */
            //Tracev((stderr, "inflate:     stored block%s\n",
            //        state.last ? " (last)" : ""));
            state.mode = STORED;
            break;
          case 1:                             /* fixed block */
            fixedtables(state);
            //Tracev((stderr, "inflate:     fixed codes block%s\n",
            //        state.last ? " (last)" : ""));
            state.mode = LEN_;             /* decode codes */
            if (flush === Z_TREES) {
              //--- DROPBITS(2) ---//
              hold >>>= 2;
              bits -= 2;
              //---//
              break inf_leave;
            }
            break;
          case 2:                             /* dynamic block */
            //Tracev((stderr, "inflate:     dynamic codes block%s\n",
            //        state.last ? " (last)" : ""));
            state.mode = TABLE;
            break;
          case 3:
            strm.msg = 'invalid block type';
            state.mode = BAD;
        }
        //--- DROPBITS(2) ---//
        hold >>>= 2;
        bits -= 2;
        //---//
        break;
      case STORED:
        //--- BYTEBITS() ---// /* go to byte boundary */
        hold >>>= bits & 7;
        bits -= bits & 7;
        //---//
        //=== NEEDBITS(32); */
        while (bits < 32) {
          if (have === 0) { break inf_leave; }
          have--;
          hold += input[next++] << bits;
          bits += 8;
        }
        //===//
        if ((hold & 0xffff) !== ((hold >>> 16) ^ 0xffff)) {
          strm.msg = 'invalid stored block lengths';
          state.mode = BAD;
          break;
        }
        state.length = hold & 0xffff;
        //Tracev((stderr, "inflate:       stored length %u\n",
        //        state.length));
        //=== INITBITS();
        hold = 0;
        bits = 0;
        //===//
        state.mode = COPY_;
        if (flush === Z_TREES) { break inf_leave; }
        /* falls through */
      case COPY_:
        state.mode = COPY;
        /* falls through */
      case COPY:
        copy = state.length;
        if (copy) {
          if (copy > have) { copy = have; }
          if (copy > left) { copy = left; }
          if (copy === 0) { break inf_leave; }
          //--- zmemcpy(put, next, copy); ---
          output.set(input.subarray(next, next + copy), put);
          //---//
          have -= copy;
          next += copy;
          left -= copy;
          put += copy;
          state.length -= copy;
          break;
        }
        //Tracev((stderr, "inflate:       stored end\n"));
        state.mode = TYPE;
        break;
      case TABLE:
        //=== NEEDBITS(14); */
        while (bits < 14) {
          if (have === 0) { break inf_leave; }
          have--;
          hold += input[next++] << bits;
          bits += 8;
        }
        //===//
        state.nlen = (hold & 0x1f)/*BITS(5)*/ + 257;
        //--- DROPBITS(5) ---//
        hold >>>= 5;
        bits -= 5;
        //---//
        state.ndist = (hold & 0x1f)/*BITS(5)*/ + 1;
        //--- DROPBITS(5) ---//
        hold >>>= 5;
        bits -= 5;
        //---//
        state.ncode = (hold & 0x0f)/*BITS(4)*/ + 4;
        //--- DROPBITS(4) ---//
        hold >>>= 4;
        bits -= 4;
        //---//
//#ifndef PKZIP_BUG_WORKAROUND
        if (state.nlen > 286 || state.ndist > 30) {
          strm.msg = 'too many length or distance symbols';
          state.mode = BAD;
          break;
        }
//#endif
        //Tracev((stderr, "inflate:       table sizes ok\n"));
        state.have = 0;
        state.mode = LENLENS;
        /* falls through */
      case LENLENS:
        while (state.have < state.ncode) {
          //=== NEEDBITS(3);
          while (bits < 3) {
            if (have === 0) { break inf_leave; }
            have--;
            hold += input[next++] << bits;
            bits += 8;
          }
          //===//
          state.lens[order[state.have++]] = (hold & 0x07);//BITS(3);
          //--- DROPBITS(3) ---//
          hold >>>= 3;
          bits -= 3;
          //---//
        }
        while (state.have < 19) {
          state.lens[order[state.have++]] = 0;
        }
        // We have separate tables & no pointers. 2 commented lines below not needed.
        //state.next = state.codes;
        //state.lencode = state.next;
        // Switch to use dynamic table
        state.lencode = state.lendyn;
        state.lenbits = 7;

        opts = { bits: state.lenbits };
        ret = inftrees(CODES, state.lens, 0, 19, state.lencode, 0, state.work, opts);
        state.lenbits = opts.bits;

        if (ret) {
          strm.msg = 'invalid code lengths set';
          state.mode = BAD;
          break;
        }
        //Tracev((stderr, "inflate:       code lengths ok\n"));
        state.have = 0;
        state.mode = CODELENS;
        /* falls through */
      case CODELENS:
        while (state.have < state.nlen + state.ndist) {
          for (;;) {
            here = state.lencode[hold & ((1 << state.lenbits) - 1)];/*BITS(state.lenbits)*/
            here_bits = here >>> 24;
            here_op = (here >>> 16) & 0xff;
            here_val = here & 0xffff;

            if ((here_bits) <= bits) { break; }
            //--- PULLBYTE() ---//
            if (have === 0) { break inf_leave; }
            have--;
            hold += input[next++] << bits;
            bits += 8;
            //---//
          }
          if (here_val < 16) {
            //--- DROPBITS(here.bits) ---//
            hold >>>= here_bits;
            bits -= here_bits;
            //---//
            state.lens[state.have++] = here_val;
          }
          else {
            if (here_val === 16) {
              //=== NEEDBITS(here.bits + 2);
              n = here_bits + 2;
              while (bits < n) {
                if (have === 0) { break inf_leave; }
                have--;
                hold += input[next++] << bits;
                bits += 8;
              }
              //===//
              //--- DROPBITS(here.bits) ---//
              hold >>>= here_bits;
              bits -= here_bits;
              //---//
              if (state.have === 0) {
                strm.msg = 'invalid bit length repeat';
                state.mode = BAD;
                break;
              }
              len = state.lens[state.have - 1];
              copy = 3 + (hold & 0x03);//BITS(2);
              //--- DROPBITS(2) ---//
              hold >>>= 2;
              bits -= 2;
              //---//
            }
            else if (here_val === 17) {
              //=== NEEDBITS(here.bits + 3);
              n = here_bits + 3;
              while (bits < n) {
                if (have === 0) { break inf_leave; }
                have--;
                hold += input[next++] << bits;
                bits += 8;
              }
              //===//
              //--- DROPBITS(here.bits) ---//
              hold >>>= here_bits;
              bits -= here_bits;
              //---//
              len = 0;
              copy = 3 + (hold & 0x07);//BITS(3);
              //--- DROPBITS(3) ---//
              hold >>>= 3;
              bits -= 3;
              //---//
            }
            else {
              //=== NEEDBITS(here.bits + 7);
              n = here_bits + 7;
              while (bits < n) {
                if (have === 0) { break inf_leave; }
                have--;
                hold += input[next++] << bits;
                bits += 8;
              }
              //===//
              //--- DROPBITS(here.bits) ---//
              hold >>>= here_bits;
              bits -= here_bits;
              //---//
              len = 0;
              copy = 11 + (hold & 0x7f);//BITS(7);
              //--- DROPBITS(7) ---//
              hold >>>= 7;
              bits -= 7;
              //---//
            }
            if (state.have + copy > state.nlen + state.ndist) {
              strm.msg = 'invalid bit length repeat';
              state.mode = BAD;
              break;
            }
            while (copy--) {
              state.lens[state.have++] = len;
            }
          }
        }

        /* handle error breaks in while */
        if (state.mode === BAD) { break; }

        /* check for end-of-block code (better have one) */
        if (state.lens[256] === 0) {
          strm.msg = 'invalid code -- missing end-of-block';
          state.mode = BAD;
          break;
        }

        /* build code tables -- note: do not change the lenbits or distbits
           values here (9 and 6) without reading the comments in inftrees.h
           concerning the ENOUGH constants, which depend on those values */
        state.lenbits = 9;

        opts = { bits: state.lenbits };
        ret = inftrees(LENS, state.lens, 0, state.nlen, state.lencode, 0, state.work, opts);
        // We have separate tables & no pointers. 2 commented lines below not needed.
        // state.next_index = opts.table_index;
        state.lenbits = opts.bits;
        // state.lencode = state.next;

        if (ret) {
          strm.msg = 'invalid literal/lengths set';
          state.mode = BAD;
          break;
        }

        state.distbits = 6;
        //state.distcode.copy(state.codes);
        // Switch to use dynamic table
        state.distcode = state.distdyn;
        opts = { bits: state.distbits };
        ret = inftrees(DISTS, state.lens, state.nlen, state.ndist, state.distcode, 0, state.work, opts);
        // We have separate tables & no pointers. 2 commented lines below not needed.
        // state.next_index = opts.table_index;
        state.distbits = opts.bits;
        // state.distcode = state.next;

        if (ret) {
          strm.msg = 'invalid distances set';
          state.mode = BAD;
          break;
        }
        //Tracev((stderr, 'inflate:       codes ok\n'));
        state.mode = LEN_;
        if (flush === Z_TREES) { break inf_leave; }
        /* falls through */
      case LEN_:
        state.mode = LEN;
        /* falls through */
      case LEN:
        if (have >= 6 && left >= 258) {
          //--- RESTORE() ---
          strm.next_out = put;
          strm.avail_out = left;
          strm.next_in = next;
          strm.avail_in = have;
          state.hold = hold;
          state.bits = bits;
          //---
          inffast(strm, _out);
          //--- LOAD() ---
          put = strm.next_out;
          output = strm.output;
          left = strm.avail_out;
          next = strm.next_in;
          input = strm.input;
          have = strm.avail_in;
          hold = state.hold;
          bits = state.bits;
          //---

          if (state.mode === TYPE) {
            state.back = -1;
          }
          break;
        }
        state.back = 0;
        for (;;) {
          here = state.lencode[hold & ((1 << state.lenbits) - 1)];  /*BITS(state.lenbits)*/
          here_bits = here >>> 24;
          here_op = (here >>> 16) & 0xff;
          here_val = here & 0xffff;

          if (here_bits <= bits) { break; }
          //--- PULLBYTE() ---//
          if (have === 0) { break inf_leave; }
          have--;
          hold += input[next++] << bits;
          bits += 8;
          //---//
        }
        if (here_op && (here_op & 0xf0) === 0) {
          last_bits = here_bits;
          last_op = here_op;
          last_val = here_val;
          for (;;) {
            here = state.lencode[last_val +
                    ((hold & ((1 << (last_bits + last_op)) - 1))/*BITS(last.bits + last.op)*/ >> last_bits)];
            here_bits = here >>> 24;
            here_op = (here >>> 16) & 0xff;
            here_val = here & 0xffff;

            if ((last_bits + here_bits) <= bits) { break; }
            //--- PULLBYTE() ---//
            if (have === 0) { break inf_leave; }
            have--;
            hold += input[next++] << bits;
            bits += 8;
            //---//
          }
          //--- DROPBITS(last.bits) ---//
          hold >>>= last_bits;
          bits -= last_bits;
          //---//
          state.back += last_bits;
        }
        //--- DROPBITS(here.bits) ---//
        hold >>>= here_bits;
        bits -= here_bits;
        //---//
        state.back += here_bits;
        state.length = here_val;
        if (here_op === 0) {
          //Tracevv((stderr, here.val >= 0x20 && here.val < 0x7f ?
          //        "inflate:         literal '%c'\n" :
          //        "inflate:         literal 0x%02x\n", here.val));
          state.mode = LIT;
          break;
        }
        if (here_op & 32) {
          //Tracevv((stderr, "inflate:         end of block\n"));
          state.back = -1;
          state.mode = TYPE;
          break;
        }
        if (here_op & 64) {
          strm.msg = 'invalid literal/length code';
          state.mode = BAD;
          break;
        }
        state.extra = here_op & 15;
        state.mode = LENEXT;
        /* falls through */
      case LENEXT:
        if (state.extra) {
          //=== NEEDBITS(state.extra);
          n = state.extra;
          while (bits < n) {
            if (have === 0) { break inf_leave; }
            have--;
            hold += input[next++] << bits;
            bits += 8;
          }
          //===//
          state.length += hold & ((1 << state.extra) - 1)/*BITS(state.extra)*/;
          //--- DROPBITS(state.extra) ---//
          hold >>>= state.extra;
          bits -= state.extra;
          //---//
          state.back += state.extra;
        }
        //Tracevv((stderr, "inflate:         length %u\n", state.length));
        state.was = state.length;
        state.mode = DIST;
        /* falls through */
      case DIST:
        for (;;) {
          here = state.distcode[hold & ((1 << state.distbits) - 1)];/*BITS(state.distbits)*/
          here_bits = here >>> 24;
          here_op = (here >>> 16) & 0xff;
          here_val = here & 0xffff;

          if ((here_bits) <= bits) { break; }
          //--- PULLBYTE() ---//
          if (have === 0) { break inf_leave; }
          have--;
          hold += input[next++] << bits;
          bits += 8;
          //---//
        }
        if ((here_op & 0xf0) === 0) {
          last_bits = here_bits;
          last_op = here_op;
          last_val = here_val;
          for (;;) {
            here = state.distcode[last_val +
                    ((hold & ((1 << (last_bits + last_op)) - 1))/*BITS(last.bits + last.op)*/ >> last_bits)];
            here_bits = here >>> 24;
            here_op = (here >>> 16) & 0xff;
            here_val = here & 0xffff;

            if ((last_bits + here_bits) <= bits) { break; }
            //--- PULLBYTE() ---//
            if (have === 0) { break inf_leave; }
            have--;
            hold += input[next++] << bits;
            bits += 8;
            //---//
          }
          //--- DROPBITS(last.bits) ---//
          hold >>>= last_bits;
          bits -= last_bits;
          //---//
          state.back += last_bits;
        }
        //--- DROPBITS(here.bits) ---//
        hold >>>= here_bits;
        bits -= here_bits;
        //---//
        state.back += here_bits;
        if (here_op & 64) {
          strm.msg = 'invalid distance code';
          state.mode = BAD;
          break;
        }
        state.offset = here_val;
        state.extra = (here_op) & 15;
        state.mode = DISTEXT;
        /* falls through */
      case DISTEXT:
        if (state.extra) {
          //=== NEEDBITS(state.extra);
          n = state.extra;
          while (bits < n) {
            if (have === 0) { break inf_leave; }
            have--;
            hold += input[next++] << bits;
            bits += 8;
          }
          //===//
          state.offset += hold & ((1 << state.extra) - 1)/*BITS(state.extra)*/;
          //--- DROPBITS(state.extra) ---//
          hold >>>= state.extra;
          bits -= state.extra;
          //---//
          state.back += state.extra;
        }
//#ifdef INFLATE_STRICT
        if (state.offset > state.dmax) {
          strm.msg = 'invalid distance too far back';
          state.mode = BAD;
          break;
        }
//#endif
        //Tracevv((stderr, "inflate:         distance %u\n", state.offset));
        state.mode = MATCH;
        /* falls through */
      case MATCH:
        if (left === 0) { break inf_leave; }
        copy = _out - left;
        if (state.offset > copy) {         /* copy from window */
          copy = state.offset - copy;
          if (copy > state.whave) {
            if (state.sane) {
              strm.msg = 'invalid distance too far back';
              state.mode = BAD;
              break;
            }
// (!) This block is disabled in zlib defaults,
// don't enable it for binary compatibility
//#ifdef INFLATE_ALLOW_INVALID_DISTANCE_TOOFAR_ARRR
//          Trace((stderr, "inflate.c too far\n"));
//          copy -= state.whave;
//          if (copy > state.length) { copy = state.length; }
//          if (copy > left) { copy = left; }
//          left -= copy;
//          state.length -= copy;
//          do {
//            output[put++] = 0;
//          } while (--copy);
//          if (state.length === 0) { state.mode = LEN; }
//          break;
//#endif
          }
          if (copy > state.wnext) {
            copy -= state.wnext;
            from = state.wsize - copy;
          }
          else {
            from = state.wnext - copy;
          }
          if (copy > state.length) { copy = state.length; }
          from_source = state.window;
        }
        else {                              /* copy from output */
          from_source = output;
          from = put - state.offset;
          copy = state.length;
        }
        if (copy > left) { copy = left; }
        left -= copy;
        state.length -= copy;
        do {
          output[put++] = from_source[from++];
        } while (--copy);
        if (state.length === 0) { state.mode = LEN; }
        break;
      case LIT:
        if (left === 0) { break inf_leave; }
        output[put++] = state.length;
        left--;
        state.mode = LEN;
        break;
      case CHECK:
        if (state.wrap) {
          //=== NEEDBITS(32);
          while (bits < 32) {
            if (have === 0) { break inf_leave; }
            have--;
            // Use '|' instead of '+' to make sure that result is signed
            hold |= input[next++] << bits;
            bits += 8;
          }
          //===//
          _out -= left;
          strm.total_out += _out;
          state.total += _out;
          if ((state.wrap & 4) && _out) {
            strm.adler = state.check =
                /*UPDATE_CHECK(state.check, put - _out, _out);*/
                (state.flags ? crc32_1(state.check, output, _out, put - _out) : adler32_1(state.check, output, _out, put - _out));

          }
          _out = left;
          // NB: crc32 stored as signed 32-bit int, zswap32 returns signed too
          if ((state.wrap & 4) && (state.flags ? hold : zswap32(hold)) !== state.check) {
            strm.msg = 'incorrect data check';
            state.mode = BAD;
            break;
          }
          //=== INITBITS();
          hold = 0;
          bits = 0;
          //===//
          //Tracev((stderr, "inflate:   check matches trailer\n"));
        }
        state.mode = LENGTH;
        /* falls through */
      case LENGTH:
        if (state.wrap && state.flags) {
          //=== NEEDBITS(32);
          while (bits < 32) {
            if (have === 0) { break inf_leave; }
            have--;
            hold += input[next++] << bits;
            bits += 8;
          }
          //===//
          if ((state.wrap & 4) && hold !== (state.total & 0xffffffff)) {
            strm.msg = 'incorrect length check';
            state.mode = BAD;
            break;
          }
          //=== INITBITS();
          hold = 0;
          bits = 0;
          //===//
          //Tracev((stderr, "inflate:   length matches trailer\n"));
        }
        state.mode = DONE;
        /* falls through */
      case DONE:
        ret = Z_STREAM_END$1;
        break inf_leave;
      case BAD:
        ret = Z_DATA_ERROR$1;
        break inf_leave;
      case MEM:
        return Z_MEM_ERROR$1;
      case SYNC:
        /* falls through */
      default:
        return Z_STREAM_ERROR$1;
    }
  }

  // inf_leave <- here is real place for "goto inf_leave", emulated via "break inf_leave"

  /*
     Return from inflate(), updating the total counts and the check value.
     If there was no progress during the inflate() call, return a buffer
     error.  Call updatewindow() to create and/or update the window state.
     Note: a memory error from inflate() is non-recoverable.
   */

  //--- RESTORE() ---
  strm.next_out = put;
  strm.avail_out = left;
  strm.next_in = next;
  strm.avail_in = have;
  state.hold = hold;
  state.bits = bits;
  //---

  if (state.wsize || (_out !== strm.avail_out && state.mode < BAD &&
                      (state.mode < CHECK || flush !== Z_FINISH$1))) {
    if (updatewindow(strm, strm.output, strm.next_out, _out - strm.avail_out)) ;
  }
  _in -= strm.avail_in;
  _out -= strm.avail_out;
  strm.total_in += _in;
  strm.total_out += _out;
  state.total += _out;
  if ((state.wrap & 4) && _out) {
    strm.adler = state.check = /*UPDATE_CHECK(state.check, strm.next_out - _out, _out);*/
      (state.flags ? crc32_1(state.check, output, _out, strm.next_out - _out) : adler32_1(state.check, output, _out, strm.next_out - _out));
  }
  strm.data_type = state.bits + (state.last ? 64 : 0) +
                    (state.mode === TYPE ? 128 : 0) +
                    (state.mode === LEN_ || state.mode === COPY_ ? 256 : 0);
  if (((_in === 0 && _out === 0) || flush === Z_FINISH$1) && ret === Z_OK$1) {
    ret = Z_BUF_ERROR$1;
  }
  return ret;
};


const inflateEnd = (strm) => {

  if (inflateStateCheck(strm)) {
    return Z_STREAM_ERROR$1;
  }

  let state = strm.state;
  if (state.window) {
    state.window = null;
  }
  strm.state = null;
  return Z_OK$1;
};


const inflateGetHeader = (strm, head) => {

  /* check state */
  if (inflateStateCheck(strm)) { return Z_STREAM_ERROR$1; }
  const state = strm.state;
  if ((state.wrap & 2) === 0) { return Z_STREAM_ERROR$1; }

  /* save header structure */
  state.head = head;
  head.done = false;
  return Z_OK$1;
};


const inflateSetDictionary = (strm, dictionary) => {
  const dictLength = dictionary.length;

  let state;
  let dictid;
  let ret;

  /* check state */
  if (inflateStateCheck(strm)) { return Z_STREAM_ERROR$1; }
  state = strm.state;

  if (state.wrap !== 0 && state.mode !== DICT) {
    return Z_STREAM_ERROR$1;
  }

  /* check for correct dictionary identifier */
  if (state.mode === DICT) {
    dictid = 1; /* adler32(0, null, 0)*/
    /* dictid = adler32(dictid, dictionary, dictLength); */
    dictid = adler32_1(dictid, dictionary, dictLength, 0);
    if (dictid !== state.check) {
      return Z_DATA_ERROR$1;
    }
  }
  /* copy dictionary to window using updatewindow(), which will amend the
   existing dictionary if appropriate */
  ret = updatewindow(strm, dictionary, dictLength, dictLength);
  if (ret) {
    state.mode = MEM;
    return Z_MEM_ERROR$1;
  }
  state.havedict = 1;
  // Tracev((stderr, "inflate:   dictionary set\n"));
  return Z_OK$1;
};


var inflateReset_1 = inflateReset;
var inflateReset2_1 = inflateReset2;
var inflateResetKeep_1 = inflateResetKeep;
var inflateInit_1 = inflateInit;
var inflateInit2_1 = inflateInit2;
var inflate_2$1 = inflate$2;
var inflateEnd_1 = inflateEnd;
var inflateGetHeader_1 = inflateGetHeader;
var inflateSetDictionary_1 = inflateSetDictionary;
var inflateInfo = 'pako inflate (from Nodeca project)';

/* Not implemented
module.exports.inflateCodesUsed = inflateCodesUsed;
module.exports.inflateCopy = inflateCopy;
module.exports.inflateGetDictionary = inflateGetDictionary;
module.exports.inflateMark = inflateMark;
module.exports.inflatePrime = inflatePrime;
module.exports.inflateSync = inflateSync;
module.exports.inflateSyncPoint = inflateSyncPoint;
module.exports.inflateUndermine = inflateUndermine;
module.exports.inflateValidate = inflateValidate;
*/

var inflate_1$2 = {
	inflateReset: inflateReset_1,
	inflateReset2: inflateReset2_1,
	inflateResetKeep: inflateResetKeep_1,
	inflateInit: inflateInit_1,
	inflateInit2: inflateInit2_1,
	inflate: inflate_2$1,
	inflateEnd: inflateEnd_1,
	inflateGetHeader: inflateGetHeader_1,
	inflateSetDictionary: inflateSetDictionary_1,
	inflateInfo: inflateInfo
};

// (C) 1995-2013 Jean-loup Gailly and Mark Adler
// (C) 2014-2017 Vitaly Puzrin and Andrey Tupitsin
//
// This software is provided 'as-is', without any express or implied
// warranty. In no event will the authors be held liable for any damages
// arising from the use of this software.
//
// Permission is granted to anyone to use this software for any purpose,
// including commercial applications, and to alter it and redistribute it
// freely, subject to the following restrictions:
//
// 1. The origin of this software must not be misrepresented; you must not
//   claim that you wrote the original software. If you use this software
//   in a product, an acknowledgment in the product documentation would be
//   appreciated but is not required.
// 2. Altered source versions must be plainly marked as such, and must not be
//   misrepresented as being the original software.
// 3. This notice may not be removed or altered from any source distribution.

function GZheader() {
  /* true if compressed data believed to be text */
  this.text       = 0;
  /* modification time */
  this.time       = 0;
  /* extra flags (not used when writing a gzip file) */
  this.xflags     = 0;
  /* operating system */
  this.os         = 0;
  /* pointer to extra field or Z_NULL if none */
  this.extra      = null;
  /* extra field length (valid if extra != Z_NULL) */
  this.extra_len  = 0; // Actually, we don't need it in JS,
                       // but leave for few code modifications

  //
  // Setup limits is not necessary because in js we should not preallocate memory
  // for inflate use constant limit in 65536 bytes
  //

  /* space at extra (only when reading header) */
  // this.extra_max  = 0;
  /* pointer to zero-terminated file name or Z_NULL */
  this.name       = '';
  /* space at name (only when reading header) */
  // this.name_max   = 0;
  /* pointer to zero-terminated comment or Z_NULL */
  this.comment    = '';
  /* space at comment (only when reading header) */
  // this.comm_max   = 0;
  /* true if there was or will be a header crc */
  this.hcrc       = 0;
  /* true when done reading gzip header (not used when writing a gzip file) */
  this.done       = false;
}

var gzheader = GZheader;

const toString$2 = Object.prototype.toString;

/* Public constants ==========================================================*/
/* ===========================================================================*/

const {
  Z_NO_FLUSH, Z_FINISH,
  Z_OK, Z_STREAM_END, Z_NEED_DICT, Z_STREAM_ERROR, Z_DATA_ERROR, Z_MEM_ERROR, Z_BUF_ERROR
} = constants$2;

/* ===========================================================================*/

const defaultOptions = {
  chunkSize: 1024 * 64,
  windowBits: 15,
  to: ''
};

/**
 * class Inflate
 *
 * Generic JS-style wrapper for zlib calls. If you don't need
 * streaming behaviour - use more simple functions: [[inflate]]
 * and [[inflateRaw]].
 **/

/* internal
 * inflate.chunks -> Array
 *
 * Chunks of output data, if [[Inflate#onData]] not overridden.
 **/

/**
 * Inflate.result -> Uint8Array|String
 *
 * Uncompressed result, generated by default [[Inflate#onData]]
 * and [[Inflate#onEnd]] handlers. Filled after you push last chunk
 * (call [[Inflate#push]] with `Z_FINISH` / `true` param).
 **/

/**
 * Inflate.err -> Number
 *
 * Error code after inflate finished. 0 (Z_OK) on success.
 * Should be checked if broken data possible.
 **/

/**
 * Inflate.msg -> String
 *
 * Error message, if [[Inflate.err]] != 0
 **/


/**
 * new Inflate(options)
 * - options (Object): zlib inflate options.
 *
 * Creates new inflator instance with specified params. Throws exception
 * on bad params. Supported options:
 *
 * - `windowBits`
 * - `dictionary`
 *
 * [http://zlib.net/manual.html#Advanced](http://zlib.net/manual.html#Advanced)
 * for more information on these.
 *
 * Additional options, for internal needs:
 *
 * - `chunkSize` - size of generated data chunks (16K by default)
 * - `raw` (Boolean) - do raw inflate
 * - `to` (String) - if equal to 'string', then result will be converted
 *   from utf8 to utf16 (javascript) string. When string output requested,
 *   chunk length can differ from `chunkSize`, depending on content.
 *
 * By default, when no options set, autodetect deflate/gzip data format via
 * wrapper header.
 *
 * ##### Example:
 *
 * ```javascript
 * const pako = require('pako')
 * const chunk1 = new Uint8Array([1,2,3,4,5,6,7,8,9])
 * const chunk2 = new Uint8Array([10,11,12,13,14,15,16,17,18,19]);
 *
 * const inflate = new pako.Inflate({ level: 3});
 *
 * inflate.push(chunk1, false);
 * inflate.push(chunk2, true);  // true -> last chunk
 *
 * if (inflate.err) { throw new Error(inflate.err); }
 *
 * console.log(inflate.result);
 * ```
 **/
function Inflate$1(options) {
  this.options = common.assign({}, defaultOptions, options || {});

  const opt = this.options;

  // Force window size for `raw` data, if not set directly,
  // because we have no header for autodetect.
  if (opt.raw && (opt.windowBits >= 0) && (opt.windowBits < 16)) {
    opt.windowBits = -opt.windowBits;
    if (opt.windowBits === 0) { opt.windowBits = -15; }
  }

  // If `windowBits` not defined (and mode not raw) - set autodetect flag for gzip/deflate
  if ((opt.windowBits >= 0) && (opt.windowBits < 16) &&
      !(options && options.windowBits)) {
    opt.windowBits += 32;
  }

  // Gzip header has no info about windows size, we can do autodetect only
  // for deflate. So, if window size not set, force it to max when gzip possible
  if ((opt.windowBits > 15) && (opt.windowBits < 48)) {
    // bit 3 (16) -> gzipped data
    // bit 4 (32) -> autodetect gzip/deflate
    if ((opt.windowBits & 15) === 0) {
      opt.windowBits |= 15;
    }
  }

  this.err    = 0;      // error code, if happens (0 = Z_OK)
  this.msg    = '';     // error message
  this.ended  = false;  // used to avoid multiple onEnd() calls
  this.chunks = [];     // chunks of compressed data

  this.strm   = new zstream();
  this.strm.avail_out = 0;

  let status  = inflate_1$2.inflateInit2(
    this.strm,
    opt.windowBits
  );

  if (status !== Z_OK) {
    throw new Error(messages[status]);
  }

  this.header = new gzheader();

  inflate_1$2.inflateGetHeader(this.strm, this.header);

  // Setup dictionary
  if (opt.dictionary) {
    // Convert data if needed
    if (typeof opt.dictionary === 'string') {
      opt.dictionary = strings.string2buf(opt.dictionary);
    } else if (toString$2.call(opt.dictionary) === '[object ArrayBuffer]') {
      opt.dictionary = new Uint8Array(opt.dictionary);
    }
    if (opt.raw) { //In raw mode we need to set the dictionary early
      status = inflate_1$2.inflateSetDictionary(this.strm, opt.dictionary);
      if (status !== Z_OK) {
        throw new Error(messages[status]);
      }
    }
  }
}

/**
 * Inflate#push(data[, flush_mode]) -> Boolean
 * - data (Uint8Array|ArrayBuffer): input data
 * - flush_mode (Number|Boolean): 0..6 for corresponding Z_NO_FLUSH..Z_TREE
 *   flush modes. See constants. Skipped or `false` means Z_NO_FLUSH,
 *   `true` means Z_FINISH.
 *
 * Sends input data to inflate pipe, generating [[Inflate#onData]] calls with
 * new output chunks. Returns `true` on success. If end of stream detected,
 * [[Inflate#onEnd]] will be called.
 *
 * `flush_mode` is not needed for normal operation, because end of stream
 * detected automatically. You may try to use it for advanced things, but
 * this functionality was not tested.
 *
 * On fail call [[Inflate#onEnd]] with error code and return false.
 *
 * ##### Example
 *
 * ```javascript
 * push(chunk, false); // push one of data chunks
 * ...
 * push(chunk, true);  // push last chunk
 * ```
 **/
Inflate$1.prototype.push = function (data, flush_mode) {
  const strm = this.strm;
  const chunkSize = this.options.chunkSize;
  const dictionary = this.options.dictionary;
  let status, _flush_mode, last_avail_out;

  if (this.ended) return false;

  if (flush_mode === ~~flush_mode) _flush_mode = flush_mode;
  else _flush_mode = flush_mode === true ? Z_FINISH : Z_NO_FLUSH;

  // Convert data if needed
  if (toString$2.call(data) === '[object ArrayBuffer]') {
    strm.input = new Uint8Array(data);
  } else {
    strm.input = data;
  }

  strm.next_in = 0;
  strm.avail_in = strm.input.length;

  for (;;) {
    if (strm.avail_out === 0) {
      strm.output = new Uint8Array(chunkSize);
      strm.next_out = 0;
      strm.avail_out = chunkSize;
    }

    status = inflate_1$2.inflate(strm, _flush_mode);

    if (status === Z_NEED_DICT && dictionary) {
      status = inflate_1$2.inflateSetDictionary(strm, dictionary);

      if (status === Z_OK) {
        status = inflate_1$2.inflate(strm, _flush_mode);
      } else if (status === Z_DATA_ERROR) {
        // Replace code with more verbose
        status = Z_NEED_DICT;
      }
    }

    // Only the gzip format defines concatenated members (RFC 1952: a gzip file
    // is "a series of members"). A zlib stream (RFC 1950) ends after its
    // ADLER32, and a raw DEFLATE stream (RFC 1951) ends after its final block -
    // neither format allows anything to follow, so bytes after the end are not
    // ours to interpret and must be left in the input. Restart decoding only
    // for a gzip member: `state.flags` is non-zero only once a gzip header has
    // actually been decoded (it stays 0 for a zlib member, even when the format
    // was auto-detected and the gzip bit of `wrap` is set). A trailing zero
    // byte is padding, not the start of a member (no member can begin with 0).
    while (strm.avail_in > 0 &&
           status === Z_STREAM_END &&
           (strm.state.wrap & 2) && strm.state.flags !== 0 &&
           strm.input[strm.next_in] !== 0)
    {
      inflate_1$2.inflateReset(strm);
      status = inflate_1$2.inflate(strm, _flush_mode);
    }

    switch (status) {
      case Z_STREAM_ERROR:
      case Z_DATA_ERROR:
      case Z_NEED_DICT:
      case Z_MEM_ERROR:
        this.onEnd(status);
        this.ended = true;
        return false;
    }

    // Remember real `avail_out` value, because we may patch out buffer content
    // to align utf8 strings boundaries.
    last_avail_out = strm.avail_out;

    if (strm.next_out) {
      // Flush output if buffer is full, stream ended, or an explicit flush was
      // requested (e.g. Z_SYNC_FLUSH) - to push out the tail, same as node's zlib.
      if (strm.avail_out === 0 || status === Z_STREAM_END || _flush_mode > 0) {

        if (this.options.to === 'string') {

          let next_out_utf8 = strings.utf8border(strm.output, strm.next_out);

          let tail = strm.next_out - next_out_utf8;
          let utf8str = strings.buf2string(strm.output, next_out_utf8);

          // move tail & realign counters
          strm.next_out = tail;
          strm.avail_out = chunkSize - tail;
          if (tail) strm.output.set(strm.output.subarray(next_out_utf8, next_out_utf8 + tail), 0);

          this.onData(utf8str);

        } else {
          this.onData(strm.output.length === strm.next_out ? strm.output : strm.output.subarray(0, strm.next_out));

          // Force a fresh output buffer on next iteration / next push, so the
          // already emitted tail is not sent again.
          strm.avail_out = 0;
          strm.next_out = 0;
        }
      }
    }

    // A full output buffer means there may be more to produce - allocate a new
    // one and call inflate again. The status depends on the flush mode: with
    // Z_NO_FLUSH a full buffer is reported as Z_OK, but with Z_FINISH the same
    // situation is reported as Z_BUF_ERROR ("could not make progress now",
    // non-fatal) even though output is still pending. Both must continue; the
    // distinction that matters is purely "was the output buffer exhausted".
    if ((status === Z_OK || status === Z_BUF_ERROR) && last_avail_out === 0) continue;

    // Finalize if end of stream reached.
    if (status === Z_STREAM_END) {
      status = inflate_1$2.inflateEnd(this.strm);
      this.onEnd(status);
      this.ended = true;
      return true;
    }

    if (strm.avail_in === 0) {
      // Input is exhausted. If the caller declared this the end of the stream
      // (Z_FINISH) but we never saw Z_STREAM_END, the compressed data ended
      // before its terminating marker - i.e. it is truncated/incomplete. That
      // is an error: returning the partial output as success would be
      // indistinguishable from a complete decode, hiding the data loss. Report
      // it via Z_BUF_ERROR. (Reached only when the output buffer still had room
      // - a full buffer is handled by the `continue` above - so this genuinely
      // means "ran out of input", not "ran out of output".)
      if (_flush_mode === Z_FINISH) {
        status = inflate_1$2.inflateEnd(this.strm);
        this.onEnd(status === Z_OK ? Z_BUF_ERROR : status);
        this.ended = true;
        return false;
      }
      break;
    }
  }

  return true;
};


/**
 * Inflate#onData(chunk) -> Void
 * - chunk (Uint8Array|String): output data. When string output requested,
 *   each chunk will be string.
 *
 * By default, stores data blocks in `chunks[]` property and glue
 * those in `onEnd`. Override this handler, if you need another behaviour.
 **/
Inflate$1.prototype.onData = function (chunk) {
  this.chunks.push(chunk);
};


/**
 * Inflate#onEnd(status) -> Void
 * - status (Number): inflate status. 0 (Z_OK) on success,
 *   other if not.
 *
 * Called either after you tell inflate that the input stream is
 * complete (Z_FINISH). By default - join collected chunks,
 * free memory and fill `results` / `err` properties.
 **/
Inflate$1.prototype.onEnd = function (status) {
  // On success - join
  if (status === Z_OK) {
    if (this.options.to === 'string') {
      this.result = this.chunks.join('');
    } else {
      this.result = common.flattenChunks(this.chunks);
    }
  }
  this.chunks = [];
  this.err = status;
  this.msg = this.strm.msg;
};


/**
 * inflate(data[, options]) -> Uint8Array|String
 * - data (Uint8Array|ArrayBuffer): input data to decompress.
 * - options (Object): zlib inflate options.
 *
 * Decompress `data` with inflate/ungzip and `options`. Autodetect
 * format via wrapper header by default. That's why we don't provide
 * separate `ungzip` method.
 *
 * Supported options are:
 *
 * - windowBits
 *
 * [http://zlib.net/manual.html#Advanced](http://zlib.net/manual.html#Advanced)
 * for more information.
 *
 * Sugar (options):
 *
 * - `raw` (Boolean) - say that we work with raw stream, if you don't wish to specify
 *   negative windowBits implicitly.
 * - `to` (String) - if equal to 'string', then result will be converted
 *   from utf8 to utf16 (javascript) string. When string output requested,
 *   chunk length can differ from `chunkSize`, depending on content.
 *
 *
 * ##### Example:
 *
 * ```javascript
 * const pako = require('pako');
 * const input = pako.deflate(new Uint8Array([1,2,3,4,5,6,7,8,9]));
 * let output;
 *
 * try {
 *   output = pako.inflate(input);
 * } catch (err) {
 *   console.log(err);
 * }
 * ```
 **/
function inflate$1(input, options) {
  const inflator = new Inflate$1(options);

  inflator.push(input, true);

  // That will never happens, if you don't cheat with options :)
  if (inflator.err) throw inflator.msg || messages[inflator.err];

  return inflator.result;
}


/**
 * inflateRaw(data[, options]) -> Uint8Array|String
 * - data (Uint8Array|ArrayBuffer): input data to decompress.
 * - options (Object): zlib inflate options.
 *
 * The same as [[inflate]], but creates raw data, without wrapper
 * (header and adler32 crc).
 **/
function inflateRaw$1(input, options) {
  options = options || {};
  options.raw = true;
  return inflate$1(input, options);
}


/**
 * ungzip(data[, options]) -> Uint8Array|String
 * - data (Uint8Array|ArrayBuffer): input data to decompress.
 * - options (Object): zlib inflate options.
 *
 * Just shortcut to [[inflate]], because it autodetects format
 * by header.content. Done for convenience.
 **/


var Inflate_1$1 = Inflate$1;
var inflate_2 = inflate$1;
var inflateRaw_1$1 = inflateRaw$1;
var ungzip$1 = inflate$1;

var inflate_1$1 = {
	Inflate: Inflate_1$1,
	inflate: inflate_2,
	inflateRaw: inflateRaw_1$1,
	ungzip: ungzip$1};

const { Deflate, deflate, deflateRaw, gzip } = deflate_1$1;

const { Inflate, inflate, inflateRaw, ungzip } = inflate_1$1;



var Deflate_1 = Deflate;
var deflate_1 = deflate;
var deflateRaw_1 = deflateRaw;
var gzip_1 = gzip;
var Inflate_1 = Inflate;
var inflate_1 = inflate;
var inflateRaw_1 = inflateRaw;
var ungzip_1 = ungzip;
var constants_1 = constants$2;

var pako = {
	Deflate: Deflate_1,
	deflate: deflate_1,
	deflateRaw: deflateRaw_1,
	gzip: gzip_1,
	Inflate: Inflate_1,
	inflate: inflate_1,
	inflateRaw: inflateRaw_1,
	ungzip: ungzip_1,
	constants: constants_1
};

const jsonStringifyBigInt$1 = (key, value) => (typeof value === 'bigint' ? { $bigint: value.toString() } : value);
const jsonParseBigInt$1 = (key, value) => typeof value === 'object' && value?.$bigint ? BigInt(value.$bigint) : value;

const tokenCache = new WeakMap();
const tokenize = (key, value) => {
    const optional = key.endsWith('?');
    let type = value === undefined ? key : value;
    if (type instanceof Uint8Array)
        type = 'uint8Array';
    else if (typeof type === 'bigint')
        type = 'bigint';
    else
        type = Array.isArray(type) ? 'array' : typeof type;
    const parts = key.split('?');
    const minimumLength = parts[2]?.includes('min') ? Number(parts[2].split('min:')[1]) : 0;
    return { type, optional, key: parts[0], minimumLength, defaultValue: value };
};
const getTokens = (proto) => {
    if (tokenCache.has(proto))
        return tokenCache.get(proto);
    const keys = Object.keys(proto);
    const values = Object.values(proto);
    const tokens = keys.map((k, i) => tokenize(k, values[i]));
    tokenCache.set(proto, tokens);
    return tokens;
};

const encoder = new TextEncoder();
const toType = (data) => {
    if (data instanceof Uint8Array)
        return data;
    if (data instanceof ArrayBuffer)
        return new Uint8Array(data);
    if (typeof data === 'bigint')
        return encoder.encode(data.toString());
    if (typeof data === 'string')
        return encoder.encode(data);
    if (typeof data === 'object')
        return encoder.encode(JSON.stringify(data, jsonStringifyBigInt$1));
    if (typeof data === 'number' || typeof data === 'boolean')
        return encoder.encode(data.toString());
    throw new Error(`unsuported type ${typeof data || data}`);
};
const encode = (proto, input, compress) => {
    const tokens = getTokens(proto);
    const set = [];
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        const data = input[token.key];
        if (!token.optional && data === undefined)
            throw new Error(`missing required property: ${token.key}`);
        if ((token.type === 'array' && token.minimumLength > data?.length) ||
            (token.type === 'object' && token.minimumLength > Object.keys(data).length))
            throw new Error(`minimumLength for ${token.key} is set to ${token.minimumLength} but got ${data.length}`);
        set.push(toType(data !== undefined ? data : token.defaultValue));
    }
    return compress ? pako.deflate(index$2(set)) : index$2(set);
};

var index$1 = (typedArray, prefix) => decodeFrames(typedArray, 0, { canonical: false });

var global$1 = (typeof global !== "undefined" ? global :
  typeof self !== "undefined" ? self :
  typeof window !== "undefined" ? window : {});

const ALPHABET$2 = "0123456789ABCDEF";
Array.from({ length: 256 }, (_, byte) => ALPHABET$2[byte >> 4] + ALPHABET$2[byte & 0xf]);
const LOOKUP = new Uint8Array(256).fill(255);
for (let i = 0; i < 16; i++) {
    const code = ALPHABET$2.charCodeAt(i);
    LOOKUP[code] = i;
    // Initialize lowercase if it's a letter (A=65, a=97, diff=32)
    if (i > 9)
        LOOKUP[code + 32] = i;
}

const ALPHABET$1 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const base64 = base(ALPHABET$1);
base64.decode;
base64.encode;

// TODO: Bignumber....
new TextEncoder();
const textDecoder = new TextDecoder();
const hexAlphabet = '0123456789abcdef';
const hexPairs = Array.from({ length: 256 }, (_, byte) => hexAlphabet[byte >> 4] + hexAlphabet[byte & 0x0f]);
Array.from({ length: 256 }, (_, byte) => byte.toString(2).padStart(8, '0'));
const hexNibbles = new Int8Array(128).fill(-1);
for (let digit = 0; digit < 10; digit++)
    hexNibbles[48 + digit] = digit;
for (let digit = 0; digit < 6; digit++) {
    hexNibbles[65 + digit] = digit + 10;
    hexNibbles[97 + digit] = digit + 10;
}
/**
 * Returns a Uint8Array as String
 * @param uint8Array Uint8Array to encode to String
 * @returns String
 */
const toString$1 = (uint8Array) => textDecoder.decode(uint8Array);
/**
 * hexString -> uint8Array
 * @param string hex encoded string
 * @returns UintArray
 */
const fromHex = (string) => {
    const bytes = new Uint8Array(Math.ceil(string.length / 2));
    for (let i = 0, byteIndex = 0; i < string.length; i += 2, byteIndex++) {
        const high = string.charCodeAt(i);
        const low = i + 1 < string.length ? string.charCodeAt(i + 1) : -1;
        const highNibble = high < hexNibbles.length ? hexNibbles[high] : -1;
        const lowNibble = low < 0 ? 0 : low < hexNibbles.length ? hexNibbles[low] : -1;
        if (highNibble < 0 || lowNibble < 0)
            throw new TypeError('Invalid hexadecimal string');
        bytes[byteIndex] = low < 0 ? highNibble : (highNibble << 4) | lowNibble;
    }
    return bytes;
};
/**
 * uint8Array -> hexString
 * @param bytes number[]
 * @returns hexString
 */
const toHex = (bytes) => {
    let hex = '';
    for (const byte of bytes)
        hex += hexPairs[byte];
    return hex;
};
const toBase58 = (uint8Array) => base58$2.encode(uint8Array);
const fromBase58 = (string) => base58$2.decode(string);
const toBase32 = (uint8Array) => base32$1.encode(uint8Array);
var typedArrayUtils = {
    toString: toString$1};

const { toString } = typedArrayUtils;
const decoder = new TextDecoder();
const decode = (proto, uint8Array, compressed) => {
    if (compressed)
        uint8Array = pako.inflate(uint8Array);
    let deconcated = index$1(uint8Array);
    const output = {};
    const tokens = getTokens(proto);
    if (tokens.length !== deconcated.length)
        console.warn(`length mismatch: expected  ${tokens.length} got ${uint8Array.length}`);
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token.type === 'uint8Array')
            output[token.key] = deconcated[i];
        else if (token.type === 'string')
            output[token.key] = toString(deconcated[i]);
        else if (token.type === 'boolean')
            output[token.key] = decoder.decode(deconcated[i]) === 'true';
        else if (token.type === 'number')
            output[token.key] = Number(decoder.decode(deconcated[i]));
        else if (token.type === 'bigint')
            output[token.key] = BigInt(decoder.decode(deconcated[i]));
        else if (token.type === 'object' || token.type === 'array')
            output[token.key] = JSON.parse(decoder.decode(deconcated[i]), jsonParseBigInt$1);
        if (token.optional) {
            if (!output[token.key] || output[token.key].length === 0)
                delete output[token.key];
        }
        if (!token.optional && output[token.key] === undefined)
            throw new Error(`missing required property: ${token.key}`);
    }
    return output;
};

var index = { encode, decode };

const sharedTextEncoder = new TextEncoder();
const sharedTextDecoder = new TextDecoder();
const jsonStringifyBigInt = (_key, value) => {
    if (typeof value === 'bigint')
        return { $bigint: value.toString() };
    return value;
};
const jsonParseBigInt = (_key, value) => {
    if (typeof value === 'object' && value) {
        const bigintValue = Reflect.get(value, '$bigint');
        if (typeof bigintValue === 'string')
            return BigInt(bigintValue);
    }
    return value;
};
class BasicInterface {
    #encoded;
    #decoded;
    name = '';
    #proto = {};
    _decodeOutput = {};
    _string;
    _hex;
    _bs32;
    _bs58;
    textEncoder = sharedTextEncoder;
    textDecoder = sharedTextDecoder;
    get keys() {
        return [...BasicInterface._getProtoCache(this.#proto).interfaceKeys];
    }
    get encoded() {
        if (!this.#encoded)
            this.#encoded = this.encode();
        return this.#encoded;
    }
    set encoded(value) {
        this.#encoded = value;
        this.clearEncodingCache();
    }
    get decoded() {
        if (this.#decoded === undefined)
            this.#decoded = this.decode();
        return this.#decoded;
    }
    set decoded(value) {
        this.#decoded = value;
    }
    clearDecoded() {
        this.#decoded = undefined;
    }
    clearEncodingCache() {
        this._string = undefined;
        this._hex = undefined;
        this._bs32 = undefined;
        this._bs58 = undefined;
    }
    set proto(value) {
        this.#proto = value;
    }
    get proto() {
        return this.#proto;
    }
    from(value) {
        if (value instanceof Uint8Array)
            this.fromUint8Array(value);
        else if (value instanceof ArrayBuffer)
            this.fromArrayBuffer(value);
        else if (typeof value === 'string' && isHex(value)) {
            this.fromHex(value);
        }
        else if (typeof value === 'string') {
            if (base58$2.isBase58(value)) {
                try {
                    this.fromBs58(value);
                }
                catch {
                    if (base32$1.isBase32(value))
                        this.fromBs32(value);
                    else
                        throw new Error('Invalid base58/base32 input');
                }
            }
            else if (base32$1.isBase32(value))
                this.fromBs32(value);
            else
                this.fromString(value);
        }
        else if (Array.isArray(value))
            this.fromArray(value);
        else if (typeof value === 'object')
            this.create(value);
        return this;
    }
    decode(encoded) {
        encoded = encoded || this.encoded;
        // Example: decode as JSON if possible (override in subclass)
        try {
            return JSON.parse(this.textDecoder.decode(encoded), jsonParseBigInt);
        }
        catch {
            return new Object();
        }
    }
    encode(decoded) {
        decoded = decoded || this.decoded;
        // Example: encode as JSON (override in subclass)
        return this.textEncoder.encode(JSON.stringify(decoded, jsonStringifyBigInt));
    }
    // get Codec(): Codec {}
    create(options) {
        for (const key of this.keys) {
            const value = Reflect.get(options, key);
            if (value) {
                Reflect.set(this, key, value);
            }
        }
    }
    // Cache proto keys/values for reuse
    static _protoCache = new WeakMap();
    static _getProtoCache(proto) {
        let cache = BasicInterface._protoCache.get(proto);
        if (!cache) {
            const keys = Object.keys(proto);
            cache = {
                keys,
                values: Object.values(proto),
                interfaceKeys: keys.map((key) => (key.endsWith('?') ? key.split('?')[0] : key))
            };
            BasicInterface._protoCache.set(proto, cache);
        }
        return cache;
    }
    protoEncode(data) {
        BasicInterface._getProtoCache(this.proto);
        // Use proto.encode directly, but avoid new array allocations inside encode if possible
        return index.encode(this.proto, data, false);
    }
    protoDecode(data) {
        // Use a static output object if possible (not thread-safe, but safe for single-threaded use)
        if (!this._decodeOutput)
            this._decodeOutput = {};
        const result = index.decode(this.proto, data, false);
        // Copy properties to static object to avoid new allocations
        Object.keys(result).forEach((k) => {
            this._decodeOutput[k] = Reflect.get(result, k);
        });
        // Remove any keys not in result
        Object.keys(this._decodeOutput).forEach((k) => {
            if (!(k in result))
                delete this._decodeOutput[k];
        });
        return this._decodeOutput;
    }
    isHex(string) {
        return isHex(string);
    }
    isBase32(string) {
        return base32$1.isBase32(string);
    }
    isBase58(string) {
        return base58$2.isBase58(string);
    }
    fromBs32(encoded) {
        return this.decode(base32$1.decode(encoded));
    }
    fromBs58(encoded) {
        return this.decode(fromBase58(encoded));
    }
    async toArray() {
        return Array.from(this.encoded);
    }
    fromString(string) {
        const array = string.split(',');
        const arrayLike = array.map((string) => Number(string));
        return this.decode(Uint8Array.from(arrayLike));
    }
    fromHex(string) {
        return this.decode(fromHex(string));
    }
    fromArray(array) {
        // Avoid unnecessary copy if already Uint8Array
        if (array instanceof Uint8Array)
            return this.decode(array);
        return this.decode(Uint8Array.from(array));
    }
    fromArrayBuffer(uint8Array) {
        return new Uint8Array(uint8Array).slice();
    }
    fromUint8Array(uint8Array) {
        return uint8Array.slice();
    }
    toUint8Array(format) {
        if (format === 'bs32')
            return toBase32(this.encoded);
        if (format === 'bs58')
            return toBase58(this.encoded);
        if (format === 'hex')
            return toHex(this.encoded);
        if (format === 'utf8')
            return this.encoded.toString();
        if (format === 'uint8Array')
            return this.encoded;
        if (format === 'uint8ArrayString')
            return this.encoded.toString();
        throw new Error(`Unknown format: ${format}`);
    }
    toString() {
        if (!this.encoded)
            this.encode();
        // Use cached string if available
        if (!this._string)
            this._string = Array.prototype.join.call(this.encoded, ',');
        return this._string;
    }
    toHex() {
        if (!this.encoded)
            this.encode();
        if (!this._hex)
            this._hex = toHex(this.encoded);
        return this._hex;
    }
    /**
     * @return {String} encoded
     */
    toBs32() {
        if (!this.encoded)
            this.encode();
        // Use cached bs32 if available
        if (!this._bs32)
            this._bs32 = toBase32(this.encoded);
        return this._bs32;
    }
    /**
     * @return {String} encoded
     */
    toBs58() {
        if (!this.encoded)
            this.encode();
        if (!this._bs58)
            this._bs58 = toBase58(this.encoded);
        return this._bs58;
    }
}

const blockchainCodecs = [
    {
        name: 'leofcoin-block',
        codec: '0x6c62',
        hashAlg: 'dbl-keccak-512'
    },
    {
        name: 'leofcoin-tx',
        codec: '0x6c74',
        hashAlg: 'dbl-keccak-512'
    },
    {
        name: 'leofcoin-itx',
        codec: '0x6c69',
        hashAlg: 'keccak-512'
    },
    {
        name: 'leofcoin-pr',
        codec: '0x6c70',
        hashAlg: 'keccak-256'
    },
    {
        name: 'contract-message',
        codec: '0x63636d',
        hashAlg: 'keccak-256'
    },
    {
        name: 'transaction-message',
        codec: '0x746d',
        hashAlg: 'keccak-256'
    },
    {
        name: 'raw-transaction-message',
        codec: '0x72746d',
        hashAlg: 'keccak-256'
    },
    {
        name: 'block-message',
        codec: '0x626d',
        hashAlg: 'keccak-256'
    },
    {
        name: 'bw-message',
        codec: '0x62776d',
        hashAlg: 'keccak-256'
    },
    {
        name: 'bw-request-message',
        codec: '0x6277726d',
        hashAlg: 'keccak-256'
    },
    {
        name: 'validator-message',
        codec: '0x766d',
        hashAlg: 'keccak-256'
    },
    {
        name: 'last-block-message',
        codec: '0x6c626d',
        hashAlg: 'keccak-256'
    },
    {
        name: 'last-block-request-message',
        codec: '0x6c62726d',
        hashAlg: 'keccak-256'
    },
    {
        name: 'state-message',
        codec: '0x73746d',
        hashAlg: 'keccak-256'
    },
    {
        name: 'publish-message',
        codec: '0x70626d',
        hashAlg: 'keccak-256'
    }
];
const consensusCodecs = [
    {
        name: 'beacon-activation-message',
        codec: '0x62616d',
        hashAlg: 'keccak-256'
    },
    {
        name: 'beacon-commitment-message',
        codec: '0x62636d',
        hashAlg: 'keccak-256'
    },
    {
        name: 'beacon-share-message',
        codec: '0x62736d',
        hashAlg: 'keccak-256'
    },
    {
        name: 'proposal-message',
        codec: '0x70726d',
        hashAlg: 'keccak-256'
    },
    {
        name: 'prevote-message',
        codec: '0x70766d',
        hashAlg: 'keccak-256'
    },
    {
        name: 'precommit-message',
        codec: '0x7063636d',
        hashAlg: 'keccak-256'
    }
];
const internalCodecs = [
    {
        name: 'pubsub-request',
        codec: '0x70737271',
        hashAlg: 'keccak-256'
    },
    {
        name: 'pubsub-response',
        codec: '0x707372',
        hashAlg: 'keccak-256'
    }
];
const socialCodecs = [
    {
        name: 'chat-message',
        codec: '0x70636d',
        hashAlg: 'dbl-keccak-256'
    }
];
const peernetCodecs = [
    {
        name: 'disco-hash',
        codec: '0x30',
        hashAlg: 'dbl-keccak-256'
    },
    {
        name: 'peernet-peer-response',
        codec: '0x707072',
        hashAlg: 'keccak-256'
    },
    {
        name: 'peernet-peer',
        codec: '0x7070',
        hashAlg: 'keccak-256'
    },
    {
        name: 'peernet-dht',
        codec: '0x706468',
        hashAlg: 'keccak-256'
    },
    {
        name: 'peernet-dht-response',
        codec: '0x706472',
        hashAlg: 'keccak-256'
    },
    {
        name: 'peernet-data',
        codec: '0x706461',
        hashAlg: 'keccak-256'
    },
    {
        name: 'peernet-data-response',
        codec: '0x70646172',
        hashAlg: 'keccak-256'
    },
    {
        name: 'peernet-message',
        codec: '0x706d65',
        hashAlg: 'keccak-256'
    },
    {
        name: 'peernet-ps',
        codec: '0x707073',
        hashAlg: 'keccak-256'
    },
    {
        name: 'peernet-response',
        codec: '0x7072',
        hashAlg: 'keccak-256'
    },
    {
        name: 'peernet-request',
        codec: '0x707271',
        hashAlg: 'keccak-256'
    },
    {
        name: 'peernet-file',
        codec: '0x7066',
        hashAlg: 'keccak-256'
    },
    {
        name: 'peernet-file-response',
        codec: '0x706672',
        hashAlg: 'keccak-256'
    }
];
const codecs = [
    ...internalCodecs,
    ...blockchainCodecs,
    ...consensusCodecs,
    ...socialCodecs,
    ...peernetCodecs
];

const registry = {};
const addCodec = (codecInput) => {
    const { hashAlg, codec, name } = codecInput;
    if (!registry[name])
        registry[name] = {
            hashAlg,
            codec: typeof codec === 'string' ? parseInt(codec, 16) : codec
        };
};
for (const codec of codecs) {
    addCodec(codec);
}
const getCodecByName = (name) => registry[name];
const getCodecName = (codec) => {
    return Object.keys(registry).reduce((p, c) => {
        return registry[c].codec === codec ? c : p;
    }, undefined);
};
const getCodec = (name) => {
    if (typeof name === 'number')
        return name;
    return getCodecByName(name).codec;
};
const getHashAlg = (name) => {
    if (typeof name === 'number')
        return getCodecByName(getCodecName(name)).hashAlg;
    return getCodecByName(name).hashAlg;
};
const isCodec = (codec) => {
    return codec.codec !== undefined && !!codec.hashAlg;
};
const validateCodec = (codec) => {
    if (codec.codec === undefined || codec.hashAlg === undefined || codec.name === undefined)
        throw new Error(`invalid codecInput: ${codec}`);
};
const utils = {
    isCodec,
    addCodec,
    getCodec,
    getHashAlg,
    getCodecName,
    validateCodec,
    codecs: registry
};

let Codec$1 = class Codec extends BasicInterface {
    codecBuffer;
    codec;
    hashAlg;
    constructor(buffer) {
        super();
        if (buffer) {
            if (buffer instanceof Uint8Array) {
                const codec = new BinaryReader$1(buffer).readVarUint(false);
                const name = this.getCodecName(codec);
                if (name) {
                    this.name = name;
                    this.encoded = buffer;
                    this.decode(buffer);
                }
                else {
                    this.encode(Number(new TextDecoder().decode(buffer)));
                }
            }
            else if (buffer instanceof ArrayBuffer) {
                const view = new Uint8Array(buffer);
                const codec = new BinaryReader$1(view).readVarUint(false);
                const name = this.getCodecName(codec);
                if (name) {
                    this.name = name;
                    this.decode(view);
                }
                else {
                    this.encode(Number(new TextDecoder().decode(new Uint8Array(buffer))));
                }
            }
            else if (typeof buffer === 'string') {
                if (utils.getCodec(buffer))
                    this.fromName(buffer);
                else if (this.isHex(buffer))
                    this.fromHex(buffer);
                else if (this.isBase32(buffer))
                    this.fromBs32(buffer);
                else if (this.isBase58(buffer))
                    this.fromBs58(buffer);
                else
                    this.fromString(buffer);
            }
            else if (typeof buffer === 'number') {
                if (utils.getCodec(buffer))
                    this.fromCodec(buffer);
            }
        }
    }
    fromEncoded(encoded) {
        const codec = new BinaryReader$1(encoded).readVarUint(false);
        const name = this.getCodecName(codec);
        this.name = name;
        this.encoded = encoded;
        return this.decode(encoded);
    }
    getCodec(name) {
        return utils.getCodec(name);
    }
    getCodecName(codec) {
        const name = utils.getCodecName(codec);
        if (!name)
            throw new Error(`Unknown codec: ${codec}`);
        return name;
    }
    getHashAlg(name) {
        return utils.getHashAlg(name);
    }
    fromCodec(codec) {
        this.name = this.getCodecName(codec);
        this.hashAlg = this.getHashAlg(this.name);
        this.codec = this.getCodec(this.name);
        this.codecBuffer = new BinaryWriter(varUintLength$1(this.codec)).writeVarUint(this.codec).finish();
        this.decoded = {
            name: this.name,
            hashAlg: this.hashAlg,
            codec: this.codec,
            codecBuffer: this.codecBuffer
        };
    }
    fromName(name) {
        const codec = this.getCodec(name);
        this.name = name;
        this.codec = codec;
        this.hashAlg = this.getHashAlg(name);
        this.codecBuffer = new BinaryWriter(varUintLength$1(this.codec)).writeVarUint(this.codec).finish();
        this.decoded = {
            name: this.name,
            hashAlg: this.hashAlg,
            codec: this.codec,
            codecBuffer: this.codecBuffer
        };
    }
    decode(encoded) {
        encoded = encoded || this.encoded;
        const codec = new BinaryReader$1(encoded).readVarUint(false);
        this.fromCodec(codec);
        return this.decoded;
    }
    encode(codec) {
        codec = codec || this.codec;
        this.encoded = new BinaryWriter(varUintLength$1(codec)).writeVarUint(codec).finish();
        return this.encoded;
    }
};

/******************************************************************************
Copyright (c) Microsoft Corporation.

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY
AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
PERFORMANCE OF THIS SOFTWARE.
***************************************************************************** */
/* global Reflect, Promise, SuppressedError, Symbol, Iterator */


function __awaiter(thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, [])).next());
    });
}

typeof SuppressedError === "function" ? SuppressedError : function (error, suppressed, message) {
    var e = new Error(message);
    return e.name = "SuppressedError", e.error = error, e.suppressed = suppressed, e;
};

class Mutex {
    constructor() {
        this.mutex = Promise.resolve();
    }
    lock() {
        let begin = () => { };
        this.mutex = this.mutex.then(() => new Promise(begin));
        return new Promise((res) => {
            begin = res;
        });
    }
    dispatch(fn) {
        return __awaiter(this, void 0, void 0, function* () {
            const unlock = yield this.lock();
            try {
                return yield Promise.resolve(fn());
            }
            finally {
                unlock();
            }
        });
    }
}

var _a;
function getGlobal() {
    if (typeof globalThis !== "undefined")
        return globalThis;
    if (typeof self !== "undefined")
        return self;
    if (typeof window !== "undefined")
        return window;
    return global$1;
}
const globalObject = getGlobal();
const nodeBuffer = (_a = globalObject.Buffer) !== null && _a !== void 0 ? _a : null;
const textEncoder = globalObject.TextEncoder
    ? new globalObject.TextEncoder()
    : null;
function hexCharCodesToInt(a, b) {
    return ((((a & 0xf) + ((a >> 6) | ((a >> 3) & 0x8))) << 4) |
        ((b & 0xf) + ((b >> 6) | ((b >> 3) & 0x8))));
}
function writeHexToUInt8(buf, str) {
    const size = str.length >> 1;
    for (let i = 0; i < size; i++) {
        const index = i << 1;
        buf[i] = hexCharCodesToInt(str.charCodeAt(index), str.charCodeAt(index + 1));
    }
}
function hexStringEqualsUInt8(str, buf) {
    if (str.length !== buf.length * 2) {
        return false;
    }
    for (let i = 0; i < buf.length; i++) {
        const strIndex = i << 1;
        if (buf[i] !==
            hexCharCodesToInt(str.charCodeAt(strIndex), str.charCodeAt(strIndex + 1))) {
            return false;
        }
    }
    return true;
}
const alpha = "a".charCodeAt(0) - 10;
const digit = "0".charCodeAt(0);
function getDigestHex(tmpBuffer, input, hashLength) {
    let p = 0;
    for (let i = 0; i < hashLength; i++) {
        let nibble = input[i] >>> 4;
        tmpBuffer[p++] = nibble > 9 ? nibble + alpha : nibble + digit;
        nibble = input[i] & 0xf;
        tmpBuffer[p++] = nibble > 9 ? nibble + alpha : nibble + digit;
    }
    return String.fromCharCode.apply(null, tmpBuffer);
}
const getUInt8Buffer = nodeBuffer !== null
    ? (data) => {
        if (typeof data === "string") {
            const buf = nodeBuffer.from(data, "utf8");
            return new Uint8Array(buf.buffer, buf.byteOffset, buf.length);
        }
        if (nodeBuffer.isBuffer(data)) {
            return new Uint8Array(data.buffer, data.byteOffset, data.length);
        }
        if (ArrayBuffer.isView(data)) {
            return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        }
        throw new Error("Invalid data type!");
    }
    : (data) => {
        if (typeof data === "string") {
            return textEncoder.encode(data);
        }
        if (ArrayBuffer.isView(data)) {
            return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        }
        throw new Error("Invalid data type!");
    };
const base64Chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const base64Lookup = new Uint8Array(256);
for (let i = 0; i < base64Chars.length; i++) {
    base64Lookup[base64Chars.charCodeAt(i)] = i;
}
function getDecodeBase64Length(data) {
    let bufferLength = Math.floor(data.length * 0.75);
    const len = data.length;
    if (data[len - 1] === "=") {
        bufferLength -= 1;
        if (data[len - 2] === "=") {
            bufferLength -= 1;
        }
    }
    return bufferLength;
}
function decodeBase64(data) {
    const bufferLength = getDecodeBase64Length(data);
    const len = data.length;
    const bytes = new Uint8Array(bufferLength);
    let p = 0;
    for (let i = 0; i < len; i += 4) {
        const encoded1 = base64Lookup[data.charCodeAt(i)];
        const encoded2 = base64Lookup[data.charCodeAt(i + 1)];
        const encoded3 = base64Lookup[data.charCodeAt(i + 2)];
        const encoded4 = base64Lookup[data.charCodeAt(i + 3)];
        bytes[p] = (encoded1 << 2) | (encoded2 >> 4);
        p += 1;
        bytes[p] = ((encoded2 & 15) << 4) | (encoded3 >> 2);
        p += 1;
        bytes[p] = ((encoded3 & 3) << 6) | (encoded4 & 63);
        p += 1;
    }
    return bytes;
}

const MAX_HEAP = 16 * 1024;
const WASM_FUNC_HASH_LENGTH = 4;
const wasmMutex = new Mutex();
const wasmModuleCache = new Map();
function WASMInterface(binary, hashLength) {
    return __awaiter(this, void 0, void 0, function* () {
        let wasmInstance = null;
        let memoryView = null;
        let initialized = false;
        if (typeof WebAssembly === "undefined") {
            throw new Error("WebAssembly is not supported in this environment!");
        }
        const writeMemory = (data, offset = 0) => {
            memoryView.set(data, offset);
        };
        const getMemory = () => memoryView;
        const getExports = () => wasmInstance.exports;
        const setMemorySize = (totalSize) => {
            wasmInstance.exports.Hash_SetMemorySize(totalSize);
            const arrayOffset = wasmInstance.exports.Hash_GetBuffer();
            const memoryBuffer = wasmInstance.exports.memory.buffer;
            memoryView = new Uint8Array(memoryBuffer, arrayOffset, totalSize);
        };
        const getStateSize = () => {
            const view = new DataView(wasmInstance.exports.memory.buffer);
            const stateSize = view.getUint32(wasmInstance.exports.STATE_SIZE, true);
            return stateSize;
        };
        const loadWASMPromise = wasmMutex.dispatch(() => __awaiter(this, void 0, void 0, function* () {
            if (!wasmModuleCache.has(binary.name)) {
                const asm = decodeBase64(binary.data);
                // decodeBase64 allocates a complete, non-shared ArrayBuffer.
                const promise = WebAssembly.compile(asm.buffer);
                wasmModuleCache.set(binary.name, promise);
            }
            const module = yield wasmModuleCache.get(binary.name);
            wasmInstance = yield WebAssembly.instantiate(module, {
            // env: {
            //   emscripten_memcpy_big: (dest, src, num) => {
            //     const memoryBuffer = wasmInstance.exports.memory.buffer;
            //     const memView = new Uint8Array(memoryBuffer, 0);
            //     memView.set(memView.subarray(src, src + num), dest);
            //   },
            //   print_memory: (offset, len) => {
            //     const memoryBuffer = wasmInstance.exports.memory.buffer;
            //     const memView = new Uint8Array(memoryBuffer, 0);
            //     console.log('print_int32', memView.subarray(offset, offset + len));
            //   },
            // },
            });
            // wasmInstance.exports._start();
        }));
        const setupInterface = () => __awaiter(this, void 0, void 0, function* () {
            if (!wasmInstance) {
                yield loadWASMPromise;
            }
            const arrayOffset = wasmInstance.exports.Hash_GetBuffer();
            const memoryBuffer = wasmInstance.exports.memory.buffer;
            memoryView = new Uint8Array(memoryBuffer, arrayOffset, MAX_HEAP);
        });
        const init = (bits = null) => {
            initialized = true;
            wasmInstance.exports.Hash_Init(bits);
        };
        const updateUInt8Array = (data) => {
            let read = 0;
            while (read < data.length) {
                const chunk = data.subarray(read, read + MAX_HEAP);
                read += chunk.length;
                memoryView.set(chunk);
                wasmInstance.exports.Hash_Update(chunk.length);
            }
        };
        const update = (data) => {
            if (!initialized) {
                throw new Error("update() called before init()");
            }
            const Uint8Buffer = getUInt8Buffer(data);
            updateUInt8Array(Uint8Buffer);
        };
        const digestChars = new Uint8Array(hashLength * 2);
        const digest = (outputType, padding = null) => {
            if (!initialized) {
                throw new Error("digest() called before init()");
            }
            initialized = false;
            wasmInstance.exports.Hash_Final(padding);
            if (outputType === "binary") {
                // the data is copied to allow GC of the original memory object
                return memoryView.slice(0, hashLength);
            }
            return getDigestHex(digestChars, memoryView, hashLength);
        };
        const save = () => {
            if (!initialized) {
                throw new Error("save() can only be called after init() and before digest()");
            }
            const stateOffset = wasmInstance.exports.Hash_GetState();
            const stateLength = getStateSize();
            const memoryBuffer = wasmInstance.exports.memory.buffer;
            const internalState = new Uint8Array(memoryBuffer, stateOffset, stateLength);
            // prefix is 4 bytes from SHA1 hash of the WASM binary
            // it is used to detect incompatible internal states between different versions of hash-wasm
            const prefixedState = new Uint8Array(WASM_FUNC_HASH_LENGTH + stateLength);
            writeHexToUInt8(prefixedState, binary.hash);
            prefixedState.set(internalState, WASM_FUNC_HASH_LENGTH);
            return prefixedState;
        };
        const load = (state) => {
            if (!(state instanceof Uint8Array)) {
                throw new Error("load() expects an Uint8Array generated by save()");
            }
            const stateOffset = wasmInstance.exports.Hash_GetState();
            const stateLength = getStateSize();
            const overallLength = WASM_FUNC_HASH_LENGTH + stateLength;
            const memoryBuffer = wasmInstance.exports.memory.buffer;
            if (state.length !== overallLength) {
                throw new Error(`Bad state length (expected ${overallLength} bytes, got ${state.length})`);
            }
            if (!hexStringEqualsUInt8(binary.hash, state.subarray(0, WASM_FUNC_HASH_LENGTH))) {
                throw new Error("This state was written by an incompatible hash implementation");
            }
            const internalState = state.subarray(WASM_FUNC_HASH_LENGTH);
            new Uint8Array(memoryBuffer, stateOffset, stateLength).set(internalState);
            initialized = true;
        };
        const isDataShort = (data) => {
            if (typeof data === "string") {
                // worst case is 4 bytes / char
                return data.length < MAX_HEAP / 4;
            }
            return data.byteLength < MAX_HEAP;
        };
        let canSimplify = isDataShort;
        switch (binary.name) {
            case "argon2":
            case "scrypt":
                canSimplify = () => true;
                break;
            case "blake2b":
            case "blake2s":
                // if there is a key at blake2 then cannot simplify
                canSimplify = (data, initParam) => initParam <= 512 && isDataShort(data);
                break;
            case "blake3":
                // if there is a key at blake3 then cannot simplify
                canSimplify = (data, initParam) => initParam === 0 && isDataShort(data);
                break;
            case "xxhash64": // cannot simplify
            case "xxhash3":
            case "xxhash128":
            case "crc64":
                canSimplify = () => false;
                break;
        }
        // shorthand for (init + update + digest) for better performance
        const calculate = (data, initParam = null, digestParam = null) => {
            if (!canSimplify(data, initParam)) {
                init(initParam);
                update(data);
                return digest("hex", digestParam);
            }
            const buffer = getUInt8Buffer(data);
            memoryView.set(buffer);
            wasmInstance.exports.Hash_Calculate(buffer.length, initParam, digestParam);
            return getDigestHex(digestChars, memoryView, hashLength);
        };
        yield setupInterface();
        return {
            getMemory,
            writeMemory,
            getExports,
            setMemorySize,
            init,
            update,
            digest,
            save,
            load,
            calculate,
            hashLength,
        };
    });
}

new Mutex();

new Mutex();

new Mutex();

new Mutex();

new Mutex();

new Mutex();

new Mutex();

new Mutex();

var name$c = "sha1";
var data$c = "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";
var hash$c = "a5f2c72b";
var wasmJson$c = {
	name: name$c,
	data: data$c,
	hash: hash$c
};

new Mutex();
/**
 * Creates a new SHA-1 hash instance
 */
function createSHA1() {
    return WASMInterface(wasmJson$c, 20).then((wasm) => {
        wasm.init();
        const obj = {
            init: () => {
                wasm.init();
                return obj;
            },
            update: (data) => {
                wasm.update(data);
                return obj;
            },
            // biome-ignore lint/suspicious/noExplicitAny: Conflict with IHasher type
            digest: (outputType) => wasm.digest(outputType),
            save: () => wasm.save(),
            load: (data) => {
                wasm.load(data);
                return obj;
            },
            blockSize: 64,
            digestSize: 20,
        };
        return obj;
    });
}

new Mutex();

new Mutex();

var name$a = "sha256";
var data$a = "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";
var hash$a = "8ed695a3";
var wasmJson$a = {
	name: name$a,
	data: data$a,
	hash: hash$a
};

new Mutex();
/**
 * Creates a new SHA-2 (SHA-224) hash instance
 */
function createSHA224() {
    return WASMInterface(wasmJson$a, 28).then((wasm) => {
        wasm.init(224);
        const obj = {
            init: () => {
                wasm.init(224);
                return obj;
            },
            update: (data) => {
                wasm.update(data);
                return obj;
            },
            // biome-ignore lint/suspicious/noExplicitAny: Conflict with IHasher type
            digest: (outputType) => wasm.digest(outputType),
            save: () => wasm.save(),
            load: (data) => {
                wasm.load(data);
                return obj;
            },
            blockSize: 64,
            digestSize: 28,
        };
        return obj;
    });
}

new Mutex();
/**
 * Creates a new SHA-2 (SHA-256) hash instance
 */
function createSHA256() {
    return WASMInterface(wasmJson$a, 32).then((wasm) => {
        wasm.init(256);
        const obj = {
            init: () => {
                wasm.init(256);
                return obj;
            },
            update: (data) => {
                wasm.update(data);
                return obj;
            },
            // biome-ignore lint/suspicious/noExplicitAny: Conflict with IHasher type
            digest: (outputType) => wasm.digest(outputType),
            save: () => wasm.save(),
            load: (data) => {
                wasm.load(data);
                return obj;
            },
            blockSize: 64,
            digestSize: 32,
        };
        return obj;
    });
}

var name$9 = "sha512";
var data$9 = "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";
var hash$9 = "922e1bd0";
var wasmJson$9 = {
	name: name$9,
	data: data$9,
	hash: hash$9
};

new Mutex();
/**
 * Creates a new SHA-2 (SHA-384) hash instance
 */
function createSHA384() {
    return WASMInterface(wasmJson$9, 48).then((wasm) => {
        wasm.init(384);
        const obj = {
            init: () => {
                wasm.init(384);
                return obj;
            },
            update: (data) => {
                wasm.update(data);
                return obj;
            },
            // biome-ignore lint/suspicious/noExplicitAny: Conflict with IHasher type
            digest: (outputType) => wasm.digest(outputType),
            save: () => wasm.save(),
            load: (data) => {
                wasm.load(data);
                return obj;
            },
            blockSize: 128,
            digestSize: 48,
        };
        return obj;
    });
}

new Mutex();
/**
 * Creates a new SHA-2 (SHA-512) hash instance
 */
function createSHA512() {
    return WASMInterface(wasmJson$9, 64).then((wasm) => {
        wasm.init(512);
        const obj = {
            init: () => {
                wasm.init(512);
                return obj;
            },
            update: (data) => {
                wasm.update(data);
                return obj;
            },
            // biome-ignore lint/suspicious/noExplicitAny: Conflict with IHasher type
            digest: (outputType) => wasm.digest(outputType),
            save: () => wasm.save(),
            load: (data) => {
                wasm.load(data);
                return obj;
            },
            blockSize: 128,
            digestSize: 64,
        };
        return obj;
    });
}

new Mutex();

new Mutex();

new Mutex();

new Mutex();

new Mutex();

new Mutex();

new Mutex();

const createHasher = (hashVariant) => {
    switch (hashVariant) {
        case 1:
            return createSHA1();
        case 224:
            return createSHA224();
        case 256:
            return createSHA256();
        case 384:
            return createSHA384();
        case 512:
            return createSHA512();
        default:
            throw new Error(`unsupported hash variant: ${hashVariant}`);
    }
};
const digestBuffer = async (hashVariant, buffer) => {
    const view = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    const hasher = await createHasher(hashVariant);
    hasher.init();
    hasher.update(view);
    const digest = hasher.digest('binary');
    return digest instanceof Uint8Array ? digest : new Uint8Array(digest);
};
const hashHeader = (buffer) => {
    if (!(buffer instanceof Uint8Array))
        throw new TypeError('CodecHash only supports Uint8Array input');
    const reader = new BinaryReader$1(buffer);
    const codec = reader.readVarUint();
    const name = utils.getCodecName(codec);
    if (!name)
        throw new Error('unknown hash codec');
    const size = reader.readVarUint();
    if (size !== reader.remaining)
        throw new Error('hash length inconsistent');
    return { name, size, offset: reader.position };
};
const hasHashHeader = (buffer) => {
    const reader = new BinaryReader$1(buffer);
    try {
        // Recognition is deliberately separate from strict parsing: a padded known
        // codec must reach decode() and fail, not silently become raw content.
        return Boolean(utils.getCodecName(reader.readVarUint(false)));
    }
    catch (error) {
        if (!(error instanceof RangeError))
            throw error;
        return false;
    }
};
class CodecHash extends BasicInterface {
    codec;
    discoCodec;
    size;
    digest;
    codecs = {};
    constructor(options = { name: 'disco-hash', codecs: {} }) {
        super();
        if (options?.name)
            this.name = options.name;
        else
            this.name = 'disco-hash';
        this.codecs = options?.codecs ?? {};
    }
    async init(uint8Array) {
        if (uint8Array) {
            if (!(uint8Array instanceof Uint8Array)) {
                throw new Error('CodecHash only supports Uint8Array input');
            }
            if (hasHashHeader(uint8Array)) {
                this.decode(uint8Array);
            }
            else {
                await this.encode(uint8Array);
            }
        }
        return this;
    }
    #clearEncodingCache() {
        this.clearEncodingCache();
    }
    get prefix() {
        const length = this.length;
        const uint8Array = new Uint8Array(length.length + this.discoCodec.codecBuffer.length);
        uint8Array.set(this.discoCodec.codecBuffer);
        uint8Array.set(length, this.discoCodec.codecBuffer.length);
        return uint8Array;
    }
    get length() {
        return new BinaryWriter(varUintLength$1(this.size)).writeVarUint(this.size).finish();
    }
    get buffer() {
        return this.encoded;
    }
    get hash() {
        return this.encoded;
    }
    async encode(buffer, name) {
        if (!this.name && name)
            this.name = name;
        if (!buffer)
            throw new Error('buffer is required for encoding');
        this.discoCodec = new Codec$1(this.name);
        let hashAlg = this.discoCodec.hashAlg;
        const hashVariant = Number(hashAlg.split('-')[hashAlg.split('-').length - 1]);
        if (hashAlg.includes('dbl')) {
            hashAlg = hashAlg.replace('dbl-', '');
            buffer = await digestBuffer(hashVariant, buffer);
        }
        this.digest = await digestBuffer(hashVariant, buffer);
        this.size = this.digest.length;
        this.codec = this.discoCodec.encode();
        this.codec = this.discoCodec.codecBuffer;
        const uint8Array = new Uint8Array(this.digest.length + this.prefix.length);
        uint8Array.set(this.prefix);
        uint8Array.set(this.digest, this.prefix.length);
        this.#clearEncodingCache();
        this.clearDecoded();
        this.encoded = uint8Array;
        return this.encoded;
    }
    async validate(buffer) {
        if (!(buffer instanceof Uint8Array)) {
            throw new Error('CodecHash only supports Uint8Array input');
        }
        await this.init(buffer);
    }
    decode(buffer) {
        buffer = buffer ?? this.encoded;
        // Validate completely before changing this instance, including cached encodings.
        const header = hashHeader(buffer);
        const codec = new Codec$1(header.name);
        const digest = new Uint8Array(buffer.subarray(header.offset));
        this.#clearEncodingCache();
        this.encoded = buffer;
        this.discoCodec = codec;
        this.codec = codec.codecBuffer;
        this.name = header.name;
        this.size = header.size;
        this.digest = digest;
        const decoded = {
            codec: this.codec,
            name: this.name,
            size: this.size,
            length: this.length,
            digest: this.digest
        };
        this.decoded = decoded;
        return decoded;
    }
}

let FormatInterface$1 = class FormatInterface extends BasicInterface {
    hashFormat = 'bs32';
    #hash;
    #encoded;
    get encoded() {
        return this.#encoded || this.encode();
    }
    set encoded(value) {
        this.#encoded = value;
        this.clearEncodingCache();
    }
    init(value) {
        if (value === undefined)
            return this;
        if (value instanceof FormatInterface && value?.name === this.name) {
            return value;
        }
        this.from(value);
        return this;
    }
    hasCodec() {
        if (!this.encoded)
            return false;
        const codec = new Codec$1(this.encoded);
        if (codec.name)
            return true;
        return false;
    }
    decode(encoded) {
        encoded = encoded || this.encoded;
        const codec = new Codec$1(encoded);
        if (codec.codecBuffer) {
            encoded = encoded.slice(codec.codecBuffer.length);
            this.name = codec.name;
            this.decoded = this.protoDecode(encoded);
            // try {
            //   this.decoded = JSON.parse(this.decoded)
            // } catch {
            // }
        }
        else {
            throw new Error(`no codec found`);
        }
        return this.decoded;
    }
    encode(decoded) {
        let encoded;
        decoded = decoded || this.decoded;
        const codec = new Codec$1(this.name);
        if (decoded instanceof Uint8Array)
            encoded = decoded;
        else
            encoded = this.protoEncode(decoded);
        if (codec.codecBuffer) {
            const uint8Array = new Uint8Array(encoded.length + codec.codecBuffer.length);
            uint8Array.set(codec.codecBuffer);
            uint8Array.set(encoded, codec.codecBuffer.length);
            this.encoded = uint8Array;
        }
        else {
            throw new Error(`invalid codec`);
        }
        return this.encoded;
    }
    /**
     * @param {Buffer|String|Object} buffer - data - The data needed to create the desired message
     * @param {Object} proto - {protoObject}
     * @param {Object} options - {hashFormat, name}
     */
    constructor(buffer, proto, options) {
        super();
        this.proto = proto;
        this.hashFormat = options?.hashFormat ? options.hashFormat : 'bs32';
        if (options?.name)
            this.name = options.name;
        this.init(buffer);
    }
    get format() {
        const upper = this.hashFormat.charAt(0).toUpperCase();
        return `${upper}${this.hashFormat.substring(1, this.hashFormat.length)}`;
    }
    /**
     * Extract content bytes without codec prefix
     */
    get contentBytes() {
        if (!this.encoded)
            return new Uint8Array(0);
        const codec = new Codec$1(this.encoded);
        if (codec.codecBuffer) {
            return this.encoded.slice(codec.codecBuffer.length);
        }
        return this.encoded;
    }
    beforeHashing(decoded) {
        // Avoid copying if not needed
        if (decoded && Object.prototype.hasOwnProperty.call(decoded, 'hash')) {
            // Only copy if hash is present
            const rest = { ...decoded };
            delete rest.hash;
            return rest;
        }
        return decoded;
    }
    /**
     * @return {PeernetHash}
     */
    get peernetHash() {
        // Optimize: if decoded has no hash property, contentBytes are already correct
        // Since protoEncode is deterministic (varint-based), we can use them directly
        if (this.encoded &&
            this.decoded &&
            !Object.prototype.hasOwnProperty.call(this.decoded, 'hash')) {
            // @ts-ignore
            const hash = new CodecHash({ name: this.name });
            // These are explicitly raw message bytes, even if they resemble a hash header.
            return hash.encode(this.contentBytes).then(() => hash);
        }
        // Fallback: must re-encode without hash property
        const decoded = this.beforeHashing({ ...this.decoded });
        // @ts-ignore
        const hash = new CodecHash({ name: this.name });
        return hash.encode(this.protoEncode(decoded)).then(() => hash);
    }
    /**
     * @return {peernetHash}
     */
    async hash() {
        if (this.#hash)
            return this.#hash;
        const hash = await this.peernetHash;
        const upper = this.hashFormat.charAt(0).toUpperCase();
        const formatter = Reflect.get(hash, `to${upper}${this.hashFormat.substring(1)}`);
        if (typeof formatter !== 'function') {
            throw new Error(`Unsupported hash format: ${this.hashFormat}`);
        }
        const result = formatter.call(hash);
        if (typeof result !== 'string')
            throw new TypeError('Hash formatter must return a string');
        this.#hash = result;
        return this.#hash;
    }
    fromUint8Array(buffer) {
        this.encoded = buffer;
        return this.hasCodec()
            ? this.decode()
            : this.create(JSON.parse(this.textDecoder.decode(this.encoded), jsonParseBigInt));
    }
    fromArrayBuffer(buffer) {
        this.encoded = new Uint8Array(buffer);
        return this.hasCodec()
            ? this.decode()
            : this.create(JSON.parse(this.textDecoder.decode(this.encoded), jsonParseBigInt));
    }
    /**
     * @param {Object} data
     */
    create(data) {
        const decoded = {};
        const hash = Reflect.get(data, 'hash');
        if (typeof hash === 'string')
            this.#hash = hash;
        if (this.keys?.length > 0) {
            for (const key of this.keys) {
                decoded[key] = Reflect.get(data, key);
            }
            this.decoded = decoded;
            // return this.encode(decoded)
        }
    }
};

/**
 * Interface for defining codec formats
 */
const FormatInterface = FormatInterface$1;
/**
 * Codec utility class
 */
const Codec = Codec$1;

const schemas = new WeakMap();
const kindOf = (value) => value === undefined ? 'any'
    : value instanceof Uint8Array ? 'bytes' : Array.isArray(value) ? 'array' : typeof value;
function schemaFor(proto) {
    const cached = schemas.get(proto);
    if (cached)
        return cached;
    const keys = Object.keys(proto);
    const schema = {
        fields: keys.map(key => ({
            key, name: key.endsWith('?') ? key.slice(0, -1) : key, kind: kindOf(proto[key])
        })),
        prefixes: new Map()
    };
    // Only immutable declarations can safely reuse keys, types and codec framing.
    // Caller-defined mutable schemas remain supported and are recompiled per operation.
    if (Object.isFrozen(proto) && keys.every(key => 'value' in Object.getOwnPropertyDescriptor(proto, key)))
        schemas.set(proto, schema);
    return schema;
}
function codecPrefix(schema, name) {
    let prefix = schema.prefixes.get(name);
    if (!prefix) {
        const codec = new Codec(name);
        if (!codec.codecBuffer)
            throw new Error('invalid codec');
        prefix = new Uint8Array(codec.codecBuffer);
        schema.prefixes.set(name, prefix);
    }
    return prefix;
}
/** Codec prefix + versioned binary tuple, in declared schema order. No proto-array JSON. */
class BinaryFormat extends FormatInterface {
    field(key, value, kind) {
        if (value === undefined)
            return value;
        kind ??= kindOf(this.proto[key]);
        if (kind === 'any')
            return value;
        if (kind === 'bigint') {
            if (typeof value === 'number' && !Number.isSafeInteger(value))
                throw new TypeError('Unsafe integer message field');
            if (!['number', 'string', 'bigint'].includes(typeof value))
                throw new TypeError('Invalid BigInt message field');
            return BigInt(value);
        }
        if (kind === 'bytes') {
            if (!(value instanceof Uint8Array))
                throw new TypeError('Message byte field must be Uint8Array');
        }
        else if (kind === 'array') {
            if (!Array.isArray(value))
                throw new TypeError('Message array field must be an array');
        }
        else if (typeof value !== kind || value === null)
            throw new TypeError('Message field type mismatch');
        return value;
    }
    create(value) {
        const { fields } = schemaFor(this.proto);
        // Content hashes are derived, never trusted from a caller-supplied cache field.
        this.decoded = Object.fromEntries(fields.map(field => {
            const input = value?.[field.name];
            return [field.name, field.kind === 'bigint' ? this.field(field.key, input, field.kind) : input];
        }));
    }
    tuple(value, fields) {
        const tuple = new Array(fields.length);
        for (let index = 0; index < fields.length; index++) {
            const field = fields[index];
            tuple[index] = this.field(field.key, value[field.name], field.kind);
        }
        return tuple;
    }
    protoEncode(value) {
        return encodeValue$1(this.tuple(value, schemaFor(this.proto).fields));
    }
    encode(value) {
        value = value || this.decoded;
        const schema = schemaFor(this.proto);
        const prefix = codecPrefix(schema, this.name);
        if (value instanceof Uint8Array) {
            // Preserve the base interface's already-encoded-content path.
            const output = new Uint8Array(prefix.length + value.length);
            output.set(prefix);
            output.set(value, prefix.length);
            this.encoded = output;
        }
        else {
            this.encoded = encodeValueWithPrefix$1(this.tuple(value, schema.fields), prefix);
        }
        return this.encoded;
    }
    protoDecode(bytes) {
        const values = decodeValue$1(bytes);
        const { fields } = schemaFor(this.proto);
        if (!Array.isArray(values) || values.length !== fields.length)
            throw new TypeError('Binary message schema mismatch');
        return Object.fromEntries(fields.map((field, index) => {
            const value = this.field(field.key, values[index], field.kind);
            if (typeof value !== typeof values[index])
                throw new TypeError('Non-canonical message field type');
            return [field.name, value];
        }));
    }
    decode(bytes) {
        bytes ??= this.encoded;
        if (!(bytes instanceof Uint8Array))
            throw new TypeError('Message payload must be Uint8Array');
        const codec = new Codec(bytes);
        if (codec.name !== this.name)
            throw new TypeError('Wrong binary message codec');
        // Parse the codec once and borrow its content view; decoded byte fields still own copies.
        this.decoded = this.protoDecode(bytes.subarray(codec.codecBuffer.length));
        return this.decoded;
    }
    fromUint8Array(bytes) { this.encoded = bytes; return this.decode(bytes); }
    fromArrayBuffer(buffer) { return this.fromUint8Array(new Uint8Array(buffer)); }
}

defineSchema({
    address: String(),
    reward: BigInt(0)
});

defineSchema({
    epoch: BigInt(0),
    configDigest: String(),
    from: String(),
    signature: String()
});

defineSchema({
    epoch: BigInt(0),
    threshold: BigInt(0),
    participant: BigInt(0),
    from: String(),
    commitments: Array(),
    signature: String()
});

defineSchema({
    epoch: BigInt(0),
    round: BigInt(0),
    participant: BigInt(0),
    from: String(),
    signatureShare: String(),
    signature: String()
});

defineSchema({
    up: Number(),
    down: Number()
});

defineSchema({});

var proto = defineSchema({
    creator: String(),
    contract: new Uint8Array(),
    constructorParameters: Array()
});

class ContractMessage extends BinaryFormat {
    get messageName() {
        return 'ContractMessage';
    }
    constructor(buffer) {
        if (buffer instanceof ContractMessage)
            return buffer;
        if (buffer && typeof buffer === 'object' && !(buffer instanceof Uint8Array) && typeof buffer.contract === 'string')
            buffer = { ...buffer, contract: new TextEncoder().encode(buffer.contract) };
        super(buffer, proto, { name: 'contract-message' });
    }
}

defineSchema({
    hash: String(),
    index: BigInt(0)
});

defineSchema({});

defineSchema({
    timestamp: Number(),
    from: String(),
    to: String(),
    method: String(),
    params: Array(),
    signature: String(),
    'nonce?': Number(),
    'dependsOn?': Array(),
    'priority?': Boolean()
});

defineSchema({
    timestamp: Number(),
    from: String(),
    to: String(),
    method: String(),
    params: Array(),
    'nonce?': Number()
});

defineSchema({
    lastblock: Object(),
    values: Object()
});

defineSchema({
    blockHash: String(),
    index: BigInt(0),
    round: BigInt(0),
    from: String(),
    signature: String()
});

defineSchema({
    blockHash: String(),
    index: BigInt(0),
    round: BigInt(0),
    from: String(),
    signature: String()
});

defineSchema({
    blockHash: String(),
    index: BigInt(0),
    round: BigInt(0),
    from: String(),
    signature: String()
});

var contractFactory = "237,198,141,3,76,70,67,1,9,3,7,53,89,84,113,120,104,117,50,120,88,65,117,69,66,74,74,89,114,67,68,118,111,89,110,51,102,88,105,53,103,118,70,97,112,102,57,77,103,118,107,109,53,53,89,74,98,78,76,68,89,82,65,72,80,8,213,51,99,108,97,115,115,32,77,101,116,97,123,35,99,114,101,97,116,111,114,59,35,99,114,101,97,116,101,100,65,116,59,99,111,110,115,116,114,117,99,116,111,114,40,115,116,97,116,101,41,123,115,116,97,116,101,63,40,116,104,105,115,46,35,99,114,101,97,116,111,114,61,115,116,97,116,101,46,99,114,101,97,116,111,114,44,116,104,105,115,46,35,99,114,101,97,116,101,100,65,116,61,115,116,97,116,101,46,99,114,101,97,116,101,100,65,116,41,58,40,116,104,105,115,46,35,99,114,101,97,116,111,114,61,109,115,103,46,115,101,110,100,101,114,44,116,104,105,115,46,35,99,114,101,97,116,101,100,65,116,61,66,105,103,73,110,116,40,68,97,116,101,46,110,111,119,40,41,41,41,125,103,101,116,32,115,116,97,116,101,40,41,123,114,101,116,117,114,110,123,99,114,101,97,116,111,114,58,116,104,105,115,46,35,99,114,101,97,116,111,114,44,99,114,101,97,116,101,100,65,116,58,116,104,105,115,46,35,99,114,101,97,116,101,100,65,116,125,125,103,101,116,32,99,114,101,97,116,111,114,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,99,114,101,97,116,111,114,125,103,101,116,32,99,114,101,97,116,101,100,65,116,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,99,114,101,97,116,101,100,65,116,125,125,99,108,97,115,115,32,80,117,98,108,105,99,86,111,116,105,110,103,32,101,120,116,101,110,100,115,32,77,101,116,97,123,35,118,111,116,101,115,59,35,118,111,116,105,110,103,68,105,115,97,98,108,101,100,59,35,118,111,116,105,110,103,68,117,114,97,116,105,111,110,61,49,55,50,56,101,53,59,35,118,111,116,101,78,111,110,99,101,59,99,111,110,115,116,114,117,99,116,111,114,40,115,116,97,116,101,41,123,115,117,112,101,114,40,115,116,97,116,101,41,44,115,116,97,116,101,63,40,116,104,105,115,46,35,118,111,116,101,115,61,115,116,97,116,101,46,118,111,116,101,115,44,116,104,105,115,46,35,118,111,116,105,110,103,68,105,115,97,98,108,101,100,61,115,116,97,116,101,46,118,111,116,105,110,103,68,105,115,97,98,108,101,100,44,116,104,105,115,46,35,118,111,116,105,110,103,68,117,114,97,116,105,111,110,61,115,116,97,116,101,46,118,111,116,105,110,103,68,117,114,97,116,105,111,110,63,63,116,104,105,115,46,35,118,111,116,105,110,103,68,117,114,97,116,105,111,110,44,116,104,105,115,46,35,118,111,116,101,78,111,110,99,101,61,66,105,103,73,110,116,40,115,116,97,116,101,46,118,111,116,101,78,111,110,99,101,63,63,79,98,106,101,99,116,46,107,101,121,115,40,115,116,97,116,101,46,118,111,116,101,115,63,63,123,125,41,46,108,101,110,103,116,104,41,41,58,40,116,104,105,115,46,35,118,111,116,101,115,61,123,125,44,116,104,105,115,46,35,118,111,116,105,110,103,68,105,115,97,98,108,101,100,61,33,49,44,116,104,105,115,46,35,118,111,116,101,78,111,110,99,101,61,48,110,41,125,103,101,116,32,118,111,116,101,115,40,41,123,114,101,116,117,114,110,123,46,46,46,116,104,105,115,46,35,118,111,116,101,115,125,125,103,101,116,32,118,111,116,105,110,103,68,117,114,97,116,105,111,110,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,118,111,116,105,110,103,68,117,114,97,116,105,111,110,125,103,101,116,32,118,111,116,105,110,103,68,105,115,97,98,108,101,100,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,118,111,116,105,110,103,68,105,115,97,98,108,101,100,125,103,101,116,32,115,116,97,116,101,40,41,123,114,101,116,117,114,110,123,46,46,46,115,117,112,101,114,46,115,116,97,116,101,44,118,111,116,101,115,58,116,104,105,115,46,35,118,111,116,101,115,44,118,111,116,105,110,103,68,105,115,97,98,108,101,100,58,116,104,105,115,46,35,118,111,116,105,110,103,68,105,115,97,98,108,101,100,44,118,111,116,105,110,103,68,117,114,97,116,105,111,110,58,116,104,105,115,46,35,118,111,116,105,110,103,68,117,114,97,116,105,111,110,44,118,111,116,101,78,111,110,99,101,58,116,104,105,115,46,35,118,111,116,101,78,111,110,99,101,125,125,103,101,116,32,105,110,80,114,111,103,114,101,115,115,40,41,123,114,101,116,117,114,110,32,79,98,106,101,99,116,46,101,110,116,114,105,101,115,40,116,104,105,115,46,35,118,111,116,101,115,41,46,102,105,108,116,101,114,40,40,91,105,100,44,118,111,116,101,93,41,61,62,33,118,111,116,101,46,102,105,110,105,115,104,101,100,41,46,109,97,112,40,40,91,105,100,44,118,111,116,101,93,41,61,62,40,123,46,46,46,118,111,116,101,44,105,100,58,105,100,125,41,41,125,99,114,101,97,116,101,86,111,116,101,40,116,105,116,108,101,44,100,101,115,99,114,105,112,116,105,111,110,44,101,110,100,84,105,109,101,44,109,101,116,104,111,100,44,97,114,103,115,61,91,93,41,123,105,102,40,33,116,104,105,115,46,35,99,97,110,86,111,116,101,40,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,78,111,116,32,97,108,108,111,119,101,100,32,116,111,32,99,114,101,97,116,101,32,97,32,118,111,116,101,34,41,59,99,111,110,115,116,32,105,100,61,40,43,43,116,104,105,115,46,35,118,111,116,101,78,111,110,99,101,41,46,116,111,83,116,114,105,110,103,40,41,59,116,104,105,115,46,35,118,111,116,101,115,91,105,100,93,61,123,116,105,116,108,101,58,116,105,116,108,101,44,100,101,115,99,114,105,112,116,105,111,110,58,100,101,115,99,114,105,112,116,105,111,110,44,109,101,116,104,111,100,58,109,101,116,104,111,100,44,101,110,100,84,105,109,101,58,101,110,100,84,105,109,101,44,97,114,103,115,58,97,114,103,115,125,125,35,99,97,110,86,111,116,101,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,95,99,97,110,86,111,116,101,63,46,40,41,125,35,98,101,102,111,114,101,86,111,116,101,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,95,98,101,102,111,114,101,86,111,116,101,63,46,40,41,125,35,101,110,100,86,111,116,105,110,103,40,118,111,116,101,73,100,41,123,108,101,116,32,97,103,114,101,101,61,79,98,106,101,99,116,46,118,97,108,117,101,115,40,116,104,105,115,46,35,118,111,116,101,115,91,118,111,116,101,73,100,93,46,114,101,115,117,108,116,115,41,46,102,105,108,116,101,114,40,114,101,115,117,108,116,61,62,49,61,61,61,114,101,115,117,108,116,41,44,100,105,115,97,103,114,101,101,61,79,98,106,101,99,116,46,118,97,108,117,101,115,40,116,104,105,115,46,35,118,111,116,101,115,91,118,111,116,101,73,100,93,46,114,101,115,117,108,116,115,41,46,102,105,108,116,101,114,40,114,101,115,117,108,116,61,62,48,61,61,61,114,101,115,117,108,116,41,59,97,103,114,101,101,46,108,101,110,103,116,104,62,100,105,115,97,103,114,101,101,46,108,101,110,103,116,104,38,38,116,104,105,115,46,35,118,111,116,101,115,91,118,111,116,101,73,100,93,46,101,110,111,117,103,104,86,111,116,101,115,38,38,116,104,105,115,91,116,104,105,115,46,35,118,111,116,101,115,91,118,111,116,101,73,100,93,46,109,101,116,104,111,100,93,40,46,46,46,116,104,105,115,46,35,118,111,116,101,115,91,118,111,116,101,73,100,93,46,97,114,103,115,41,44,116,104,105,115,46,35,118,111,116,101,115,91,118,111,116,101,73,100,93,46,102,105,110,105,115,104,101,100,61,33,48,125,97,115,121,110,99,32,118,111,116,101,40,118,111,116,101,73,100,44,118,111,116,101,41,123,105,102,40,48,33,61,61,40,118,111,116,101,61,78,117,109,98,101,114,40,118,111,116,101,41,41,38,38,46,53,33,61,61,118,111,116,101,38,38,49,33,61,61,118,111,116,101,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,96,105,110,118,97,108,105,100,32,118,111,116,101,32,118,97,108,117,101,32,36,123,118,111,116,101,125,96,41,59,105,102,40,33,116,104,105,115,46,35,118,111,116,101,115,91,118,111,116,101,73,100,93,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,96,78,111,116,104,105,110,103,32,102,111,117,110,100,32,102,111,114,32,36,123,118,111,116,101,73,100,125,96,41,59,99,111,110,115,116,32,101,110,100,101,100,61,68,97,116,101,46,110,111,119,40,41,62,116,104,105,115,46,35,118,111,116,101,115,91,118,111,116,101,73,100,93,46,101,110,100,84,105,109,101,59,105,102,40,101,110,100,101,100,38,38,33,116,104,105,115,46,35,118,111,116,101,115,91,118,111,116,101,73,100,93,46,102,105,110,105,115,104,101,100,38,38,116,104,105,115,46,35,101,110,100,86,111,116,105,110,103,40,118,111,116,101,73,100,41,44,101,110,100,101,100,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,118,111,116,105,110,103,32,97,108,114,101,97,100,121,32,101,110,100,101,100,34,41,59,105,102,40,33,116,104,105,115,46,35,99,97,110,86,111,116,101,40,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,78,111,116,32,97,108,108,111,119,101,100,32,116,111,32,118,111,116,101,34,41,59,97,119,97,105,116,32,116,104,105,115,46,35,98,101,102,111,114,101,86,111,116,101,40,41,44,116,104,105,115,46,35,118,111,116,101,115,91,118,111,116,101,73,100,93,91,109,115,103,46,115,101,110,100,101,114,93,61,118,111,116,101,125,35,100,105,115,97,98,108,101,86,111,116,105,110,103,40,41,123,116,104,105,115,46,35,118,111,116,105,110,103,68,105,115,97,98,108,101,100,61,33,48,125,100,105,115,97,98,108,101,86,111,116,105,110,103,40,41,123,105,102,40,33,116,104,105,115,46,35,99,97,110,86,111,116,101,40,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,110,111,116,32,97,32,97,108,108,111,119,101,100,34,41,59,116,104,105,115,46,99,114,101,97,116,101,86,111,116,101,40,34,100,105,115,97,98,108,101,32,118,111,116,105,110,103,34,44,34,87,97,114,110,105,110,103,32,116,104,105,115,32,100,105,115,97,98,108,101,115,32,97,108,108,32,118,111,116,105,110,103,32,102,101,97,116,117,114,101,115,32,102,111,114,101,118,101,114,34,44,68,97,116,101,46,110,111,119,40,41,43,116,104,105,115,46,35,118,111,116,105,110,103,68,117,114,97,116,105,111,110,44,34,35,100,105,115,97,98,108,101,86,111,116,105,110,103,34,44,91,93,41,125,95,115,121,110,99,40,41,123,102,111,114,40,99,111,110,115,116,32,118,111,116,101,32,111,102,32,116,104,105,115,46,105,110,80,114,111,103,114,101,115,115,41,118,111,116,101,46,101,110,100,84,105,109,101,60,68,97,116,101,46,110,111,119,40,41,38,38,116,104,105,115,46,35,101,110,100,86,111,116,105,110,103,40,118,111,116,101,46,105,100,41,125,125,99,108,97,115,115,32,84,111,107,101,110,82,101,99,101,105,118,101,114,32,101,120,116,101,110,100,115,32,80,117,98,108,105,99,86,111,116,105,110,103,123,35,116,111,107,101,110,84,111,82,101,99,101,105,118,101,59,35,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,59,35,116,111,107,101,110,82,101,99,101,105,118,101,114,59,35,118,111,116,101,84,121,112,101,61,34,116,114,97,110,115,102,101,114,34,59,99,111,110,115,116,114,117,99,116,111,114,40,116,111,107,101,110,84,111,82,101,99,101,105,118,101,44,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,44,98,117,114,110,115,44,115,116,97,116,101,41,123,115,117,112,101,114,40,115,116,97,116,101,41,44,115,116,97,116,101,63,40,116,104,105,115,46,35,116,111,107,101,110,82,101,99,101,105,118,101,114,61,115,116,97,116,101,46,116,111,107,101,110,82,101,99,101,105,118,101,114,44,116,104,105,115,46,35,116,111,107,101,110,84,111,82,101,99,101,105,118,101,61,115,116,97,116,101,46,116,111,107,101,110,84,111,82,101,99,101,105,118,101,44,116,104,105,115,46,35,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,61,66,105,103,73,110,116,40,115,116,97,116,101,46,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,41,44,116,104,105,115,46,35,118,111,116,101,84,121,112,101,61,115,116,97,116,101,46,118,111,116,101,84,121,112,101,41,58,40,116,104,105,115,46,35,116,111,107,101,110,82,101,99,101,105,118,101,114,61,109,115,103,46,99,111,110,116,114,97,99,116,44,116,104,105,115,46,35,116,111,107,101,110,84,111,82,101,99,101,105,118,101,61,116,111,107,101,110,84,111,82,101,99,101,105,118,101,44,116,104,105,115,46,35,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,61,66,105,103,73,110,116,40,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,41,44,98,117,114,110,115,38,38,40,116,104,105,115,46,35,118,111,116,101,84,121,112,101,61,34,98,117,114,110,34,41,41,125,103,101,116,32,116,111,107,101,110,84,111,82,101,99,101,105,118,101,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,116,111,107,101,110,84,111,82,101,99,101,105,118,101,125,103,101,116,32,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,125,103,101,116,32,116,111,107,101,110,82,101,99,101,105,118,101,114,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,116,111,107,101,110,82,101,99,101,105,118,101,114,125,103,101,116,32,115,116,97,116,101,40,41,123,114,101,116,117,114,110,123,46,46,46,115,117,112,101,114,46,115,116,97,116,101,44,116,111,107,101,110,82,101,99,101,105,118,101,114,58,116,104,105,115,46,35,116,111,107,101,110,82,101,99,101,105,118,101,114,44,116,111,107,101,110,84,111,82,101,99,101,105,118,101,58,116,104,105,115,46,35,116,111,107,101,110,84,111,82,101,99,101,105,118,101,44,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,58,116,104,105,115,46,35,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,44,118,111,116,101,84,121,112,101,58,116,104,105,115,46,35,118,111,116,101,84,121,112,101,125,125,97,115,121,110,99,35,99,97,110,86,111,116,101,40,41,123,114,101,116,117,114,110,32,97,119,97,105,116,32,109,115,103,46,115,116,97,116,105,99,67,97,108,108,40,116,104,105,115,46,35,116,111,107,101,110,84,111,82,101,99,101,105,118,101,44,34,98,97,108,97,110,99,101,79,102,34,44,91,109,115,103,46,115,101,110,100,101,114,93,41,62,61,116,104,105,115,46,35,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,125,97,115,121,110,99,32,95,99,97,110,86,111,116,101,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,99,97,110,86,111,116,101,40,41,125,97,115,121,110,99,35,98,101,102,111,114,101,86,111,116,101,40,41,123,114,101,116,117,114,110,34,98,117,114,110,34,61,61,61,116,104,105,115,46,35,118,111,116,101,84,121,112,101,63,109,115,103,46,99,97,108,108,40,116,104,105,115,46,116,111,107,101,110,84,111,82,101,99,101,105,118,101,44,34,98,117,114,110,34,44,91,116,104,105,115,46,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,93,41,58,109,115,103,46,99,97,108,108,40,116,104,105,115,46,116,111,107,101,110,84,111,82,101,99,101,105,118,101,44,34,116,114,97,110,115,102,101,114,70,114,111,109,34,44,91,109,115,103,46,115,101,110,100,101,114,44,116,104,105,115,46,116,111,107,101,110,82,101,99,101,105,118,101,114,44,116,104,105,115,46,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,93,41,125,97,115,121,110,99,32,95,98,101,102,111,114,101,86,111,116,101,40,41,123,97,119,97,105,116,32,116,104,105,115,46,35,98,101,102,111,114,101,86,111,116,101,40,41,125,97,115,121,110,99,32,95,112,97,121,84,111,107,101,110,84,111,82,101,99,101,105,118,101,40,41,123,114,101,116,117,114,110,32,109,115,103,46,99,97,108,108,40,116,104,105,115,46,35,116,111,107,101,110,84,111,82,101,99,101,105,118,101,44,34,116,114,97,110,115,102,101,114,70,114,111,109,34,44,91,109,115,103,46,115,101,110,100,101,114,44,116,104,105,115,46,35,116,111,107,101,110,82,101,99,101,105,118,101,114,44,116,104,105,115,46,35,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,93,41,125,97,115,121,110,99,32,95,98,117,114,110,84,111,107,101,110,84,111,82,101,99,101,105,118,101,40,41,123,114,101,116,117,114,110,32,109,115,103,46,99,97,108,108,40,116,104,105,115,46,35,116,111,107,101,110,84,111,82,101,99,101,105,118,101,44,34,98,117,114,110,34,44,91,116,104,105,115,46,35,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,93,41,125,35,99,104,97,110,103,101,84,111,107,101,110,84,111,82,101,99,101,105,118,101,40,97,100,100,114,101,115,115,41,123,116,104,105,115,46,35,116,111,107,101,110,84,111,82,101,99,101,105,118,101,61,97,100,100,114,101,115,115,125,35,99,104,97,110,103,101,84,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,40,97,109,111,117,110,116,41,123,116,104,105,115,46,35,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,61,97,109,111,117,110,116,125,35,99,104,97,110,103,101,86,111,116,101,84,121,112,101,40,116,121,112,101,41,123,116,104,105,115,46,35,118,111,116,101,84,121,112,101,61,116,121,112,101,125,35,103,101,116,84,111,107,101,110,115,79,117,116,40,97,109,111,117,110,116,44,114,101,99,101,105,118,101,114,41,123,114,101,116,117,114,110,32,109,115,103,46,99,97,108,108,40,116,104,105,115,46,35,116,111,107,101,110,82,101,99,101,105,118,101,114,44,34,116,114,97,110,115,102,101,114,34,44,91,114,101,99,101,105,118,101,114,44,97,109,111,117,110,116,93,41,125,97,115,121,110,99,32,99,104,97,110,103,101,86,111,116,101,84,121,112,101,40,116,121,112,101,41,123,105,102,40,33,116,104,105,115,46,35,99,97,110,86,111,116,101,40,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,110,111,116,32,97,32,97,108,108,111,119,101,100,34,41,59,105,102,40,34,116,114,97,110,115,102,101,114,34,61,61,61,116,104,105,115,46,35,118,111,116,101,84,121,112,101,38,38,97,119,97,105,116,32,116,104,105,115,46,35,98,97,108,97,110,99,101,40,41,62,48,110,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,103,101,116,32,116,111,107,101,110,115,32,111,117,116,32,102,105,114,115,116,32,111,114,32,116,104,101,121,32,98,101,32,108,111,115,116,32,102,111,114,101,118,101,114,34,41,59,116,104,105,115,46,99,114,101,97,116,101,86,111,116,101,40,34,99,104,97,110,103,101,32,116,104,101,32,116,111,107,101,110,32,97,109,111,117,110,116,32,116,111,32,114,101,99,101,105,118,101,34,44,34,115,101,116,32,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,34,44,68,97,116,101,46,110,111,119,40,41,43,116,104,105,115,46,118,111,116,105,110,103,68,117,114,97,116,105,111,110,44,34,35,99,104,97,110,103,101,86,111,116,101,84,121,112,101,34,44,91,116,121,112,101,93,41,125,103,101,116,84,111,107,101,110,115,79,117,116,40,97,109,111,117,110,116,44,114,101,99,101,105,118,101,114,41,123,105,102,40,33,116,104,105,115,46,35,99,97,110,86,111,116,101,40,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,110,111,116,32,97,32,97,108,108,111,119,101,100,34,41,59,116,104,105,115,46,99,114,101,97,116,101,86,111,116,101,40,34,119,105,116,104,100,114,97,119,32,97,108,108,32,116,111,107,101,110,115,34,44,96,119,105,116,104,100,114,97,119,32,97,108,108,32,116,111,107,101,110,115,32,116,111,32,36,123,114,101,99,101,105,118,101,114,125,96,44,68,97,116,101,46,110,111,119,40,41,43,116,104,105,115,46,118,111,116,105,110,103,68,117,114,97,116,105,111,110,44,34,35,103,101,116,84,111,107,101,110,115,79,117,116,34,44,91,97,109,111,117,110,116,44,114,101,99,101,105,118,101,114,93,41,125,99,104,97,110,103,101,84,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,40,41,123,105,102,40,33,116,104,105,115,46,35,99,97,110,86,111,116,101,40,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,110,111,116,32,97,32,97,108,108,111,119,101,100,34,41,59,116,104,105,115,46,99,114,101,97,116,101,86,111,116,101,40,34,99,104,97,110,103,101,32,116,104,101,32,116,111,107,101,110,32,97,109,111,117,110,116,32,116,111,32,114,101,99,101,105,118,101,34,44,34,115,101,116,32,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,34,44,68,97,116,101,46,110,111,119,40,41,43,116,104,105,115,46,118,111,116,105,110,103,68,117,114,97,116,105,111,110,44,34,35,99,104,97,110,103,101,84,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,34,44,91,93,41,125,35,98,97,108,97,110,99,101,40,41,123,114,101,116,117,114,110,32,109,115,103,46,115,116,97,116,105,99,67,97,108,108,40,116,104,105,115,46,35,116,111,107,101,110,84,111,82,101,99,101,105,118,101,44,34,98,97,108,97,110,99,101,79,102,34,44,91,116,104,105,115,46,35,116,111,107,101,110,82,101,99,101,105,118,101,114,93,41,125,97,115,121,110,99,32,99,104,97,110,103,101,84,111,107,101,110,84,111,82,101,99,101,105,118,101,40,41,123,105,102,40,33,116,104,105,115,46,35,99,97,110,86,111,116,101,40,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,110,111,116,32,97,32,97,108,108,111,119,101,100,34,41,59,105,102,40,48,110,33,61,61,97,119,97,105,116,32,116,104,105,115,46,35,98,97,108,97,110,99,101,40,41,38,38,34,116,114,97,110,115,102,101,114,34,61,61,61,116,104,105,115,46,35,118,111,116,101,84,121,112,101,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,103,101,116,32,116,111,107,101,110,115,32,111,117,116,32,102,105,114,115,116,32,111,114,32,116,104,101,121,32,98,101,32,108,111,115,116,32,102,111,114,101,118,101,114,34,41,59,116,104,105,115,46,99,114,101,97,116,101,86,111,116,101,40,34,99,104,97,110,103,101,32,116,104,101,32,116,111,107,101,110,32,116,111,32,114,101,99,101,105,118,101,34,44,34,115,101,116,32,116,111,107,101,110,84,111,82,101,99,101,105,118,101,32,116,111,32,97,32,110,101,119,32,97,100,100,114,101,115,115,34,44,68,97,116,101,46,110,111,119,40,41,43,116,104,105,115,46,118,111,116,105,110,103,68,117,114,97,116,105,111,110,44,34,35,99,104,97,110,103,101,84,111,107,101,110,84,111,82,101,99,101,105,118,101,34,44,91,93,41,125,125,99,108,97,115,115,32,70,97,99,116,111,114,121,32,101,120,116,101,110,100,115,32,84,111,107,101,110,82,101,99,101,105,118,101,114,123,35,110,97,109,101,61,34,76,101,111,102,99,111,105,110,67,111,110,116,114,97,99,116,70,97,99,116,111,114,121,34,59,35,116,111,116,97,108,67,111,110,116,114,97,99,116,115,61,66,105,103,73,110,116,40,48,41,59,35,99,111,110,116,114,97,99,116,115,61,91,93,59,99,111,110,115,116,114,117,99,116,111,114,40,116,111,107,101,110,84,111,82,101,99,101,105,118,101,44,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,44,115,116,97,116,101,41,123,115,117,112,101,114,40,116,111,107,101,110,84,111,82,101,99,101,105,118,101,44,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,44,33,48,44,115,116,97,116,101,41,44,115,116,97,116,101,38,38,40,116,104,105,115,46,35,99,111,110,116,114,97,99,116,115,61,115,116,97,116,101,46,99,111,110,116,114,97,99,116,115,44,116,104,105,115,46,35,116,111,116,97,108,67,111,110,116,114,97,99,116,115,61,115,116,97,116,101,46,116,111,116,97,108,67,111,110,116,114,97,99,116,115,41,125,103,101,116,32,115,116,97,116,101,40,41,123,114,101,116,117,114,110,123,46,46,46,115,117,112,101,114,46,115,116,97,116,101,44,116,111,116,97,108,67,111,110,116,114,97,99,116,115,58,116,104,105,115,46,35,116,111,116,97,108,67,111,110,116,114,97,99,116,115,44,99,111,110,116,114,97,99,116,115,58,116,104,105,115,46,35,99,111,110,116,114,97,99,116,115,125,125,103,101,116,32,110,97,109,101,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,110,97,109,101,125,103,101,116,32,99,111,110,116,114,97,99,116,115,40,41,123,114,101,116,117,114,110,91,46,46,46,116,104,105,115,46,35,99,111,110,116,114,97,99,116,115,93,125,103,101,116,32,116,111,116,97,108,67,111,110,116,114,97,99,116,115,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,116,111,116,97,108,67,111,110,116,114,97,99,116,115,125,105,115,82,101,103,105,115,116,101,114,101,100,40,97,100,100,114,101,115,115,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,99,111,110,116,114,97,99,116,115,46,105,110,99,108,117,100,101,115,40,97,100,100,114,101,115,115,41,125,35,105,115,67,114,101,97,116,111,114,40,97,100,100,114,101,115,115,41,123,114,101,116,117,114,110,32,109,115,103,46,115,116,97,116,105,99,67,97,108,108,40,97,100,100,114,101,115,115,44,34,99,114,101,97,116,111,114,34,41,125,105,115,67,114,101,97,116,111,114,40,97,100,100,114,101,115,115,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,105,115,67,114,101,97,116,111,114,40,97,100,100,114,101,115,115,41,125,97,115,121,110,99,32,114,101,103,105,115,116,101,114,67,111,110,116,114,97,99,116,40,97,100,100,114,101,115,115,41,123,105,102,40,33,97,119,97,105,116,32,116,104,105,115,46,105,115,67,114,101,97,116,111,114,40,97,100,100,114,101,115,115,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,89,111,117,32,100,111,110,39,116,32,111,119,110,32,116,104,97,116,32,99,111,110,116,114,97,99,116,34,41,59,105,102,40,116,104,105,115,46,35,99,111,110,116,114,97,99,116,115,46,105,110,99,108,117,100,101,115,40,97,100,100,114,101,115,115,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,97,108,114,101,97,100,121,32,114,101,103,105,115,116,101,114,101,100,34,41,59,97,119,97,105,116,32,116,104,105,115,46,95,112,97,121,84,111,107,101,110,84,111,82,101,99,101,105,118,101,40,41,44,116,104,105,115,46,35,116,111,116,97,108,67,111,110,116,114,97,99,116,115,43,61,49,110,44,116,104,105,115,46,35,99,111,110,116,114,97,99,116,115,46,112,117,115,104,40,97,100,100,114,101,115,115,41,125,125,10,10,114,101,116,117,114,110,32,70,97,99,116,111,114,121,9,2,7,60,66,51,79,71,82,85,66,83,66,87,66,75,83,71,50,76,66,76,83,87,65,87,51,70,87,80,81,86,71,83,87,78,69,52,67,83,72,51,68,85,53,66,78,75,79,68,85,86,51,66,81,76,79,70,76,89,76,83,75,76,7,22,49,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48";
var nativeToken = "237,198,141,3,76,70,67,1,9,3,7,53,89,84,113,120,104,117,50,120,88,65,117,69,66,74,74,89,114,67,68,118,111,89,110,51,102,88,105,53,103,118,70,97,112,102,57,77,103,118,107,109,53,53,89,74,98,78,76,68,89,82,65,72,80,8,165,65,99,108,97,115,115,32,77,101,116,97,123,35,99,114,101,97,116,111,114,59,35,99,114,101,97,116,101,100,65,116,59,99,111,110,115,116,114,117,99,116,111,114,40,115,116,97,116,101,41,123,115,116,97,116,101,63,40,116,104,105,115,46,35,99,114,101,97,116,111,114,61,115,116,97,116,101,46,99,114,101,97,116,111,114,44,116,104,105,115,46,35,99,114,101,97,116,101,100,65,116,61,115,116,97,116,101,46,99,114,101,97,116,101,100,65,116,41,58,40,116,104,105,115,46,35,99,114,101,97,116,111,114,61,109,115,103,46,115,101,110,100,101,114,44,116,104,105,115,46,35,99,114,101,97,116,101,100,65,116,61,66,105,103,73,110,116,40,68,97,116,101,46,110,111,119,40,41,41,41,125,103,101,116,32,115,116,97,116,101,40,41,123,114,101,116,117,114,110,123,99,114,101,97,116,111,114,58,116,104,105,115,46,35,99,114,101,97,116,111,114,44,99,114,101,97,116,101,100,65,116,58,116,104,105,115,46,35,99,114,101,97,116,101,100,65,116,125,125,103,101,116,32,99,114,101,97,116,111,114,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,99,114,101,97,116,111,114,125,103,101,116,32,99,114,101,97,116,101,100,65,116,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,99,114,101,97,116,101,100,65,116,125,125,99,108,97,115,115,32,82,111,108,101,115,32,101,120,116,101,110,100,115,32,77,101,116,97,123,35,114,111,108,101,115,61,123,79,87,78,69,82,58,91,93,44,77,73,78,84,58,91,93,44,66,85,82,78,58,91,93,125,59,99,111,110,115,116,114,117,99,116,111,114,40,115,116,97,116,101,41,123,105,102,40,115,117,112,101,114,40,115,116,97,116,101,41,44,115,116,97,116,101,63,46,114,111,108,101,115,41,123,105,102,40,33,40,115,116,97,116,101,46,114,111,108,101,115,32,105,110,115,116,97,110,99,101,111,102,32,79,98,106,101,99,116,41,41,116,104,114,111,119,32,110,101,119,32,84,121,112,101,69,114,114,111,114,40,34,101,120,112,101,99,116,101,100,32,114,111,108,101,115,32,116,111,32,98,101,32,97,110,32,111,98,106,101,99,116,34,41,59,116,104,105,115,46,35,114,111,108,101,115,61,123,46,46,46,115,116,97,116,101,46,114,111,108,101,115,125,125,101,108,115,101,32,116,104,105,115,46,35,103,114,97,110,116,82,111,108,101,40,109,115,103,46,115,101,110,100,101,114,44,34,79,87,78,69,82,34,41,125,103,101,116,32,115,116,97,116,101,40,41,123,114,101,116,117,114,110,123,46,46,46,115,117,112,101,114,46,115,116,97,116,101,44,114,111,108,101,115,58,116,104,105,115,46,114,111,108,101,115,125,125,103,101,116,32,114,111,108,101,115,40,41,123,114,101,116,117,114,110,123,46,46,46,116,104,105,115,46,35,114,111,108,101,115,125,125,104,97,115,82,111,108,101,40,97,100,100,114,101,115,115,44,114,111,108,101,41,123,114,101,116,117,114,110,33,33,116,104,105,115,46,35,114,111,108,101,115,91,114,111,108,101,93,38,38,116,104,105,115,46,35,114,111,108,101,115,91,114,111,108,101,93,46,105,110,99,108,117,100,101,115,40,97,100,100,114,101,115,115,41,125,35,103,114,97,110,116,82,111,108,101,40,97,100,100,114,101,115,115,44,114,111,108,101,41,123,105,102,40,116,104,105,115,46,104,97,115,82,111,108,101,40,97,100,100,114,101,115,115,44,114,111,108,101,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,96,36,123,114,111,108,101,125,32,114,111,108,101,32,97,108,114,101,97,100,121,32,103,114,97,110,116,101,100,32,102,111,114,32,36,123,97,100,100,114,101,115,115,125,96,41,59,116,104,105,115,46,35,114,111,108,101,115,91,114,111,108,101,93,46,112,117,115,104,40,97,100,100,114,101,115,115,41,125,35,114,101,118,111,107,101,82,111,108,101,40,97,100,100,114,101,115,115,44,114,111,108,101,41,123,105,102,40,33,116,104,105,115,46,104,97,115,82,111,108,101,40,97,100,100,114,101,115,115,44,114,111,108,101,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,96,36,123,114,111,108,101,125,32,114,111,108,101,32,97,108,114,101,97,100,121,32,114,101,118,111,107,101,100,32,102,111,114,32,36,123,97,100,100,114,101,115,115,125,96,41,59,105,102,40,34,79,87,78,69,82,34,61,61,61,114,111,108,101,38,38,49,61,61,61,116,104,105,115,46,35,114,111,108,101,115,91,114,111,108,101,93,46,108,101,110,103,116,104,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,97,116,108,101,97,115,116,32,111,110,101,32,111,119,110,101,114,32,105,115,32,110,101,101,100,101,100,33,34,41,59,116,104,105,115,46,35,114,111,108,101,115,91,114,111,108,101,93,46,115,112,108,105,99,101,40,116,104,105,115,46,35,114,111,108,101,115,91,114,111,108,101,93,46,105,110,100,101,120,79,102,40,97,100,100,114,101,115,115,41,41,125,103,114,97,110,116,82,111,108,101,40,97,100,100,114,101,115,115,44,114,111,108,101,41,123,105,102,40,33,116,104,105,115,46,104,97,115,82,111,108,101,40,97,100,100,114,101,115,115,44,34,79,87,78,69,82,34,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,78,111,116,32,97,108,108,111,119,101,100,34,41,59,116,104,105,115,46,35,103,114,97,110,116,82,111,108,101,40,97,100,100,114,101,115,115,44,114,111,108,101,41,125,114,101,118,111,107,101,82,111,108,101,40,97,100,100,114,101,115,115,44,114,111,108,101,41,123,105,102,40,33,116,104,105,115,46,104,97,115,82,111,108,101,40,97,100,100,114,101,115,115,44,34,79,87,78,69,82,34,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,78,111,116,32,97,108,108,111,119,101,100,34,41,59,116,104,105,115,46,35,114,101,118,111,107,101,82,111,108,101,40,97,100,100,114,101,115,115,44,114,111,108,101,41,125,125,99,108,97,115,115,32,84,111,107,101,110,32,101,120,116,101,110,100,115,32,82,111,108,101,115,123,35,110,97,109,101,59,35,115,121,109,98,111,108,59,35,104,111,108,100,101,114,115,61,48,110,59,35,98,97,108,97,110,99,101,115,61,123,125,59,35,97,112,112,114,111,118,97,108,115,61,123,125,59,35,100,101,99,105,109,97,108,115,61,49,56,59,35,116,111,116,97,108,83,117,112,112,108,121,61,48,110,59,99,111,110,115,116,114,117,99,116,111,114,40,110,97,109,101,44,115,121,109,98,111,108,44,100,101,99,105,109,97,108,115,61,49,56,44,115,116,97,116,101,41,123,105,102,40,33,110,97,109,101,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,110,97,109,101,32,117,110,100,101,102,105,110,101,100,34,41,59,105,102,40,33,115,121,109,98,111,108,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,115,121,109,98,111,108,32,117,110,100,101,102,105,110,101,100,34,41,59,115,117,112,101,114,40,115,116,97,116,101,41,44,116,104,105,115,46,35,110,97,109,101,61,110,97,109,101,44,116,104,105,115,46,35,115,121,109,98,111,108,61,115,121,109,98,111,108,44,116,104,105,115,46,35,100,101,99,105,109,97,108,115,61,100,101,99,105,109,97,108,115,44,115,116,97,116,101,38,38,40,116,104,105,115,46,35,98,97,108,97,110,99,101,115,61,40,98,97,108,97,110,99,101,115,61,62,123,99,111,110,115,116,32,95,98,97,108,97,110,99,101,115,61,123,125,59,102,111,114,40,99,111,110,115,116,32,97,100,100,114,101,115,115,32,105,110,32,98,97,108,97,110,99,101,115,41,95,98,97,108,97,110,99,101,115,91,97,100,100,114,101,115,115,93,61,66,105,103,73,110,116,40,98,97,108,97,110,99,101,115,91,97,100,100,114,101,115,115,93,41,59,114,101,116,117,114,110,32,95,98,97,108,97,110,99,101,115,125,41,40,115,116,97,116,101,46,98,97,108,97,110,99,101,115,41,44,116,104,105,115,46,35,97,112,112,114,111,118,97,108,115,61,40,97,112,112,114,111,118,97,108,115,61,62,123,99,111,110,115,116,32,95,97,112,112,114,111,118,97,108,115,61,123,125,59,102,111,114,40,99,111,110,115,116,32,111,119,110,101,114,32,105,110,32,97,112,112,114,111,118,97,108,115,41,123,95,97,112,112,114,111,118,97,108,115,91,111,119,110,101,114,93,61,123,125,59,102,111,114,40,99,111,110,115,116,32,111,112,101,114,97,116,111,114,32,105,110,32,97,112,112,114,111,118,97,108,115,91,111,119,110,101,114,93,41,95,97,112,112,114,111,118,97,108,115,91,111,119,110,101,114,93,91,111,112,101,114,97,116,111,114,93,61,66,105,103,73,110,116,40,97,112,112,114,111,118,97,108,115,91,111,119,110,101,114,93,91,111,112,101,114,97,116,111,114,93,41,125,114,101,116,117,114,110,32,95,97,112,112,114,111,118,97,108,115,125,41,40,115,116,97,116,101,46,97,112,112,114,111,118,97,108,115,41,44,116,104,105,115,46,35,104,111,108,100,101,114,115,61,66,105,103,73,110,116,40,115,116,97,116,101,46,104,111,108,100,101,114,115,41,44,116,104,105,115,46,35,116,111,116,97,108,83,117,112,112,108,121,61,66,105,103,73,110,116,40,115,116,97,116,101,46,116,111,116,97,108,83,117,112,112,108,121,41,41,125,103,101,116,32,115,116,97,116,101,40,41,123,114,101,116,117,114,110,123,46,46,46,115,117,112,101,114,46,115,116,97,116,101,44,104,111,108,100,101,114,115,58,116,104,105,115,46,104,111,108,100,101,114,115,44,98,97,108,97,110,99,101,115,58,116,104,105,115,46,98,97,108,97,110,99,101,115,44,97,112,112,114,111,118,97,108,115,58,123,46,46,46,116,104,105,115,46,35,97,112,112,114,111,118,97,108,115,125,44,116,111,116,97,108,83,117,112,112,108,121,58,116,104,105,115,46,116,111,116,97,108,83,117,112,112,108,121,125,125,103,101,116,32,116,111,116,97,108,83,117,112,112,108,121,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,116,111,116,97,108,83,117,112,112,108,121,125,103,101,116,32,110,97,109,101,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,110,97,109,101,125,103,101,116,32,115,121,109,98,111,108,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,115,121,109,98,111,108,125,103,101,116,32,104,111,108,100,101,114,115,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,104,111,108,100,101,114,115,125,103,101,116,32,98,97,108,97,110,99,101,115,40,41,123,114,101,116,117,114,110,123,46,46,46,116,104,105,115,46,35,98,97,108,97,110,99,101,115,125,125,103,101,116,32,97,112,112,114,111,118,97,108,115,40,41,123,114,101,116,117,114,110,32,79,98,106,101,99,116,46,102,114,111,109,69,110,116,114,105,101,115,40,79,98,106,101,99,116,46,101,110,116,114,105,101,115,40,116,104,105,115,46,35,97,112,112,114,111,118,97,108,115,41,46,109,97,112,40,40,91,111,119,110,101,114,44,97,112,112,114,111,118,97,108,115,93,41,61,62,91,111,119,110,101,114,44,123,46,46,46,97,112,112,114,111,118,97,108,115,125,93,41,41,125,103,101,116,32,100,101,99,105,109,97,108,115,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,100,101,99,105,109,97,108,115,125,109,105,110,116,40,116,111,44,97,109,111,117,110,116,41,123,105,102,40,33,116,104,105,115,46,104,97,115,82,111,108,101,40,109,115,103,46,115,101,110,100,101,114,44,34,77,73,78,84,34,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,110,111,116,32,97,108,108,111,119,101,100,34,41,59,105,102,40,33,116,111,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,97,100,100,114,101,115,115,32,117,110,100,101,102,105,110,101,100,34,41,59,105,102,40,40,97,109,111,117,110,116,61,66,105,103,73,110,116,40,97,109,111,117,110,116,41,41,60,61,48,110,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,97,109,111,117,110,116,32,109,117,115,116,32,98,101,32,112,111,115,105,116,105,118,101,34,41,59,116,104,105,115,46,35,116,111,116,97,108,83,117,112,112,108,121,61,116,104,105,115,46,35,116,111,116,97,108,83,117,112,112,108,121,43,97,109,111,117,110,116,44,116,104,105,115,46,35,105,110,99,114,101,97,115,101,66,97,108,97,110,99,101,40,116,111,44,97,109,111,117,110,116,41,125,98,117,114,110,40,102,114,111,109,44,97,109,111,117,110,116,41,123,105,102,40,33,116,104,105,115,46,104,97,115,82,111,108,101,40,109,115,103,46,115,101,110,100,101,114,44,34,66,85,82,78,34,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,110,111,116,32,97,108,108,111,119,101,100,34,41,59,105,102,40,40,97,109,111,117,110,116,61,66,105,103,73,110,116,40,97,109,111,117,110,116,41,41,60,61,48,110,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,97,109,111,117,110,116,32,109,117,115,116,32,98,101,32,112,111,115,105,116,105,118,101,34,41,59,116,104,105,115,46,35,116,111,116,97,108,83,117,112,112,108,121,61,116,104,105,115,46,35,116,111,116,97,108,83,117,112,112,108,121,45,97,109,111,117,110,116,44,116,104,105,115,46,35,98,101,102,111,114,101,84,114,97,110,115,102,101,114,40,102,114,111,109,44,102,114,111,109,44,97,109,111,117,110,116,41,44,116,104,105,115,46,35,100,101,99,114,101,97,115,101,66,97,108,97,110,99,101,40,102,114,111,109,44,97,109,111,117,110,116,41,125,35,98,101,102,111,114,101,84,114,97,110,115,102,101,114,40,102,114,111,109,44,116,111,44,97,109,111,117,110,116,41,123,105,102,40,33,102,114,111,109,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,97,100,100,114,101,115,115,32,117,110,100,101,102,105,110,101,100,34,41,59,105,102,40,33,116,111,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,97,100,100,114,101,115,115,32,117,110,100,101,102,105,110,101,100,34,41,59,105,102,40,97,109,111,117,110,116,60,61,48,110,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,97,109,111,117,110,116,32,109,117,115,116,32,98,101,32,112,111,115,105,116,105,118,101,34,41,59,105,102,40,33,116,104,105,115,46,35,98,97,108,97,110,99,101,115,91,102,114,111,109,93,124,124,116,104,105,115,46,35,98,97,108,97,110,99,101,115,91,102,114,111,109,93,60,97,109,111,117,110,116,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,97,109,111,117,110,116,32,101,120,99,101,101,100,115,32,98,97,108,97,110,99,101,34,41,125,35,117,112,100,97,116,101,72,111,108,100,101,114,115,40,97,100,100,114,101,115,115,44,112,114,101,118,105,111,117,115,66,97,108,97,110,99,101,41,123,48,110,61,61,61,116,104,105,115,46,35,98,97,108,97,110,99,101,115,91,97,100,100,114,101,115,115,93,63,116,104,105,115,46,35,104,111,108,100,101,114,115,45,61,49,110,58,48,110,33,61,61,116,104,105,115,46,35,98,97,108,97,110,99,101,115,91,97,100,100,114,101,115,115,93,38,38,48,110,61,61,61,112,114,101,118,105,111,117,115,66,97,108,97,110,99,101,38,38,40,116,104,105,115,46,35,104,111,108,100,101,114,115,43,61,49,110,41,125,35,105,110,99,114,101,97,115,101,66,97,108,97,110,99,101,40,97,100,100,114,101,115,115,44,97,109,111,117,110,116,41,123,116,104,105,115,46,35,98,97,108,97,110,99,101,115,91,97,100,100,114,101,115,115,93,124,124,40,116,104,105,115,46,35,98,97,108,97,110,99,101,115,91,97,100,100,114,101,115,115,93,61,48,110,41,59,99,111,110,115,116,32,112,114,101,118,105,111,117,115,66,97,108,97,110,99,101,61,116,104,105,115,46,35,98,97,108,97,110,99,101,115,91,97,100,100,114,101,115,115,93,59,116,104,105,115,46,35,98,97,108,97,110,99,101,115,91,97,100,100,114,101,115,115,93,61,116,104,105,115,46,35,98,97,108,97,110,99,101,115,91,97,100,100,114,101,115,115,93,43,97,109,111,117,110,116,44,116,104,105,115,46,35,117,112,100,97,116,101,72,111,108,100,101,114,115,40,97,100,100,114,101,115,115,44,112,114,101,118,105,111,117,115,66,97,108,97,110,99,101,41,125,35,100,101,99,114,101,97,115,101,66,97,108,97,110,99,101,40,97,100,100,114,101,115,115,44,97,109,111,117,110,116,41,123,99,111,110,115,116,32,112,114,101,118,105,111,117,115,66,97,108,97,110,99,101,61,116,104,105,115,46,35,98,97,108,97,110,99,101,115,91,97,100,100,114,101,115,115,93,59,116,104,105,115,46,35,98,97,108,97,110,99,101,115,91,97,100,100,114,101,115,115,93,61,116,104,105,115,46,35,98,97,108,97,110,99,101,115,91,97,100,100,114,101,115,115,93,45,97,109,111,117,110,116,44,116,104,105,115,46,35,117,112,100,97,116,101,72,111,108,100,101,114,115,40,97,100,100,114,101,115,115,44,112,114,101,118,105,111,117,115,66,97,108,97,110,99,101,41,125,98,97,108,97,110,99,101,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,98,97,108,97,110,99,101,115,91,109,115,103,46,115,101,110,100,101,114,93,63,63,48,110,125,98,97,108,97,110,99,101,79,102,40,97,100,100,114,101,115,115,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,98,97,108,97,110,99,101,115,91,97,100,100,114,101,115,115,93,63,63,48,110,125,115,101,116,65,112,112,114,111,118,97,108,40,111,112,101,114,97,116,111,114,44,97,109,111,117,110,116,41,123,114,101,116,117,114,110,32,116,104,105,115,46,97,112,112,114,111,118,101,40,111,112,101,114,97,116,111,114,44,97,109,111,117,110,116,41,125,97,112,112,114,111,118,101,40,111,112,101,114,97,116,111,114,44,97,109,111,117,110,116,41,123,99,111,110,115,116,32,111,119,110,101,114,61,109,115,103,46,115,101,110,100,101,114,59,105,102,40,33,111,112,101,114,97,116,111,114,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,111,112,101,114,97,116,111,114,32,117,110,100,101,102,105,110,101,100,34,41,59,105,102,40,40,97,109,111,117,110,116,61,66,105,103,73,110,116,40,97,109,111,117,110,116,41,41,60,48,110,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,97,112,112,114,111,118,97,108,32,97,109,111,117,110,116,32,109,117,115,116,32,98,101,32,112,111,115,105,116,105,118,101,34,41,59,116,104,105,115,46,35,97,112,112,114,111,118,97,108,115,91,111,119,110,101,114,93,124,124,40,116,104,105,115,46,35,97,112,112,114,111,118,97,108,115,91,111,119,110,101,114,93,61,123,125,41,44,116,104,105,115,46,35,97,112,112,114,111,118,97,108,115,91,111,119,110,101,114,93,91,111,112,101,114,97,116,111,114,93,61,97,109,111,117,110,116,125,97,112,112,114,111,118,101,100,40,111,119,110,101,114,44,111,112,101,114,97,116,111,114,44,97,109,111,117,110,116,41,123,114,101,116,117,114,110,40,116,104,105,115,46,35,97,112,112,114,111,118,97,108,115,91,111,119,110,101,114,93,63,46,91,111,112,101,114,97,116,111,114,93,63,63,48,110,41,61,61,61,66,105,103,73,110,116,40,97,109,111,117,110,116,41,125,97,108,108,111,119,97,110,99,101,40,111,119,110,101,114,44,111,112,101,114,97,116,111,114,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,97,112,112,114,111,118,97,108,115,91,111,119,110,101,114,93,63,46,91,111,112,101,114,97,116,111,114,93,63,63,48,110,125,35,116,114,97,110,115,102,101,114,40,102,114,111,109,44,116,111,44,97,109,111,117,110,116,41,123,97,109,111,117,110,116,61,66,105,103,73,110,116,40,97,109,111,117,110,116,41,44,116,104,105,115,46,35,98,101,102,111,114,101,84,114,97,110,115,102,101,114,40,102,114,111,109,44,116,111,44,97,109,111,117,110,116,41,44,116,104,105,115,46,35,100,101,99,114,101,97,115,101,66,97,108,97,110,99,101,40,102,114,111,109,44,97,109,111,117,110,116,41,44,116,104,105,115,46,35,105,110,99,114,101,97,115,101,66,97,108,97,110,99,101,40,116,111,44,97,109,111,117,110,116,41,125,116,114,97,110,115,102,101,114,40,116,111,44,97,109,111,117,110,116,41,123,116,104,105,115,46,35,116,114,97,110,115,102,101,114,40,109,115,103,46,115,101,110,100,101,114,44,116,111,44,97,109,111,117,110,116,41,125,116,114,97,110,115,102,101,114,70,114,111,109,40,102,114,111,109,44,116,111,44,97,109,111,117,110,116,41,123,97,109,111,117,110,116,61,66,105,103,73,110,116,40,97,109,111,117,110,116,41,59,99,111,110,115,116,32,111,112,101,114,97,116,111,114,61,109,115,103,46,115,101,110,100,101,114,44,97,108,108,111,119,97,110,99,101,61,116,104,105,115,46,97,108,108,111,119,97,110,99,101,40,102,114,111,109,44,111,112,101,114,97,116,111,114,41,59,105,102,40,97,108,108,111,119,97,110,99,101,60,97,109,111,117,110,116,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,97,109,111,117,110,116,32,101,120,99,101,101,100,115,32,97,108,108,111,119,97,110,99,101,34,41,59,116,104,105,115,46,35,116,114,97,110,115,102,101,114,40,102,114,111,109,44,116,111,44,97,109,111,117,110,116,41,44,116,104,105,115,46,35,97,112,112,114,111,118,97,108,115,91,102,114,111,109,93,91,111,112,101,114,97,116,111,114,93,61,97,108,108,111,119,97,110,99,101,45,97,109,111,117,110,116,125,125,99,111,110,115,116,32,77,79,78,69,84,65,82,89,95,80,79,76,73,67,89,95,65,85,84,72,79,82,73,84,89,61,34,108,101,111,102,99,111,105,110,58,112,114,111,116,111,99,111,108,58,109,111,110,101,116,97,114,121,45,112,111,108,105,99,121,58,118,49,34,59,99,108,97,115,115,32,76,101,111,102,99,111,105,110,32,101,120,116,101,110,100,115,32,84,111,107,101,110,123,35,116,97,114,103,101,116,83,117,112,112,108,121,59,35,105,110,105,116,105,97,108,83,117,112,112,108,121,59,99,111,110,115,116,114,117,99,116,111,114,40,116,97,114,103,101,116,83,117,112,112,108,121,44,105,110,105,116,105,97,108,83,117,112,112,108,121,79,114,83,116,97,116,101,44,97,108,108,111,99,97,116,105,111,110,115,61,91,93,44,114,101,115,116,111,114,101,100,83,116,97,116,101,41,123,99,111,110,115,116,32,108,101,103,97,99,121,83,116,97,116,101,61,105,110,105,116,105,97,108,83,117,112,112,108,121,79,114,83,116,97,116,101,38,38,34,111,98,106,101,99,116,34,61,61,116,121,112,101,111,102,32,105,110,105,116,105,97,108,83,117,112,112,108,121,79,114,83,116,97,116,101,38,38,33,65,114,114,97,121,46,105,115,65,114,114,97,121,40,105,110,105,116,105,97,108,83,117,112,112,108,121,79,114,83,116,97,116,101,41,63,105,110,105,116,105,97,108,83,117,112,112,108,121,79,114,83,116,97,116,101,58,118,111,105,100,32,48,44,115,116,97,116,101,61,114,101,115,116,111,114,101,100,83,116,97,116,101,124,124,108,101,103,97,99,121,83,116,97,116,101,44,105,110,105,116,105,97,108,83,117,112,112,108,121,61,115,116,97,116,101,63,66,105,103,73,110,116,40,115,116,97,116,101,46,105,110,105,116,105,97,108,83,117,112,112,108,121,63,63,115,116,97,116,101,46,116,111,116,97,108,83,117,112,112,108,121,41,58,66,105,103,73,110,116,40,105,110,105,116,105,97,108,83,117,112,112,108,121,79,114,83,116,97,116,101,41,59,105,102,40,115,117,112,101,114,40,34,76,101,111,102,99,111,105,110,34,44,34,76,70,67,34,44,49,56,44,115,116,97,116,101,124,124,40,40,105,110,105,116,105,97,108,83,117,112,112,108,121,44,97,108,108,111,99,97,116,105,111,110,115,41,61,62,123,105,102,40,40,105,110,105,116,105,97,108,83,117,112,112,108,121,61,66,105,103,73,110,116,40,105,110,105,116,105,97,108,83,117,112,112,108,121,41,41,60,61,48,110,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,105,110,105,116,105,97,108,32,115,117,112,112,108,121,32,109,117,115,116,32,98,101,32,112,111,115,105,116,105,118,101,34,41,59,105,102,40,33,65,114,114,97,121,46,105,115,65,114,114,97,121,40,97,108,108,111,99,97,116,105,111,110,115,41,124,124,48,61,61,61,97,108,108,111,99,97,116,105,111,110,115,46,108,101,110,103,116,104,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,103,101,110,101,115,105,115,32,97,108,108,111,99,97,116,105,111,110,115,32,97,114,101,32,114,101,113,117,105,114,101,100,34,41,59,99,111,110,115,116,32,98,97,108,97,110,99,101,115,61,123,125,59,108,101,116,32,97,108,108,111,99,97,116,101,100,61,48,110,59,102,111,114,40,99,111,110,115,116,32,97,108,108,111,99,97,116,105,111,110,32,111,102,91,46,46,46,97,108,108,111,99,97,116,105,111,110,115,93,46,115,111,114,116,40,40,108,101,102,116,44,114,105,103,104,116,41,61,62,108,101,102,116,46,97,100,100,114,101,115,115,46,108,111,99,97,108,101,67,111,109,112,97,114,101,40,114,105,103,104,116,46,97,100,100,114,101,115,115,41,41,41,123,105,102,40,33,97,108,108,111,99,97,116,105,111,110,46,97,100,100,114,101,115,115,124,124,118,111,105,100,32,48,33,61,61,98,97,108,97,110,99,101,115,91,97,108,108,111,99,97,116,105,111,110,46,97,100,100,114,101,115,115,93,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,105,110,118,97,108,105,100,32,111,114,32,100,117,112,108,105,99,97,116,101,32,103,101,110,101,115,105,115,32,97,100,100,114,101,115,115,34,41,59,99,111,110,115,116,32,97,109,111,117,110,116,61,66,105,103,73,110,116,40,97,108,108,111,99,97,116,105,111,110,46,97,109,111,117,110,116,41,59,105,102,40,97,109,111,117,110,116,60,61,48,110,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,103,101,110,101,115,105,115,32,97,108,108,111,99,97,116,105,111,110,32,109,117,115,116,32,98,101,32,112,111,115,105,116,105,118,101,34,41,59,98,97,108,97,110,99,101,115,91,97,108,108,111,99,97,116,105,111,110,46,97,100,100,114,101,115,115,93,61,97,109,111,117,110,116,44,97,108,108,111,99,97,116,101,100,43,61,97,109,111,117,110,116,125,105,102,40,97,108,108,111,99,97,116,101,100,33,61,61,105,110,105,116,105,97,108,83,117,112,112,108,121,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,96,103,101,110,101,115,105,115,32,97,108,108,111,99,97,116,105,111,110,115,32,109,117,115,116,32,101,113,117,97,108,32,105,110,105,116,105,97,108,32,115,117,112,112,108,121,58,32,101,120,112,101,99,116,101,100,32,36,123,105,110,105,116,105,97,108,83,117,112,112,108,121,125,44,32,103,111,116,32,36,123,97,108,108,111,99,97,116,101,100,125,96,41,59,114,101,116,117,114,110,123,99,114,101,97,116,111,114,58,109,115,103,46,115,101,110,100,101,114,44,99,114,101,97,116,101,100,65,116,58,66,105,103,73,110,116,40,68,97,116,101,46,110,111,119,40,41,41,44,114,111,108,101,115,58,123,79,87,78,69,82,58,91,109,115,103,46,115,101,110,100,101,114,93,44,77,73,78,84,58,91,34,108,101,111,102,99,111,105,110,58,112,114,111,116,111,99,111,108,58,109,111,110,101,116,97,114,121,45,112,111,108,105,99,121,58,118,49,34,93,44,66,85,82,78,58,91,34,108,101,111,102,99,111,105,110,58,112,114,111,116,111,99,111,108,58,109,111,110,101,116,97,114,121,45,112,111,108,105,99,121,58,118,49,34,93,125,44,104,111,108,100,101,114,115,58,66,105,103,73,110,116,40,79,98,106,101,99,116,46,107,101,121,115,40,98,97,108,97,110,99,101,115,41,46,108,101,110,103,116,104,41,44,98,97,108,97,110,99,101,115,58,98,97,108,97,110,99,101,115,44,97,112,112,114,111,118,97,108,115,58,123,125,44,116,111,116,97,108,83,117,112,112,108,121,58,105,110,105,116,105,97,108,83,117,112,112,108,121,125,125,41,40,105,110,105,116,105,97,108,83,117,112,112,108,121,44,97,108,108,111,99,97,116,105,111,110,115,41,41,44,116,104,105,115,46,35,116,97,114,103,101,116,83,117,112,112,108,121,61,115,116,97,116,101,63,66,105,103,73,110,116,40,115,116,97,116,101,46,116,97,114,103,101,116,83,117,112,112,108,121,41,58,66,105,103,73,110,116,40,116,97,114,103,101,116,83,117,112,112,108,121,41,44,116,104,105,115,46,35,105,110,105,116,105,97,108,83,117,112,112,108,121,61,105,110,105,116,105,97,108,83,117,112,112,108,121,44,116,104,105,115,46,35,116,97,114,103,101,116,83,117,112,112,108,121,60,61,48,110,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,116,97,114,103,101,116,32,115,117,112,112,108,121,32,109,117,115,116,32,98,101,32,112,111,115,105,116,105,118,101,34,41,59,105,102,40,116,104,105,115,46,35,105,110,105,116,105,97,108,83,117,112,112,108,121,60,61,48,110,124,124,116,104,105,115,46,35,105,110,105,116,105,97,108,83,117,112,112,108,121,62,116,104,105,115,46,35,116,97,114,103,101,116,83,117,112,112,108,121,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,105,110,105,116,105,97,108,32,115,117,112,112,108,121,32,109,117,115,116,32,98,101,32,112,111,115,105,116,105,118,101,32,97,110,100,32,110,111,116,32,101,120,99,101,101,100,32,116,97,114,103,101,116,32,115,117,112,112,108,121,34,41,125,103,101,116,32,116,97,114,103,101,116,83,117,112,112,108,121,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,116,97,114,103,101,116,83,117,112,112,108,121,125,103,101,116,32,105,110,105,116,105,97,108,83,117,112,112,108,121,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,105,110,105,116,105,97,108,83,117,112,112,108,121,125,103,101,116,32,110,97,109,101,40,41,123,114,101,116,117,114,110,34,76,101,111,102,99,111,105,110,34,125,103,101,116,32,115,121,109,98,111,108,40,41,123,114,101,116,117,114,110,34,76,70,67,34,125,103,101,116,32,100,101,99,105,109,97,108,115,40,41,123,114,101,116,117,114,110,32,49,56,125,103,101,116,32,115,116,97,116,101,40,41,123,114,101,116,117,114,110,123,46,46,46,115,117,112,101,114,46,115,116,97,116,101,44,105,110,105,116,105,97,108,83,117,112,112,108,121,58,116,104,105,115,46,35,105,110,105,116,105,97,108,83,117,112,112,108,121,44,116,97,114,103,101,116,83,117,112,112,108,121,58,116,104,105,115,46,35,116,97,114,103,101,116,83,117,112,112,108,121,125,125,103,114,97,110,116,82,111,108,101,40,97,100,100,114,101,115,115,44,114,111,108,101,41,123,105,102,40,34,77,73,78,84,34,61,61,61,114,111,108,101,124,124,34,66,85,82,78,34,61,61,61,114,111,108,101,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,112,114,111,116,111,99,111,108,32,109,111,110,101,116,97,114,121,32,114,111,108,101,115,32,97,114,101,32,105,109,109,117,116,97,98,108,101,34,41,59,114,101,116,117,114,110,32,115,117,112,101,114,46,103,114,97,110,116,82,111,108,101,40,97,100,100,114,101,115,115,44,114,111,108,101,41,125,114,101,118,111,107,101,82,111,108,101,40,97,100,100,114,101,115,115,44,114,111,108,101,41,123,105,102,40,34,77,73,78,84,34,61,61,61,114,111,108,101,124,124,34,66,85,82,78,34,61,61,61,114,111,108,101,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,112,114,111,116,111,99,111,108,32,109,111,110,101,116,97,114,121,32,114,111,108,101,115,32,97,114,101,32,105,109,109,117,116,97,98,108,101,34,41,59,114,101,116,117,114,110,32,115,117,112,101,114,46,114,101,118,111,107,101,82,111,108,101,40,97,100,100,114,101,115,115,44,114,111,108,101,41,125,109,105,110,116,40,116,111,44,97,109,111,117,110,116,41,123,105,102,40,34,108,101,111,102,99,111,105,110,58,112,114,111,116,111,99,111,108,58,109,111,110,101,116,97,114,121,45,112,111,108,105,99,121,58,118,49,34,33,61,61,109,115,103,46,115,101,110,100,101,114,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,111,110,108,121,32,116,104,101,32,109,111,110,101,116,97,114,121,32,112,114,111,116,111,99,111,108,32,109,97,121,32,109,105,110,116,34,41,59,105,102,40,40,97,109,111,117,110,116,61,66,105,103,73,110,116,40,97,109,111,117,110,116,41,41,60,61,48,110,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,109,105,110,116,32,97,109,111,117,110,116,32,109,117,115,116,32,98,101,32,112,111,115,105,116,105,118,101,34,41,59,105,102,40,116,104,105,115,46,116,111,116,97,108,83,117,112,112,108,121,43,97,109,111,117,110,116,62,116,104,105,115,46,35,116,97,114,103,101,116,83,117,112,112,108,121,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,109,105,110,116,32,101,120,99,101,101,100,115,32,116,97,114,103,101,116,32,115,117,112,112,108,121,34,41,59,114,101,116,117,114,110,32,115,117,112,101,114,46,109,105,110,116,40,116,111,44,97,109,111,117,110,116,41,125,98,117,114,110,40,102,114,111,109,44,97,109,111,117,110,116,41,123,105,102,40,34,108,101,111,102,99,111,105,110,58,112,114,111,116,111,99,111,108,58,109,111,110,101,116,97,114,121,45,112,111,108,105,99,121,58,118,49,34,33,61,61,109,115,103,46,115,101,110,100,101,114,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,111,110,108,121,32,116,104,101,32,109,111,110,101,116,97,114,121,32,112,114,111,116,111,99,111,108,32,109,97,121,32,98,117,114,110,34,41,59,105,102,40,40,97,109,111,117,110,116,61,66,105,103,73,110,116,40,97,109,111,117,110,116,41,41,60,61,48,110,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,98,117,114,110,32,97,109,111,117,110,116,32,109,117,115,116,32,98,101,32,112,111,115,105,116,105,118,101,34,41,59,105,102,40,116,104,105,115,46,98,97,108,97,110,99,101,79,102,40,102,114,111,109,41,60,97,109,111,117,110,116,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,97,109,111,117,110,116,32,101,120,99,101,101,100,115,32,98,97,108,97,110,99,101,34,41,59,114,101,116,117,114,110,32,115,117,112,101,114,46,98,117,114,110,40,102,114,111,109,44,97,109,111,117,110,116,41,125,125,10,10,114,101,116,117,114,110,32,76,101,111,102,99,111,105,110,9,3,7,28,49,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,7,27,49,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,9,1,10,2,7,97,100,100,114,101,115,115,7,53,89,84,113,120,104,117,50,120,88,65,117,69,66,74,74,89,114,67,68,118,111,89,110,51,102,88,105,53,103,118,70,97,112,102,57,77,103,118,107,109,53,53,89,74,98,78,76,68,89,82,65,72,80,6,97,109,111,117,110,116,7,27,49,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48";
var nameService = "237,198,141,3,76,70,67,1,9,3,7,53,89,84,113,120,104,117,50,120,88,65,117,69,66,74,74,89,114,67,68,118,111,89,110,51,102,88,105,53,103,118,70,97,112,102,57,77,103,118,107,109,53,53,89,74,98,78,76,68,89,82,65,72,80,8,237,52,99,108,97,115,115,32,77,101,116,97,123,35,99,114,101,97,116,111,114,59,35,99,114,101,97,116,101,100,65,116,59,99,111,110,115,116,114,117,99,116,111,114,40,115,116,97,116,101,41,123,115,116,97,116,101,63,40,116,104,105,115,46,35,99,114,101,97,116,111,114,61,115,116,97,116,101,46,99,114,101,97,116,111,114,44,116,104,105,115,46,35,99,114,101,97,116,101,100,65,116,61,115,116,97,116,101,46,99,114,101,97,116,101,100,65,116,41,58,40,116,104,105,115,46,35,99,114,101,97,116,111,114,61,109,115,103,46,115,101,110,100,101,114,44,116,104,105,115,46,35,99,114,101,97,116,101,100,65,116,61,66,105,103,73,110,116,40,68,97,116,101,46,110,111,119,40,41,41,41,125,103,101,116,32,115,116,97,116,101,40,41,123,114,101,116,117,114,110,123,99,114,101,97,116,111,114,58,116,104,105,115,46,35,99,114,101,97,116,111,114,44,99,114,101,97,116,101,100,65,116,58,116,104,105,115,46,35,99,114,101,97,116,101,100,65,116,125,125,103,101,116,32,99,114,101,97,116,111,114,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,99,114,101,97,116,111,114,125,103,101,116,32,99,114,101,97,116,101,100,65,116,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,99,114,101,97,116,101,100,65,116,125,125,99,108,97,115,115,32,80,117,98,108,105,99,86,111,116,105,110,103,32,101,120,116,101,110,100,115,32,77,101,116,97,123,35,118,111,116,101,115,59,35,118,111,116,105,110,103,68,105,115,97,98,108,101,100,59,35,118,111,116,105,110,103,68,117,114,97,116,105,111,110,61,49,55,50,56,101,53,59,35,118,111,116,101,78,111,110,99,101,59,99,111,110,115,116,114,117,99,116,111,114,40,115,116,97,116,101,41,123,115,117,112,101,114,40,115,116,97,116,101,41,44,115,116,97,116,101,63,40,116,104,105,115,46,35,118,111,116,101,115,61,115,116,97,116,101,46,118,111,116,101,115,44,116,104,105,115,46,35,118,111,116,105,110,103,68,105,115,97,98,108,101,100,61,115,116,97,116,101,46,118,111,116,105,110,103,68,105,115,97,98,108,101,100,44,116,104,105,115,46,35,118,111,116,105,110,103,68,117,114,97,116,105,111,110,61,115,116,97,116,101,46,118,111,116,105,110,103,68,117,114,97,116,105,111,110,63,63,116,104,105,115,46,35,118,111,116,105,110,103,68,117,114,97,116,105,111,110,44,116,104,105,115,46,35,118,111,116,101,78,111,110,99,101,61,66,105,103,73,110,116,40,115,116,97,116,101,46,118,111,116,101,78,111,110,99,101,63,63,79,98,106,101,99,116,46,107,101,121,115,40,115,116,97,116,101,46,118,111,116,101,115,63,63,123,125,41,46,108,101,110,103,116,104,41,41,58,40,116,104,105,115,46,35,118,111,116,101,115,61,123,125,44,116,104,105,115,46,35,118,111,116,105,110,103,68,105,115,97,98,108,101,100,61,33,49,44,116,104,105,115,46,35,118,111,116,101,78,111,110,99,101,61,48,110,41,125,103,101,116,32,118,111,116,101,115,40,41,123,114,101,116,117,114,110,123,46,46,46,116,104,105,115,46,35,118,111,116,101,115,125,125,103,101,116,32,118,111,116,105,110,103,68,117,114,97,116,105,111,110,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,118,111,116,105,110,103,68,117,114,97,116,105,111,110,125,103,101,116,32,118,111,116,105,110,103,68,105,115,97,98,108,101,100,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,118,111,116,105,110,103,68,105,115,97,98,108,101,100,125,103,101,116,32,115,116,97,116,101,40,41,123,114,101,116,117,114,110,123,46,46,46,115,117,112,101,114,46,115,116,97,116,101,44,118,111,116,101,115,58,116,104,105,115,46,35,118,111,116,101,115,44,118,111,116,105,110,103,68,105,115,97,98,108,101,100,58,116,104,105,115,46,35,118,111,116,105,110,103,68,105,115,97,98,108,101,100,44,118,111,116,105,110,103,68,117,114,97,116,105,111,110,58,116,104,105,115,46,35,118,111,116,105,110,103,68,117,114,97,116,105,111,110,44,118,111,116,101,78,111,110,99,101,58,116,104,105,115,46,35,118,111,116,101,78,111,110,99,101,125,125,103,101,116,32,105,110,80,114,111,103,114,101,115,115,40,41,123,114,101,116,117,114,110,32,79,98,106,101,99,116,46,101,110,116,114,105,101,115,40,116,104,105,115,46,35,118,111,116,101,115,41,46,102,105,108,116,101,114,40,40,91,105,100,44,118,111,116,101,93,41,61,62,33,118,111,116,101,46,102,105,110,105,115,104,101,100,41,46,109,97,112,40,40,91,105,100,44,118,111,116,101,93,41,61,62,40,123,46,46,46,118,111,116,101,44,105,100,58,105,100,125,41,41,125,99,114,101,97,116,101,86,111,116,101,40,116,105,116,108,101,44,100,101,115,99,114,105,112,116,105,111,110,44,101,110,100,84,105,109,101,44,109,101,116,104,111,100,44,97,114,103,115,61,91,93,41,123,105,102,40,33,116,104,105,115,46,35,99,97,110,86,111,116,101,40,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,78,111,116,32,97,108,108,111,119,101,100,32,116,111,32,99,114,101,97,116,101,32,97,32,118,111,116,101,34,41,59,99,111,110,115,116,32,105,100,61,40,43,43,116,104,105,115,46,35,118,111,116,101,78,111,110,99,101,41,46,116,111,83,116,114,105,110,103,40,41,59,116,104,105,115,46,35,118,111,116,101,115,91,105,100,93,61,123,116,105,116,108,101,58,116,105,116,108,101,44,100,101,115,99,114,105,112,116,105,111,110,58,100,101,115,99,114,105,112,116,105,111,110,44,109,101,116,104,111,100,58,109,101,116,104,111,100,44,101,110,100,84,105,109,101,58,101,110,100,84,105,109,101,44,97,114,103,115,58,97,114,103,115,125,125,35,99,97,110,86,111,116,101,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,95,99,97,110,86,111,116,101,63,46,40,41,125,35,98,101,102,111,114,101,86,111,116,101,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,95,98,101,102,111,114,101,86,111,116,101,63,46,40,41,125,35,101,110,100,86,111,116,105,110,103,40,118,111,116,101,73,100,41,123,108,101,116,32,97,103,114,101,101,61,79,98,106,101,99,116,46,118,97,108,117,101,115,40,116,104,105,115,46,35,118,111,116,101,115,91,118,111,116,101,73,100,93,46,114,101,115,117,108,116,115,41,46,102,105,108,116,101,114,40,114,101,115,117,108,116,61,62,49,61,61,61,114,101,115,117,108,116,41,44,100,105,115,97,103,114,101,101,61,79,98,106,101,99,116,46,118,97,108,117,101,115,40,116,104,105,115,46,35,118,111,116,101,115,91,118,111,116,101,73,100,93,46,114,101,115,117,108,116,115,41,46,102,105,108,116,101,114,40,114,101,115,117,108,116,61,62,48,61,61,61,114,101,115,117,108,116,41,59,97,103,114,101,101,46,108,101,110,103,116,104,62,100,105,115,97,103,114,101,101,46,108,101,110,103,116,104,38,38,116,104,105,115,46,35,118,111,116,101,115,91,118,111,116,101,73,100,93,46,101,110,111,117,103,104,86,111,116,101,115,38,38,116,104,105,115,91,116,104,105,115,46,35,118,111,116,101,115,91,118,111,116,101,73,100,93,46,109,101,116,104,111,100,93,40,46,46,46,116,104,105,115,46,35,118,111,116,101,115,91,118,111,116,101,73,100,93,46,97,114,103,115,41,44,116,104,105,115,46,35,118,111,116,101,115,91,118,111,116,101,73,100,93,46,102,105,110,105,115,104,101,100,61,33,48,125,97,115,121,110,99,32,118,111,116,101,40,118,111,116,101,73,100,44,118,111,116,101,41,123,105,102,40,48,33,61,61,40,118,111,116,101,61,78,117,109,98,101,114,40,118,111,116,101,41,41,38,38,46,53,33,61,61,118,111,116,101,38,38,49,33,61,61,118,111,116,101,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,96,105,110,118,97,108,105,100,32,118,111,116,101,32,118,97,108,117,101,32,36,123,118,111,116,101,125,96,41,59,105,102,40,33,116,104,105,115,46,35,118,111,116,101,115,91,118,111,116,101,73,100,93,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,96,78,111,116,104,105,110,103,32,102,111,117,110,100,32,102,111,114,32,36,123,118,111,116,101,73,100,125,96,41,59,99,111,110,115,116,32,101,110,100,101,100,61,68,97,116,101,46,110,111,119,40,41,62,116,104,105,115,46,35,118,111,116,101,115,91,118,111,116,101,73,100,93,46,101,110,100,84,105,109,101,59,105,102,40,101,110,100,101,100,38,38,33,116,104,105,115,46,35,118,111,116,101,115,91,118,111,116,101,73,100,93,46,102,105,110,105,115,104,101,100,38,38,116,104,105,115,46,35,101,110,100,86,111,116,105,110,103,40,118,111,116,101,73,100,41,44,101,110,100,101,100,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,118,111,116,105,110,103,32,97,108,114,101,97,100,121,32,101,110,100,101,100,34,41,59,105,102,40,33,116,104,105,115,46,35,99,97,110,86,111,116,101,40,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,78,111,116,32,97,108,108,111,119,101,100,32,116,111,32,118,111,116,101,34,41,59,97,119,97,105,116,32,116,104,105,115,46,35,98,101,102,111,114,101,86,111,116,101,40,41,44,116,104,105,115,46,35,118,111,116,101,115,91,118,111,116,101,73,100,93,91,109,115,103,46,115,101,110,100,101,114,93,61,118,111,116,101,125,35,100,105,115,97,98,108,101,86,111,116,105,110,103,40,41,123,116,104,105,115,46,35,118,111,116,105,110,103,68,105,115,97,98,108,101,100,61,33,48,125,100,105,115,97,98,108,101,86,111,116,105,110,103,40,41,123,105,102,40,33,116,104,105,115,46,35,99,97,110,86,111,116,101,40,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,110,111,116,32,97,32,97,108,108,111,119,101,100,34,41,59,116,104,105,115,46,99,114,101,97,116,101,86,111,116,101,40,34,100,105,115,97,98,108,101,32,118,111,116,105,110,103,34,44,34,87,97,114,110,105,110,103,32,116,104,105,115,32,100,105,115,97,98,108,101,115,32,97,108,108,32,118,111,116,105,110,103,32,102,101,97,116,117,114,101,115,32,102,111,114,101,118,101,114,34,44,68,97,116,101,46,110,111,119,40,41,43,116,104,105,115,46,35,118,111,116,105,110,103,68,117,114,97,116,105,111,110,44,34,35,100,105,115,97,98,108,101,86,111,116,105,110,103,34,44,91,93,41,125,95,115,121,110,99,40,41,123,102,111,114,40,99,111,110,115,116,32,118,111,116,101,32,111,102,32,116,104,105,115,46,105,110,80,114,111,103,114,101,115,115,41,118,111,116,101,46,101,110,100,84,105,109,101,60,68,97,116,101,46,110,111,119,40,41,38,38,116,104,105,115,46,35,101,110,100,86,111,116,105,110,103,40,118,111,116,101,46,105,100,41,125,125,99,108,97,115,115,32,84,111,107,101,110,82,101,99,101,105,118,101,114,32,101,120,116,101,110,100,115,32,80,117,98,108,105,99,86,111,116,105,110,103,123,35,116,111,107,101,110,84,111,82,101,99,101,105,118,101,59,35,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,59,35,116,111,107,101,110,82,101,99,101,105,118,101,114,59,35,118,111,116,101,84,121,112,101,61,34,116,114,97,110,115,102,101,114,34,59,99,111,110,115,116,114,117,99,116,111,114,40,116,111,107,101,110,84,111,82,101,99,101,105,118,101,44,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,44,98,117,114,110,115,44,115,116,97,116,101,41,123,115,117,112,101,114,40,115,116,97,116,101,41,44,115,116,97,116,101,63,40,116,104,105,115,46,35,116,111,107,101,110,82,101,99,101,105,118,101,114,61,115,116,97,116,101,46,116,111,107,101,110,82,101,99,101,105,118,101,114,44,116,104,105,115,46,35,116,111,107,101,110,84,111,82,101,99,101,105,118,101,61,115,116,97,116,101,46,116,111,107,101,110,84,111,82,101,99,101,105,118,101,44,116,104,105,115,46,35,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,61,66,105,103,73,110,116,40,115,116,97,116,101,46,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,41,44,116,104,105,115,46,35,118,111,116,101,84,121,112,101,61,115,116,97,116,101,46,118,111,116,101,84,121,112,101,41,58,40,116,104,105,115,46,35,116,111,107,101,110,82,101,99,101,105,118,101,114,61,109,115,103,46,99,111,110,116,114,97,99,116,44,116,104,105,115,46,35,116,111,107,101,110,84,111,82,101,99,101,105,118,101,61,116,111,107,101,110,84,111,82,101,99,101,105,118,101,44,116,104,105,115,46,35,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,61,66,105,103,73,110,116,40,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,41,44,98,117,114,110,115,38,38,40,116,104,105,115,46,35,118,111,116,101,84,121,112,101,61,34,98,117,114,110,34,41,41,125,103,101,116,32,116,111,107,101,110,84,111,82,101,99,101,105,118,101,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,116,111,107,101,110,84,111,82,101,99,101,105,118,101,125,103,101,116,32,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,125,103,101,116,32,116,111,107,101,110,82,101,99,101,105,118,101,114,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,116,111,107,101,110,82,101,99,101,105,118,101,114,125,103,101,116,32,115,116,97,116,101,40,41,123,114,101,116,117,114,110,123,46,46,46,115,117,112,101,114,46,115,116,97,116,101,44,116,111,107,101,110,82,101,99,101,105,118,101,114,58,116,104,105,115,46,35,116,111,107,101,110,82,101,99,101,105,118,101,114,44,116,111,107,101,110,84,111,82,101,99,101,105,118,101,58,116,104,105,115,46,35,116,111,107,101,110,84,111,82,101,99,101,105,118,101,44,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,58,116,104,105,115,46,35,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,44,118,111,116,101,84,121,112,101,58,116,104,105,115,46,35,118,111,116,101,84,121,112,101,125,125,97,115,121,110,99,35,99,97,110,86,111,116,101,40,41,123,114,101,116,117,114,110,32,97,119,97,105,116,32,109,115,103,46,115,116,97,116,105,99,67,97,108,108,40,116,104,105,115,46,35,116,111,107,101,110,84,111,82,101,99,101,105,118,101,44,34,98,97,108,97,110,99,101,79,102,34,44,91,109,115,103,46,115,101,110,100,101,114,93,41,62,61,116,104,105,115,46,35,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,125,97,115,121,110,99,32,95,99,97,110,86,111,116,101,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,99,97,110,86,111,116,101,40,41,125,97,115,121,110,99,35,98,101,102,111,114,101,86,111,116,101,40,41,123,114,101,116,117,114,110,34,98,117,114,110,34,61,61,61,116,104,105,115,46,35,118,111,116,101,84,121,112,101,63,109,115,103,46,99,97,108,108,40,116,104,105,115,46,116,111,107,101,110,84,111,82,101,99,101,105,118,101,44,34,98,117,114,110,34,44,91,116,104,105,115,46,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,93,41,58,109,115,103,46,99,97,108,108,40,116,104,105,115,46,116,111,107,101,110,84,111,82,101,99,101,105,118,101,44,34,116,114,97,110,115,102,101,114,70,114,111,109,34,44,91,109,115,103,46,115,101,110,100,101,114,44,116,104,105,115,46,116,111,107,101,110,82,101,99,101,105,118,101,114,44,116,104,105,115,46,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,93,41,125,97,115,121,110,99,32,95,98,101,102,111,114,101,86,111,116,101,40,41,123,97,119,97,105,116,32,116,104,105,115,46,35,98,101,102,111,114,101,86,111,116,101,40,41,125,97,115,121,110,99,32,95,112,97,121,84,111,107,101,110,84,111,82,101,99,101,105,118,101,40,41,123,114,101,116,117,114,110,32,109,115,103,46,99,97,108,108,40,116,104,105,115,46,35,116,111,107,101,110,84,111,82,101,99,101,105,118,101,44,34,116,114,97,110,115,102,101,114,70,114,111,109,34,44,91,109,115,103,46,115,101,110,100,101,114,44,116,104,105,115,46,35,116,111,107,101,110,82,101,99,101,105,118,101,114,44,116,104,105,115,46,35,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,93,41,125,97,115,121,110,99,32,95,98,117,114,110,84,111,107,101,110,84,111,82,101,99,101,105,118,101,40,41,123,114,101,116,117,114,110,32,109,115,103,46,99,97,108,108,40,116,104,105,115,46,35,116,111,107,101,110,84,111,82,101,99,101,105,118,101,44,34,98,117,114,110,34,44,91,116,104,105,115,46,35,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,93,41,125,35,99,104,97,110,103,101,84,111,107,101,110,84,111,82,101,99,101,105,118,101,40,97,100,100,114,101,115,115,41,123,116,104,105,115,46,35,116,111,107,101,110,84,111,82,101,99,101,105,118,101,61,97,100,100,114,101,115,115,125,35,99,104,97,110,103,101,84,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,40,97,109,111,117,110,116,41,123,116,104,105,115,46,35,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,61,97,109,111,117,110,116,125,35,99,104,97,110,103,101,86,111,116,101,84,121,112,101,40,116,121,112,101,41,123,116,104,105,115,46,35,118,111,116,101,84,121,112,101,61,116,121,112,101,125,35,103,101,116,84,111,107,101,110,115,79,117,116,40,97,109,111,117,110,116,44,114,101,99,101,105,118,101,114,41,123,114,101,116,117,114,110,32,109,115,103,46,99,97,108,108,40,116,104,105,115,46,35,116,111,107,101,110,82,101,99,101,105,118,101,114,44,34,116,114,97,110,115,102,101,114,34,44,91,114,101,99,101,105,118,101,114,44,97,109,111,117,110,116,93,41,125,97,115,121,110,99,32,99,104,97,110,103,101,86,111,116,101,84,121,112,101,40,116,121,112,101,41,123,105,102,40,33,116,104,105,115,46,35,99,97,110,86,111,116,101,40,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,110,111,116,32,97,32,97,108,108,111,119,101,100,34,41,59,105,102,40,34,116,114,97,110,115,102,101,114,34,61,61,61,116,104,105,115,46,35,118,111,116,101,84,121,112,101,38,38,97,119,97,105,116,32,116,104,105,115,46,35,98,97,108,97,110,99,101,40,41,62,48,110,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,103,101,116,32,116,111,107,101,110,115,32,111,117,116,32,102,105,114,115,116,32,111,114,32,116,104,101,121,32,98,101,32,108,111,115,116,32,102,111,114,101,118,101,114,34,41,59,116,104,105,115,46,99,114,101,97,116,101,86,111,116,101,40,34,99,104,97,110,103,101,32,116,104,101,32,116,111,107,101,110,32,97,109,111,117,110,116,32,116,111,32,114,101,99,101,105,118,101,34,44,34,115,101,116,32,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,34,44,68,97,116,101,46,110,111,119,40,41,43,116,104,105,115,46,118,111,116,105,110,103,68,117,114,97,116,105,111,110,44,34,35,99,104,97,110,103,101,86,111,116,101,84,121,112,101,34,44,91,116,121,112,101,93,41,125,103,101,116,84,111,107,101,110,115,79,117,116,40,97,109,111,117,110,116,44,114,101,99,101,105,118,101,114,41,123,105,102,40,33,116,104,105,115,46,35,99,97,110,86,111,116,101,40,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,110,111,116,32,97,32,97,108,108,111,119,101,100,34,41,59,116,104,105,115,46,99,114,101,97,116,101,86,111,116,101,40,34,119,105,116,104,100,114,97,119,32,97,108,108,32,116,111,107,101,110,115,34,44,96,119,105,116,104,100,114,97,119,32,97,108,108,32,116,111,107,101,110,115,32,116,111,32,36,123,114,101,99,101,105,118,101,114,125,96,44,68,97,116,101,46,110,111,119,40,41,43,116,104,105,115,46,118,111,116,105,110,103,68,117,114,97,116,105,111,110,44,34,35,103,101,116,84,111,107,101,110,115,79,117,116,34,44,91,97,109,111,117,110,116,44,114,101,99,101,105,118,101,114,93,41,125,99,104,97,110,103,101,84,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,40,41,123,105,102,40,33,116,104,105,115,46,35,99,97,110,86,111,116,101,40,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,110,111,116,32,97,32,97,108,108,111,119,101,100,34,41,59,116,104,105,115,46,99,114,101,97,116,101,86,111,116,101,40,34,99,104,97,110,103,101,32,116,104,101,32,116,111,107,101,110,32,97,109,111,117,110,116,32,116,111,32,114,101,99,101,105,118,101,34,44,34,115,101,116,32,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,34,44,68,97,116,101,46,110,111,119,40,41,43,116,104,105,115,46,118,111,116,105,110,103,68,117,114,97,116,105,111,110,44,34,35,99,104,97,110,103,101,84,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,34,44,91,93,41,125,35,98,97,108,97,110,99,101,40,41,123,114,101,116,117,114,110,32,109,115,103,46,115,116,97,116,105,99,67,97,108,108,40,116,104,105,115,46,35,116,111,107,101,110,84,111,82,101,99,101,105,118,101,44,34,98,97,108,97,110,99,101,79,102,34,44,91,116,104,105,115,46,35,116,111,107,101,110,82,101,99,101,105,118,101,114,93,41,125,97,115,121,110,99,32,99,104,97,110,103,101,84,111,107,101,110,84,111,82,101,99,101,105,118,101,40,41,123,105,102,40,33,116,104,105,115,46,35,99,97,110,86,111,116,101,40,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,110,111,116,32,97,32,97,108,108,111,119,101,100,34,41,59,105,102,40,48,110,33,61,61,97,119,97,105,116,32,116,104,105,115,46,35,98,97,108,97,110,99,101,40,41,38,38,34,116,114,97,110,115,102,101,114,34,61,61,61,116,104,105,115,46,35,118,111,116,101,84,121,112,101,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,103,101,116,32,116,111,107,101,110,115,32,111,117,116,32,102,105,114,115,116,32,111,114,32,116,104,101,121,32,98,101,32,108,111,115,116,32,102,111,114,101,118,101,114,34,41,59,116,104,105,115,46,99,114,101,97,116,101,86,111,116,101,40,34,99,104,97,110,103,101,32,116,104,101,32,116,111,107,101,110,32,116,111,32,114,101,99,101,105,118,101,34,44,34,115,101,116,32,116,111,107,101,110,84,111,82,101,99,101,105,118,101,32,116,111,32,97,32,110,101,119,32,97,100,100,114,101,115,115,34,44,68,97,116,101,46,110,111,119,40,41,43,116,104,105,115,46,118,111,116,105,110,103,68,117,114,97,116,105,111,110,44,34,35,99,104,97,110,103,101,84,111,107,101,110,84,111,82,101,99,101,105,118,101,34,44,91,93,41,125,125,99,108,97,115,115,32,78,97,109,101,83,101,114,118,105,99,101,32,101,120,116,101,110,100,115,32,84,111,107,101,110,82,101,99,101,105,118,101,114,123,35,110,97,109,101,61,34,76,101,111,102,99,111,105,110,78,97,109,101,83,101,114,118,105,99,101,34,59,35,114,101,103,105,115,116,114,121,61,123,125,59,103,101,116,32,110,97,109,101,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,110,97,109,101,125,103,101,116,32,114,101,103,105,115,116,114,121,40,41,123,114,101,116,117,114,110,123,46,46,46,116,104,105,115,46,35,114,101,103,105,115,116,114,121,125,125,103,101,116,32,115,116,97,116,101,40,41,123,114,101,116,117,114,110,123,46,46,46,115,117,112,101,114,46,115,116,97,116,101,44,114,101,103,105,115,116,114,121,58,116,104,105,115,46,35,114,101,103,105,115,116,114,121,125,125,99,111,110,115,116,114,117,99,116,111,114,40,102,97,99,116,111,114,121,65,100,100,114,101,115,115,44,116,111,107,101,110,84,111,82,101,99,101,105,118,101,44,118,97,108,105,100,97,116,111,114,65,100,100,114,101,115,115,44,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,44,115,116,97,116,101,41,123,115,117,112,101,114,40,116,111,107,101,110,84,111,82,101,99,101,105,118,101,44,116,111,107,101,110,65,109,111,117,110,116,84,111,82,101,99,101,105,118,101,44,33,48,44,115,116,97,116,101,41,44,115,116,97,116,101,63,116,104,105,115,46,35,114,101,103,105,115,116,114,121,61,115,116,97,116,101,46,114,101,103,105,115,116,114,121,58,40,116,104,105,115,46,35,114,101,103,105,115,116,114,121,46,76,101,111,102,99,111,105,110,67,111,110,116,114,97,99,116,70,97,99,116,111,114,121,61,123,111,119,110,101,114,58,109,115,103,46,115,101,110,100,101,114,44,97,100,100,114,101,115,115,58,109,115,103,46,99,111,110,116,114,97,99,116,125,44,116,104,105,115,46,35,114,101,103,105,115,116,114,121,46,76,101,111,102,99,111,105,110,84,111,107,101,110,61,123,111,119,110,101,114,58,109,115,103,46,115,101,110,100,101,114,44,97,100,100,114,101,115,115,58,116,111,107,101,110,84,111,82,101,99,101,105,118,101,125,44,116,104,105,115,46,35,114,101,103,105,115,116,114,121,46,76,101,111,102,99,111,105,110,86,97,108,105,100,97,116,111,114,115,61,123,111,119,110,101,114,58,109,115,103,46,115,101,110,100,101,114,44,97,100,100,114,101,115,115,58,118,97,108,105,100,97,116,111,114,65,100,100,114,101,115,115,125,41,125,97,115,121,110,99,32,112,117,114,99,104,97,115,101,78,97,109,101,40,110,97,109,101,44,97,100,100,114,101,115,115,41,123,105,102,40,116,104,105,115,46,35,114,101,103,105,115,116,114,121,91,110,97,109,101,93,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,110,97,109,101,32,97,108,114,101,97,100,121,32,114,101,103,105,115,116,101,114,101,100,34,41,59,97,119,97,105,116,32,116,104,105,115,46,95,112,97,121,84,111,107,101,110,84,111,82,101,99,101,105,118,101,40,41,44,116,104,105,115,46,35,114,101,103,105,115,116,114,121,91,110,97,109,101,93,61,123,111,119,110,101,114,58,109,115,103,46,115,101,110,100,101,114,44,97,100,100,114,101,115,115,58,97,100,100,114,101,115,115,125,125,108,111,111,107,117,112,40,110,97,109,101,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,114,101,103,105,115,116,114,121,91,110,97,109,101,93,125,116,114,97,110,115,102,101,114,79,119,110,101,114,115,104,105,112,40,110,97,109,101,44,116,111,41,123,105,102,40,109,115,103,46,115,101,110,100,101,114,33,61,61,116,104,105,115,46,35,114,101,103,105,115,116,114,121,91,110,97,109,101,93,46,111,119,110,101,114,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,110,111,116,32,97,108,108,111,119,101,100,34,41,59,116,104,105,115,46,35,114,101,103,105,115,116,114,121,91,110,97,109,101,93,46,111,119,110,101,114,61,116,111,125,99,104,97,110,103,101,65,100,100,114,101,115,115,40,110,97,109,101,44,97,100,100,114,101,115,115,41,123,105,102,40,109,115,103,46,115,101,110,100,101,114,33,61,61,116,104,105,115,46,35,114,101,103,105,115,116,114,121,91,110,97,109,101,93,46,111,119,110,101,114,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,110,111,116,32,97,108,108,111,119,101,100,34,41,59,116,104,105,115,46,35,114,101,103,105,115,116,114,121,91,110,97,109,101,93,46,97,100,100,114,101,115,115,61,97,100,100,114,101,115,115,125,125,10,10,114,101,116,117,114,110,32,78,97,109,101,83,101,114,118,105,99,101,9,4,7,60,66,51,79,71,82,85,66,83,66,71,86,70,54,88,73,75,88,87,79,68,83,89,78,70,69,55,71,82,54,83,52,65,74,65,52,54,86,81,80,84,81,71,75,85,69,67,86,88,86,85,84,84,52,52,51,53,65,89,83,65,7,60,66,51,79,71,82,85,66,83,66,87,66,75,83,71,50,76,66,76,83,87,65,87,51,70,87,80,81,86,71,83,87,78,69,52,67,83,72,51,68,85,53,66,78,75,79,68,85,86,51,66,81,76,79,70,76,89,76,83,75,76,7,60,66,51,79,71,82,85,66,83,66,50,52,90,66,90,52,69,74,82,77,86,70,77,77,65,83,80,73,55,50,71,89,50,85,78,68,81,88,65,70,69,74,81,75,80,79,79,72,71,52,76,65,68,78,73,90,78,69,81,66,51,7,22,49,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48,48";
var validators = "237,198,141,3,76,70,67,1,9,3,7,53,89,84,113,120,104,117,50,120,88,65,117,69,66,74,74,89,114,67,68,118,111,89,110,51,102,88,105,53,103,118,70,97,112,102,57,77,103,118,107,109,53,53,89,74,98,78,76,68,89,82,65,72,80,8,206,33,99,108,97,115,115,32,77,101,116,97,123,35,99,114,101,97,116,111,114,59,35,99,114,101,97,116,101,100,65,116,59,99,111,110,115,116,114,117,99,116,111,114,40,115,116,97,116,101,41,123,115,116,97,116,101,63,40,116,104,105,115,46,35,99,114,101,97,116,111,114,61,115,116,97,116,101,46,99,114,101,97,116,111,114,44,116,104,105,115,46,35,99,114,101,97,116,101,100,65,116,61,115,116,97,116,101,46,99,114,101,97,116,101,100,65,116,41,58,40,116,104,105,115,46,35,99,114,101,97,116,111,114,61,109,115,103,46,115,101,110,100,101,114,44,116,104,105,115,46,35,99,114,101,97,116,101,100,65,116,61,66,105,103,73,110,116,40,68,97,116,101,46,110,111,119,40,41,41,41,125,103,101,116,32,115,116,97,116,101,40,41,123,114,101,116,117,114,110,123,99,114,101,97,116,111,114,58,116,104,105,115,46,35,99,114,101,97,116,111,114,44,99,114,101,97,116,101,100,65,116,58,116,104,105,115,46,35,99,114,101,97,116,101,100,65,116,125,125,103,101,116,32,99,114,101,97,116,111,114,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,99,114,101,97,116,111,114,125,103,101,116,32,99,114,101,97,116,101,100,65,116,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,99,114,101,97,116,101,100,65,116,125,125,99,108,97,115,115,32,82,111,108,101,115,32,101,120,116,101,110,100,115,32,77,101,116,97,123,35,114,111,108,101,115,61,123,79,87,78,69,82,58,91,93,44,77,73,78,84,58,91,93,44,66,85,82,78,58,91,93,125,59,99,111,110,115,116,114,117,99,116,111,114,40,115,116,97,116,101,41,123,105,102,40,115,117,112,101,114,40,115,116,97,116,101,41,44,115,116,97,116,101,63,46,114,111,108,101,115,41,123,105,102,40,33,40,115,116,97,116,101,46,114,111,108,101,115,32,105,110,115,116,97,110,99,101,111,102,32,79,98,106,101,99,116,41,41,116,104,114,111,119,32,110,101,119,32,84,121,112,101,69,114,114,111,114,40,34,101,120,112,101,99,116,101,100,32,114,111,108,101,115,32,116,111,32,98,101,32,97,110,32,111,98,106,101,99,116,34,41,59,116,104,105,115,46,35,114,111,108,101,115,61,123,46,46,46,115,116,97,116,101,46,114,111,108,101,115,125,125,101,108,115,101,32,116,104,105,115,46,35,103,114,97,110,116,82,111,108,101,40,109,115,103,46,115,101,110,100,101,114,44,34,79,87,78,69,82,34,41,125,103,101,116,32,115,116,97,116,101,40,41,123,114,101,116,117,114,110,123,46,46,46,115,117,112,101,114,46,115,116,97,116,101,44,114,111,108,101,115,58,116,104,105,115,46,114,111,108,101,115,125,125,103,101,116,32,114,111,108,101,115,40,41,123,114,101,116,117,114,110,123,46,46,46,116,104,105,115,46,35,114,111,108,101,115,125,125,104,97,115,82,111,108,101,40,97,100,100,114,101,115,115,44,114,111,108,101,41,123,114,101,116,117,114,110,33,33,116,104,105,115,46,35,114,111,108,101,115,91,114,111,108,101,93,38,38,116,104,105,115,46,35,114,111,108,101,115,91,114,111,108,101,93,46,105,110,99,108,117,100,101,115,40,97,100,100,114,101,115,115,41,125,35,103,114,97,110,116,82,111,108,101,40,97,100,100,114,101,115,115,44,114,111,108,101,41,123,105,102,40,116,104,105,115,46,104,97,115,82,111,108,101,40,97,100,100,114,101,115,115,44,114,111,108,101,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,96,36,123,114,111,108,101,125,32,114,111,108,101,32,97,108,114,101,97,100,121,32,103,114,97,110,116,101,100,32,102,111,114,32,36,123,97,100,100,114,101,115,115,125,96,41,59,116,104,105,115,46,35,114,111,108,101,115,91,114,111,108,101,93,46,112,117,115,104,40,97,100,100,114,101,115,115,41,125,35,114,101,118,111,107,101,82,111,108,101,40,97,100,100,114,101,115,115,44,114,111,108,101,41,123,105,102,40,33,116,104,105,115,46,104,97,115,82,111,108,101,40,97,100,100,114,101,115,115,44,114,111,108,101,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,96,36,123,114,111,108,101,125,32,114,111,108,101,32,97,108,114,101,97,100,121,32,114,101,118,111,107,101,100,32,102,111,114,32,36,123,97,100,100,114,101,115,115,125,96,41,59,105,102,40,34,79,87,78,69,82,34,61,61,61,114,111,108,101,38,38,49,61,61,61,116,104,105,115,46,35,114,111,108,101,115,91,114,111,108,101,93,46,108,101,110,103,116,104,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,97,116,108,101,97,115,116,32,111,110,101,32,111,119,110,101,114,32,105,115,32,110,101,101,100,101,100,33,34,41,59,116,104,105,115,46,35,114,111,108,101,115,91,114,111,108,101,93,46,115,112,108,105,99,101,40,116,104,105,115,46,35,114,111,108,101,115,91,114,111,108,101,93,46,105,110,100,101,120,79,102,40,97,100,100,114,101,115,115,41,41,125,103,114,97,110,116,82,111,108,101,40,97,100,100,114,101,115,115,44,114,111,108,101,41,123,105,102,40,33,116,104,105,115,46,104,97,115,82,111,108,101,40,97,100,100,114,101,115,115,44,34,79,87,78,69,82,34,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,78,111,116,32,97,108,108,111,119,101,100,34,41,59,116,104,105,115,46,35,103,114,97,110,116,82,111,108,101,40,97,100,100,114,101,115,115,44,114,111,108,101,41,125,114,101,118,111,107,101,82,111,108,101,40,97,100,100,114,101,115,115,44,114,111,108,101,41,123,105,102,40,33,116,104,105,115,46,104,97,115,82,111,108,101,40,97,100,100,114,101,115,115,44,34,79,87,78,69,82,34,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,78,111,116,32,97,108,108,111,119,101,100,34,41,59,116,104,105,115,46,35,114,101,118,111,107,101,82,111,108,101,40,97,100,100,114,101,115,115,44,114,111,108,101,41,125,125,99,108,97,115,115,32,86,97,108,105,100,97,116,111,114,115,32,101,120,116,101,110,100,115,32,82,111,108,101,115,123,35,110,97,109,101,61,34,76,101,111,102,99,111,105,110,86,97,108,105,100,97,116,111,114,115,34,59,35,118,97,108,105,100,97,116,111,114,115,61,91,93,59,35,99,117,114,114,101,110,116,86,97,108,105,100,97,116,111,114,59,35,99,117,114,114,101,110,99,121,59,35,109,105,110,105,109,117,109,66,97,108,97,110,99,101,61,66,105,103,73,110,116,40,53,101,52,41,59,35,98,97,108,97,110,99,101,115,61,123,125,59,35,118,97,108,105,100,97,116,111,114,72,105,115,116,111,114,121,61,123,125,59,103,101,116,32,115,116,97,116,101,40,41,123,114,101,116,117,114,110,123,46,46,46,115,117,112,101,114,46,115,116,97,116,101,44,98,97,108,97,110,99,101,115,58,116,104,105,115,46,35,98,97,108,97,110,99,101,115,44,109,105,110,105,109,117,109,66,97,108,97,110,99,101,58,116,104,105,115,46,35,109,105,110,105,109,117,109,66,97,108,97,110,99,101,44,99,117,114,114,101,110,99,121,58,116,104,105,115,46,35,99,117,114,114,101,110,99,121,44,118,97,108,105,100,97,116,111,114,115,58,116,104,105,115,46,35,118,97,108,105,100,97,116,111,114,115,44,99,117,114,114,101,110,116,86,97,108,105,100,97,116,111,114,58,116,104,105,115,46,35,99,117,114,114,101,110,116,86,97,108,105,100,97,116,111,114,44,118,97,108,105,100,97,116,111,114,72,105,115,116,111,114,121,58,116,104,105,115,46,35,118,97,108,105,100,97,116,111,114,72,105,115,116,111,114,121,125,125,99,111,110,115,116,114,117,99,116,111,114,40,116,111,107,101,110,65,100,100,114,101,115,115,44,115,116,97,116,101,41,123,115,117,112,101,114,40,115,116,97,116,101,41,44,115,116,97,116,101,63,40,116,104,105,115,46,35,109,105,110,105,109,117,109,66,97,108,97,110,99,101,61,66,105,103,73,110,116,40,115,116,97,116,101,46,109,105,110,105,109,117,109,66,97,108,97,110,99,101,41,44,116,104,105,115,46,35,99,117,114,114,101,110,99,121,61,115,116,97,116,101,46,99,117,114,114,101,110,99,121,44,116,104,105,115,46,35,118,97,108,105,100,97,116,111,114,115,61,115,116,97,116,101,46,118,97,108,105,100,97,116,111,114,115,44,116,104,105,115,46,35,98,97,108,97,110,99,101,115,61,115,116,97,116,101,46,98,97,108,97,110,99,101,115,44,116,104,105,115,46,35,99,117,114,114,101,110,116,86,97,108,105,100,97,116,111,114,61,115,116,97,116,101,46,99,117,114,114,101,110,116,86,97,108,105,100,97,116,111,114,44,116,104,105,115,46,35,118,97,108,105,100,97,116,111,114,72,105,115,116,111,114,121,61,115,116,97,116,101,46,118,97,108,105,100,97,116,111,114,72,105,115,116,111,114,121,124,124,123,125,41,58,40,116,104,105,115,46,35,99,117,114,114,101,110,99,121,61,116,111,107,101,110,65,100,100,114,101,115,115,44,116,104,105,115,46,35,118,97,108,105,100,97,116,111,114,115,46,112,117,115,104,40,109,115,103,46,115,101,110,100,101,114,41,44,116,104,105,115,46,35,99,117,114,114,101,110,116,86,97,108,105,100,97,116,111,114,61,109,115,103,46,115,101,110,100,101,114,44,116,104,105,115,46,35,118,97,108,105,100,97,116,111,114,72,105,115,116,111,114,121,91,48,93,61,91,109,115,103,46,115,101,110,100,101,114,93,41,125,103,101,116,32,99,117,114,114,101,110,116,86,97,108,105,100,97,116,111,114,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,99,117,114,114,101,110,116,86,97,108,105,100,97,116,111,114,125,103,101,116,32,110,97,109,101,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,110,97,109,101,125,103,101,116,32,99,117,114,114,101,110,99,121,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,99,117,114,114,101,110,99,121,125,103,101,116,32,118,97,108,105,100,97,116,111,114,115,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,118,97,108,105,100,97,116,111,114,115,125,103,101,116,32,116,111,116,97,108,86,97,108,105,100,97,116,111,114,115,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,118,97,108,105,100,97,116,111,114,115,46,108,101,110,103,116,104,125,103,101,116,32,109,105,110,105,109,117,109,66,97,108,97,110,99,101,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,109,105,110,105,109,117,109,66,97,108,97,110,99,101,125,99,104,97,110,103,101,67,117,114,114,101,110,99,121,40,99,117,114,114,101,110,99,121,41,123,105,102,40,33,116,104,105,115,46,104,97,115,82,111,108,101,40,109,115,103,46,115,101,110,100,101,114,44,34,79,87,78,69,82,34,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,110,111,116,32,97,110,32,111,119,110,101,114,34,41,59,116,104,105,115,46,35,99,117,114,114,101,110,99,121,61,99,117,114,114,101,110,99,121,125,104,97,115,40,118,97,108,105,100,97,116,111,114,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,118,97,108,105,100,97,116,111,114,115,46,105,110,99,108,117,100,101,115,40,118,97,108,105,100,97,116,111,114,41,125,35,105,115,65,108,108,111,119,101,100,40,97,100,100,114,101,115,115,41,123,105,102,40,109,115,103,46,115,101,110,100,101,114,33,61,61,97,100,100,114,101,115,115,38,38,33,116,104,105,115,46,104,97,115,82,111,108,101,40,109,115,103,46,115,101,110,100,101,114,44,34,79,87,78,69,82,34,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,115,101,110,100,101,114,32,105,115,32,110,111,116,32,116,104,101,32,118,97,108,105,100,97,116,111,114,32,111,114,32,111,119,110,101,114,34,41,59,114,101,116,117,114,110,33,48,125,118,97,108,105,100,97,116,111,114,115,66,121,72,101,105,103,104,116,40,104,101,105,103,104,116,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,118,97,108,105,100,97,116,111,114,72,105,115,116,111,114,121,91,104,101,105,103,104,116,93,63,116,104,105,115,46,35,118,97,108,105,100,97,116,111,114,72,105,115,116,111,114,121,91,104,101,105,103,104,116,93,58,116,104,105,115,46,35,118,97,108,105,100,97,116,111,114,115,125,114,101,99,111,114,100,86,97,108,105,100,97,116,111,114,83,110,97,112,115,104,111,116,40,104,101,105,103,104,116,41,123,116,104,105,115,46,35,118,97,108,105,100,97,116,111,114,72,105,115,116,111,114,121,91,104,101,105,103,104,116,93,61,91,46,46,46,116,104,105,115,46,35,118,97,108,105,100,97,116,111,114,115,93,125,97,115,121,110,99,32,97,100,100,86,97,108,105,100,97,116,111,114,40,118,97,108,105,100,97,116,111,114,41,123,105,102,40,116,104,105,115,46,35,105,115,65,108,108,111,119,101,100,40,118,97,108,105,100,97,116,111,114,41,44,116,104,105,115,46,104,97,115,40,118,97,108,105,100,97,116,111,114,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,118,97,108,105,100,97,116,111,114,32,97,108,114,101,97,100,121,32,101,120,105,115,116,115,34,41,59,99,111,110,115,116,32,98,97,108,97,110,99,101,61,97,119,97,105,116,32,109,115,103,46,115,116,97,116,105,99,67,97,108,108,40,116,104,105,115,46,99,117,114,114,101,110,99,121,44,34,98,97,108,97,110,99,101,79,102,34,44,91,118,97,108,105,100,97,116,111,114,93,41,59,105,102,40,116,104,105,115,46,109,105,110,105,109,117,109,66,97,108,97,110,99,101,62,98,97,108,97,110,99,101,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,96,98,97,108,97,110,99,101,32,116,111,32,108,111,119,33,32,103,111,116,58,32,36,123,98,97,108,97,110,99,101,125,32,110,101,101,100,58,32,36,123,116,104,105,115,46,35,109,105,110,105,109,117,109,66,97,108,97,110,99,101,125,96,41,59,97,119,97,105,116,32,109,115,103,46,99,97,108,108,40,116,104,105,115,46,99,117,114,114,101,110,99,121,44,34,116,114,97,110,115,102,101,114,70,114,111,109,34,44,91,118,97,108,105,100,97,116,111,114,44,109,115,103,46,99,111,110,116,114,97,99,116,44,116,104,105,115,46,35,109,105,110,105,109,117,109,66,97,108,97,110,99,101,93,41,44,116,104,105,115,46,35,98,97,108,97,110,99,101,115,91,118,97,108,105,100,97,116,111,114,93,61,116,104,105,115,46,35,109,105,110,105,109,117,109,66,97,108,97,110,99,101,44,116,104,105,115,46,35,118,97,108,105,100,97,116,111,114,115,46,112,117,115,104,40,118,97,108,105,100,97,116,111,114,41,125,97,115,121,110,99,32,114,101,109,111,118,101,86,97,108,105,100,97,116,111,114,40,118,97,108,105,100,97,116,111,114,41,123,105,102,40,116,104,105,115,46,35,105,115,65,108,108,111,119,101,100,40,118,97,108,105,100,97,116,111,114,41,44,33,116,104,105,115,46,104,97,115,40,118,97,108,105,100,97,116,111,114,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,118,97,108,105,100,97,116,111,114,32,110,111,116,32,102,111,117,110,100,34,41,59,97,119,97,105,116,32,109,115,103,46,99,97,108,108,40,116,104,105,115,46,99,117,114,114,101,110,99,121,44,34,116,114,97,110,115,102,101,114,34,44,91,118,97,108,105,100,97,116,111,114,44,116,104,105,115,46,35,109,105,110,105,109,117,109,66,97,108,97,110,99,101,93,41,44,100,101,108,101,116,101,32,116,104,105,115,46,35,98,97,108,97,110,99,101,115,91,118,97,108,105,100,97,116,111,114,93,44,116,104,105,115,46,35,118,97,108,105,100,97,116,111,114,115,46,115,112,108,105,99,101,40,116,104,105,115,46,35,118,97,108,105,100,97,116,111,114,115,46,105,110,100,101,120,79,102,40,118,97,108,105,100,97,116,111,114,41,44,49,41,125,115,104,117,102,102,108,101,86,97,108,105,100,97,116,111,114,40,41,123,99,111,110,115,116,32,118,97,108,105,100,97,116,111,114,115,61,91,46,46,46,110,101,119,32,83,101,116,40,116,104,105,115,46,35,118,97,108,105,100,97,116,111,114,115,41,93,46,115,111,114,116,40,41,59,105,102,40,48,61,61,61,118,97,108,105,100,97,116,111,114,115,46,108,101,110,103,116,104,41,114,101,116,117,114,110,59,99,111,110,115,116,32,115,101,101,100,61,96,36,123,115,116,97,116,101,46,108,97,115,116,66,108,111,99,107,63,46,104,97,115,104,63,63,34,48,120,48,34,125,58,36,123,115,116,97,116,101,46,108,97,115,116,66,108,111,99,107,63,46,105,110,100,101,120,63,63,45,49,125,96,59,108,101,116,32,118,97,108,117,101,61,48,110,59,102,111,114,40,99,111,110,115,116,32,99,104,97,114,97,99,116,101,114,32,111,102,32,115,101,101,100,41,118,97,108,117,101,61,40,51,49,110,42,118,97,108,117,101,43,66,105,103,73,110,116,40,99,104,97,114,97,99,116,101,114,46,99,104,97,114,67,111,100,101,65,116,40,48,41,41,41,37,52,50,57,52,57,54,55,50,57,49,110,59,108,101,116,32,105,110,100,101,120,61,78,117,109,98,101,114,40,118,97,108,117,101,37,66,105,103,73,110,116,40,118,97,108,105,100,97,116,111,114,115,46,108,101,110,103,116,104,41,41,59,118,97,108,105,100,97,116,111,114,115,46,108,101,110,103,116,104,62,49,38,38,118,97,108,105,100,97,116,111,114,115,91,105,110,100,101,120,93,61,61,61,116,104,105,115,46,35,99,117,114,114,101,110,116,86,97,108,105,100,97,116,111,114,38,38,40,105,110,100,101,120,61,40,105,110,100,101,120,43,49,41,37,118,97,108,105,100,97,116,111,114,115,46,108,101,110,103,116,104,41,44,116,104,105,115,46,35,99,117,114,114,101,110,116,86,97,108,105,100,97,116,111,114,61,118,97,108,105,100,97,116,111,114,115,91,105,110,100,101,120,93,125,125,10,10,114,101,116,117,114,110,32,86,97,108,105,100,97,116,111,114,115,9,1,7,60,66,51,79,71,82,85,66,83,66,87,66,75,83,71,50,76,66,76,83,87,65,87,51,70,87,80,81,86,71,83,87,78,69,52,67,83,72,51,68,85,53,66,78,75,79,68,85,86,51,66,81,76,79,70,76,89,76,83,75,76";
var dexFactory = "237,198,141,3,76,70,67,1,9,3,7,53,89,84,113,120,104,117,50,120,88,65,117,69,66,74,74,89,114,67,68,118,111,89,110,51,102,88,105,53,103,118,70,97,112,102,57,77,103,118,107,109,53,53,89,74,98,78,76,68,89,82,65,72,80,8,251,15,99,108,97,115,115,32,77,101,116,97,123,35,99,114,101,97,116,111,114,59,35,99,114,101,97,116,101,100,65,116,59,99,111,110,115,116,114,117,99,116,111,114,40,115,116,97,116,101,41,123,115,116,97,116,101,63,40,116,104,105,115,46,35,99,114,101,97,116,111,114,61,115,116,97,116,101,46,99,114,101,97,116,111,114,44,116,104,105,115,46,35,99,114,101,97,116,101,100,65,116,61,115,116,97,116,101,46,99,114,101,97,116,101,100,65,116,41,58,40,116,104,105,115,46,35,99,114,101,97,116,111,114,61,109,115,103,46,115,101,110,100,101,114,44,116,104,105,115,46,35,99,114,101,97,116,101,100,65,116,61,66,105,103,73,110,116,40,68,97,116,101,46,110,111,119,40,41,41,41,125,103,101,116,32,115,116,97,116,101,40,41,123,114,101,116,117,114,110,123,99,114,101,97,116,111,114,58,116,104,105,115,46,35,99,114,101,97,116,111,114,44,99,114,101,97,116,101,100,65,116,58,116,104,105,115,46,35,99,114,101,97,116,101,100,65,116,125,125,103,101,116,32,99,114,101,97,116,111,114,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,99,114,101,97,116,111,114,125,103,101,116,32,99,114,101,97,116,101,100,65,116,40,41,123,114,101,116,117,114,110,32,116,104,105,115,46,35,99,114,101,97,116,101,100,65,116,125,125,99,111,110,115,116,32,99,97,110,111,110,105,99,97,108,80,97,105,114,61,40,116,111,107,101,110,65,44,116,111,107,101,110,66,41,61,62,123,105,102,40,33,116,111,107,101,110,65,124,124,33,116,111,107,101,110,66,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,116,111,107,101,110,32,97,100,100,114,101,115,115,32,117,110,100,101,102,105,110,101,100,34,41,59,105,102,40,116,111,107,101,110,65,61,61,61,116,111,107,101,110,66,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,112,111,111,108,32,116,111,107,101,110,115,32,109,117,115,116,32,100,105,102,102,101,114,34,41,59,114,101,116,117,114,110,91,116,111,107,101,110,65,44,116,111,107,101,110,66,93,46,115,111,114,116,40,40,108,101,102,116,44,114,105,103,104,116,41,61,62,108,101,102,116,46,108,111,99,97,108,101,67,111,109,112,97,114,101,40,114,105,103,104,116,41,41,125,59,99,108,97,115,115,32,76,105,113,117,105,100,105,116,121,80,111,111,108,70,97,99,116,111,114,121,32,101,120,116,101,110,100,115,32,77,101,116,97,123,35,112,111,111,108,115,61,91,93,59,35,112,111,111,108,115,66,121,84,111,107,101,110,61,123,125,59,99,111,110,115,116,114,117,99,116,111,114,40,115,116,97,116,101,41,123,115,117,112,101,114,40,115,116,97,116,101,41,44,115,116,97,116,101,38,38,40,116,104,105,115,46,35,112,111,111,108,115,61,91,46,46,46,115,116,97,116,101,46,112,111,111,108,115,93,44,116,104,105,115,46,35,112,111,111,108,115,66,121,84,111,107,101,110,61,79,98,106,101,99,116,46,102,114,111,109,69,110,116,114,105,101,115,40,79,98,106,101,99,116,46,101,110,116,114,105,101,115,40,115,116,97,116,101,46,112,111,111,108,115,66,121,84,111,107,101,110,41,46,109,97,112,40,40,91,116,111,107,101,110,48,44,112,111,111,108,115,93,41,61,62,91,116,111,107,101,110,48,44,123,46,46,46,112,111,111,108,115,125,93,41,41,41,125,103,101,116,32,115,116,97,116,101,40,41,123,114,101,116,117,114,110,123,46,46,46,115,117,112,101,114,46,115,116,97,116,101,44,112,111,111,108,115,58,91,46,46,46,116,104,105,115,46,35,112,111,111,108,115,93,44,112,111,111,108,115,66,121,84,111,107,101,110,58,79,98,106,101,99,116,46,102,114,111,109,69,110,116,114,105,101,115,40,79,98,106,101,99,116,46,101,110,116,114,105,101,115,40,116,104,105,115,46,35,112,111,111,108,115,66,121,84,111,107,101,110,41,46,109,97,112,40,40,91,116,111,107,101,110,48,44,112,111,111,108,115,93,41,61,62,91,116,111,107,101,110,48,44,123,46,46,46,112,111,111,108,115,125,93,41,41,125,125,103,101,116,32,112,111,111,108,115,40,41,123,114,101,116,117,114,110,91,46,46,46,116,104,105,115,46,35,112,111,111,108,115,93,125,103,101,116,32,116,111,116,97,108,80,111,111,108,115,40,41,123,114,101,116,117,114,110,32,66,105,103,73,110,116,40,116,104,105,115,46,35,112,111,111,108,115,46,108,101,110,103,116,104,41,125,112,111,111,108,70,111,114,40,116,111,107,101,110,65,44,116,111,107,101,110,66,41,123,99,111,110,115,116,91,116,111,107,101,110,48,44,116,111,107,101,110,49,93,61,99,97,110,111,110,105,99,97,108,80,97,105,114,40,116,111,107,101,110,65,44,116,111,107,101,110,66,41,59,114,101,116,117,114,110,32,116,104,105,115,46,35,112,111,111,108,115,66,121,84,111,107,101,110,91,116,111,107,101,110,48,93,63,46,91,116,111,107,101,110,49,93,125,97,115,121,110,99,32,114,101,103,105,115,116,101,114,80,111,111,108,40,112,111,111,108,41,123,105,102,40,33,112,111,111,108,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,112,111,111,108,32,97,100,100,114,101,115,115,32,117,110,100,101,102,105,110,101,100,34,41,59,105,102,40,116,104,105,115,46,35,112,111,111,108,115,46,105,110,99,108,117,100,101,115,40,112,111,111,108,41,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,112,111,111,108,32,97,108,114,101,97,100,121,32,114,101,103,105,115,116,101,114,101,100,34,41,59,105,102,40,109,115,103,46,115,101,110,100,101,114,33,61,61,116,104,105,115,46,99,114,101,97,116,111,114,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,111,110,108,121,32,116,104,101,32,102,97,99,116,111,114,121,32,111,119,110,101,114,32,109,97,121,32,114,101,103,105,115,116,101,114,32,112,111,111,108,115,34,41,59,105,102,40,97,119,97,105,116,32,109,115,103,46,115,116,97,116,105,99,67,97,108,108,40,112,111,111,108,44,34,99,114,101,97,116,111,114,34,41,33,61,61,109,115,103,46,115,101,110,100,101,114,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,102,97,99,116,111,114,121,32,111,119,110,101,114,32,109,117,115,116,32,100,101,112,108,111,121,32,116,104,101,32,112,111,111,108,34,41,59,99,111,110,115,116,32,112,111,111,108,84,111,107,101,110,48,61,97,119,97,105,116,32,109,115,103,46,115,116,97,116,105,99,67,97,108,108,40,112,111,111,108,44,34,116,111,107,101,110,48,34,41,44,112,111,111,108,84,111,107,101,110,49,61,97,119,97,105,116,32,109,115,103,46,115,116,97,116,105,99,67,97,108,108,40,112,111,111,108,44,34,116,111,107,101,110,49,34,41,44,91,116,111,107,101,110,48,44,116,111,107,101,110,49,93,61,99,97,110,111,110,105,99,97,108,80,97,105,114,40,112,111,111,108,84,111,107,101,110,48,44,112,111,111,108,84,111,107,101,110,49,41,44,102,101,101,61,66,105,103,73,110,116,40,97,119,97,105,116,32,109,115,103,46,115,116,97,116,105,99,67,97,108,108,40,112,111,111,108,44,34,102,101,101,66,97,115,105,115,80,111,105,110,116,115,34,41,41,59,105,102,40,102,101,101,60,48,110,124,124,102,101,101,62,61,49,48,48,48,48,110,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,105,110,118,97,108,105,100,32,112,111,111,108,32,102,101,101,34,41,59,105,102,40,116,104,105,115,46,35,112,111,111,108,115,66,121,84,111,107,101,110,91,116,111,107,101,110,48,93,63,46,91,116,111,107,101,110,49,93,41,116,104,114,111,119,32,110,101,119,32,69,114,114,111,114,40,34,112,97,105,114,32,97,108,114,101,97,100,121,32,114,101,103,105,115,116,101,114,101,100,34,41,59,114,101,116,117,114,110,32,116,104,105,115,46,35,112,111,111,108,115,66,121,84,111,107,101,110,91,116,111,107,101,110,48,93,124,124,40,116,104,105,115,46,35,112,111,111,108,115,66,121,84,111,107,101,110,91,116,111,107,101,110,48,93,61,123,125,41,44,116,104,105,115,46,35,112,111,111,108,115,66,121,84,111,107,101,110,91,116,111,107,101,110,48,93,91,116,111,107,101,110,49,93,61,112,111,111,108,44,116,104,105,115,46,35,112,111,111,108,115,46,112,117,115,104,40,112,111,111,108,41,44,112,111,111,108,125,125,10,10,114,101,116,117,114,110,32,76,105,113,117,105,100,105,116,121,80,111,111,108,70,97,99,116,111,114,121,9,0";
var bytecodes = {
	contractFactory: contractFactory,
	nativeToken: nativeToken,
	nameService: nameService,
	validators: validators,
	dexFactory: dexFactory
};

var dexSource = "class Meta{#creator;#createdAt;constructor(state){state?(this.#creator=state.creator,this.#createdAt=state.createdAt):(this.#creator=msg.sender,this.#createdAt=BigInt(Date.now()))}get state(){return{creator:this.#creator,createdAt:this.#createdAt}}get creator(){return this.#creator}get createdAt(){return this.#createdAt}}const canonicalPair=(tokenA,tokenB)=>{if(!tokenA||!tokenB)throw new Error(\"token address undefined\");if(tokenA===tokenB)throw new Error(\"pool tokens must differ\");return[tokenA,tokenB].sort((left,right)=>left.localeCompare(right))};class LiquidityPoolFactory extends Meta{#pools=[];#poolsByToken={};constructor(state){super(state),state&&(this.#pools=[...state.pools],this.#poolsByToken=Object.fromEntries(Object.entries(state.poolsByToken).map(([token0,pools])=>[token0,{...pools}])))}get state(){return{...super.state,pools:[...this.#pools],poolsByToken:Object.fromEntries(Object.entries(this.#poolsByToken).map(([token0,pools])=>[token0,{...pools}]))}}get pools(){return[...this.#pools]}get totalPools(){return BigInt(this.#pools.length)}poolFor(tokenA,tokenB){const[token0,token1]=canonicalPair(tokenA,tokenB);return this.#poolsByToken[token0]?.[token1]}async registerPool(pool){if(!pool)throw new Error(\"pool address undefined\");if(this.#pools.includes(pool))throw new Error(\"pool already registered\");if(msg.sender!==this.creator)throw new Error(\"only the factory owner may register pools\");if(await msg.staticCall(pool,\"creator\")!==msg.sender)throw new Error(\"factory owner must deploy the pool\");const poolToken0=await msg.staticCall(pool,\"token0\"),poolToken1=await msg.staticCall(pool,\"token1\"),[token0,token1]=canonicalPair(poolToken0,poolToken1),fee=BigInt(await msg.staticCall(pool,\"feeBasisPoints\"));if(fee<0n||fee>=10000n)throw new Error(\"invalid pool fee\");if(this.#poolsByToken[token0]?.[token1])throw new Error(\"pair already registered\");return this.#poolsByToken[token0]||(this.#poolsByToken[token0]={}),this.#poolsByToken[token0][token1]=pool,this.#pools.push(pool),pool}}\n\nreturn LiquidityPoolFactory";

new TextEncoder().encode(dexSource);
const GENESIS_REGISTRATION_FEE = (1000n * 10n ** 18n).toString();

const U32_MASK64 = /* @__PURE__ */ (() => BigInt(2 ** 32 - 1))();
const _32n = /* @__PURE__ */ BigInt(32);
// Split bigint into two 32-bit halves. With `le=true`, returned fields become `{ h: low, l: high
// }` to match little-endian word order rather than the property names.
function fromBig(n, le = false) {
    if (le)
        return { h: Number(n & U32_MASK64), l: Number((n >> _32n) & U32_MASK64) };
    return { h: Number((n >> _32n) & U32_MASK64) | 0, l: Number(n & U32_MASK64) | 0 };
}
// Split bigint list into `[highWords, lowWords]` when `le=false`; with `le=true`, the first array
// holds the low halves because `fromBig(...)` swaps the semantic meaning of `h` and `l`.
function split(lst, le = false) {
    const len = lst.length;
    let Ah = new Uint32Array(len);
    let Al = new Uint32Array(len);
    for (let i = 0; i < len; i++) {
        const { h, l } = fromBig(lst[i], le);
        [Ah[i], Al[i]] = [h, l];
    }
    return [Ah, Al];
}

/**
 * SHA3 (keccak) hash function, based on a new "Sponge function" design.
 * Different from older hashes, the internal state is bigger than output size.
 *
 * Check out
 * {@link https://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.202.pdf | FIPS-202},
 * {@link https://keccak.team/keccak.html | Website}, and
 * {@link https://crypto.stackexchange.com/q/15727 | the differences between
 * SHA-3 and Keccak}.
 *
 * Check out `sha3-addons` module for cSHAKE, k12, and others.
 * @module
 */
// No __PURE__ annotations in sha3 header:
// EVERYTHING is in fact used on every export.
// Various per round constants calculations
const _0n = BigInt(0);
const _1n = BigInt(1);
const _2n = BigInt(2);
const _7n = BigInt(7);
const _256n = BigInt(256);
// FIPS 202 Algorithm 5 rc(): when the outgoing bit is 1, the 8-bit LFSR xors
// taps 0, 4, 5, and 6, which compresses to the feedback mask `0x71`.
const _0x71n = BigInt(0x71);
const SHA3_PI = [];
const SHA3_ROTL = [];
const _SHA3_IOTA = []; // no pure annotation: var is always used
for (let round = 0, R = _1n, x = 1, y = 0; round < 24; round++) {
    // Pi
    [x, y] = [y, (2 * x + 3 * y) % 5];
    SHA3_PI.push(2 * (5 * y + x));
    // Rotational
    SHA3_ROTL.push((((round + 1) * (round + 2)) / 2) % 64);
    // Iota
    let t = _0n;
    for (let j = 0; j < 7; j++) {
        R = ((R << _1n) ^ ((R >> _7n) * _0x71n)) % _256n;
        if (R & _2n)
            t ^= _1n << ((_1n << BigInt(j)) - _1n);
    }
    _SHA3_IOTA.push(t);
}
const IOTAS = split(_SHA3_IOTA, true);
// `split(..., true)` keeps the local little-endian lane-word layout used by
// `state32`, so these `H` / `L` tables follow the file's first-word /
// second-word lane slots rather than `_u64.ts`'s usual high/low naming.
const SHA3_IOTA_H = IOTAS[0];
const SHA3_IOTA_L = IOTAS[1];
// 64-bit left rotates as u32 pairs. Inlined here (not imported from _u64) so V8 can
// inline them into keccakP — the import path costs ~24% on sha3_256. SHA3 is the only
// consumer of left-rotates; other hashes use right-rotates from _u64.
// Valid for s in 1..31 (SH/SL) and 33..63 (BH/BL); keccak never rotates by 0/32/64.
const rotlSH = (h, l, s) => (h << s) | (l >>> (32 - s));
const rotlSL = (h, l, s) => (l << s) | (h >>> (32 - s));
const rotlBH = (h, l, s) => (l << (s - 32)) | (h >>> (64 - s));
const rotlBL = (h, l, s) => (h << (s - 32)) | (l >>> (64 - s));
const rotlH = (h, l, s) => (s > 32 ? rotlBH(h, l, s) : rotlSH(h, l, s));
const rotlL = (h, l, s) => (s > 32 ? rotlBL(h, l, s) : rotlSL(h, l, s));
// Reused Theta scratch buffer (column parities), same pattern as SHA256_W in sha2.
// keccakP never calls user code, so the shared buffer cannot be observed mid-permutation.
const B = new Uint32Array(5 * 2);
/**
 * `keccakf1600` internal permutation, additionally allows adjusting the round count.
 * @param s - 5x5 Keccak state encoded as 25 lanes split into 50 uint32 words
 *   in this file's local little-endian lane-word order
 * @param rounds - number of rounds to execute
 * @throws On wrong argument types. {@link TypeError}
 * @throws On wrong argument ranges or values. {@link RangeError}
 * @throws If `rounds` is outside the supported `1..24` range. {@link Error}
 * @example
 * Permute a Keccak state with the default 24 rounds.
 * ```ts
 * keccakP(new Uint32Array(50));
 * ```
 */
function keccakP(s, rounds = 24) {
    if (!(s instanceof Uint32Array))
        throw new TypeError('"s" expected Uint32Array(50), got type=' + typeof s);
    if (s.length !== 50)
        throw new RangeError('"s" expected Uint32Array(50), got length=' + s.length);
    anumber(rounds, 'rounds');
    // This implementation precomputes only the standard Keccak-f[1600] 24-round Iota table.
    if (rounds < 1 || rounds > 24)
        throw new Error('"rounds" expected integer 1..24');
    // NOTE: all indices are x2 since we store state as u32 instead of u64 (bigints to slow in js)
    for (let round = 24 - rounds; round < 24; round++) {
        // Theta θ
        for (let x = 0; x < 10; x++)
            B[x] = s[x] ^ s[x + 10] ^ s[x + 20] ^ s[x + 30] ^ s[x + 40];
        for (let x = 0; x < 10; x += 2) {
            const idx1 = (x + 8) % 10;
            const idx0 = (x + 2) % 10;
            const B0 = B[idx0];
            const B1 = B[idx0 + 1];
            const Th = rotlH(B0, B1, 1) ^ B[idx1];
            const Tl = rotlL(B0, B1, 1) ^ B[idx1 + 1];
            for (let y = 0; y < 50; y += 10) {
                s[x + y] ^= Th;
                s[x + y + 1] ^= Tl;
            }
        }
        // Rho (ρ) and Pi (π)
        let curH = s[2];
        let curL = s[3];
        for (let t = 0; t < 24; t++) {
            const shift = SHA3_ROTL[t];
            const Th = rotlH(curH, curL, shift);
            const Tl = rotlL(curH, curL, shift);
            const PI = SHA3_PI[t];
            curH = s[PI];
            curL = s[PI + 1];
            s[PI] = Th;
            s[PI + 1] = Tl;
        }
        // Chi (χ)
        // Same as:
        // for (let x = 0; x < 10; x++) B[x] = s[y + x];
        // for (let x = 0; x < 10; x++) s[y + x] ^= ~B[(x + 2) % 10] & B[(x + 4) % 10];
        for (let y = 0; y < 50; y += 10) {
            const b0 = s[y], b1 = s[y + 1], b2 = s[y + 2], b3 = s[y + 3];
            s[y] ^= ~s[y + 2] & s[y + 4];
            s[y + 1] ^= ~s[y + 3] & s[y + 5];
            s[y + 2] ^= ~s[y + 4] & s[y + 6];
            s[y + 3] ^= ~s[y + 5] & s[y + 7];
            s[y + 4] ^= ~s[y + 6] & s[y + 8];
            s[y + 5] ^= ~s[y + 7] & s[y + 9];
            s[y + 6] ^= ~s[y + 8] & b0;
            s[y + 7] ^= ~s[y + 9] & b1;
            s[y + 8] ^= ~b0 & b2;
            s[y + 9] ^= ~b1 & b3;
        }
        // Iota (ι)
        s[0] ^= SHA3_IOTA_H[round];
        s[1] ^= SHA3_IOTA_L[round];
    }
    clean(B);
}
/**
 * Keccak sponge function.
 * @param blockLen - absorb/squeeze rate in bytes
 * @param suffix - domain separation suffix byte
 * @param outputLen - default digest length in bytes. This base sponge only
 *   requires a non-negative integer; wrappers that need positive output
 *   lengths must enforce that themselves.
 * @param enableXOF - whether XOF output is allowed
 * @param rounds - number of Keccak-f rounds
 * @example
 * Build a sponge state, absorb bytes, then finalize a digest.
 * ```ts
 * const hash = new Keccak(136, 0x06, 32);
 * hash.update(new Uint8Array([1, 2, 3]));
 * hash.digest();
 * ```
 */
class Keccak {
    state;
    pos = 0;
    posOut = 0;
    finished = false;
    state32;
    destroyed = false;
    blockLen;
    suffix;
    outputLen;
    canXOF;
    enableXOF = false;
    rounds;
    // NOTE: we accept arguments in bytes instead of bits here.
    constructor(blockLen, suffix, outputLen, enableXOF = false, rounds = 24) {
        anumber(blockLen, 'blockLen');
        anumber(suffix, 'suffix');
        anumber(rounds, 'rounds');
        abool$1(enableXOF, 'enableXOF');
        this.blockLen = blockLen;
        this.suffix = suffix;
        this.outputLen = outputLen;
        this.enableXOF = enableXOF;
        this.canXOF = enableXOF;
        this.rounds = rounds;
        // Can be passed from user as dkLen
        anumber(outputLen, 'outputLen');
        // Only keccak-f1600 is supported: 1600 bits (5x5 matrix of 64bit) === 200 bytes of state.
        if (!(0 < blockLen && blockLen < 200))
            throw new Error('"blockLen" must be 1..199');
        this.state = new Uint8Array(200);
        this.state32 = u32(this.state);
    }
    clone() {
        return this._cloneInto();
    }
    keccak() {
        swap32IfBE(this.state32);
        keccakP(this.state32, this.rounds);
        swap32IfBE(this.state32);
        this.posOut = 0;
        this.pos = 0;
    }
    update(data) {
        aexists(this);
        abytes(data);
        const { blockLen, state, state32 } = this;
        const len = data.length;
        // Absorb full blocks with u32 XORs when both sides are 4-byte aligned.
        // XOR of same-position words equals XOR of same-position bytes, so this is endianness-safe.
        const canUseU32 = blockLen % 4 === 0 && data.byteOffset % 4 === 0;
        const blockLen32 = blockLen / 4;
        const data32 = canUseU32 && len >= blockLen ? u32(data) : undefined;
        for (let pos = 0; pos < len;) {
            if (data32 !== undefined && this.pos === 0 && pos % 4 === 0 && len - pos >= blockLen) {
                for (let i = 0, o = pos / 4; i < blockLen32; i++)
                    state32[i] ^= data32[o + i];
                pos += blockLen;
                // Subclasses (_KeccakPRG) read `this.pos` inside their `keccak()` override,
                // so it must reflect the fully-absorbed block before the permutation fires.
                this.pos = blockLen;
                this.keccak();
                continue;
            }
            const take = Math.min(blockLen - this.pos, len - pos);
            for (let i = 0; i < take; i++)
                state[this.pos++] ^= data[pos++];
            if (this.pos === blockLen)
                this.keccak();
        }
        return this;
    }
    finish() {
        if (this.finished)
            return;
        this.finished = true;
        const { state, suffix, pos, blockLen } = this;
        // FIPS 202 appends the SHA3/SHAKE domain-separation suffix before pad10*1.
        // These byte values already include the first padding bit, while the
        // final `0x80` below supplies the closing `1` bit in the last rate byte.
        state[pos] ^= suffix;
        // If that combined suffix lands in the last rate byte and already sets
        // bit 7, absorb it first so the final pad10*1 bit can be xored into a
        // fresh block.
        if ((suffix & 0x80) !== 0 && pos === blockLen - 1)
            this.keccak();
        state[blockLen - 1] ^= 0x80;
        this.keccak();
    }
    writeInto(out) {
        aexists(this, false);
        abytes(out);
        this.finish();
        const bufferOut = this.state;
        const { blockLen } = this;
        for (let pos = 0, len = out.length; pos < len;) {
            if (this.posOut >= blockLen)
                this.keccak();
            const take = Math.min(blockLen - this.posOut, len - pos);
            out.set(bufferOut.subarray(this.posOut, this.posOut + take), pos);
            this.posOut += take;
            pos += take;
        }
        return out;
    }
    xofInto(out) {
        // Plain SHA3/Keccak usage with XOF is probably a mistake, but this base
        // class is also reused by SHAKE/cSHAKE/KMAC/TupleHash/ParallelHash/
        // TurboSHAKE/KangarooTwelve wrappers that intentionally enable XOF.
        if (!this.enableXOF)
            throw new Error('XOF is not enabled');
        return this.writeInto(out);
    }
    xof(bytes) {
        anumber(bytes);
        return this.xofInto(new Uint8Array(bytes));
    }
    digestInto(out) {
        aoutput(out, this);
        if (this.finished)
            throw new Error('digest() was already called');
        // `aoutput(...)` allows oversized buffers; digestInto() must fill only the advertised digest.
        this.writeInto(out.length === this.outputLen ? out : out.subarray(0, this.outputLen));
        this.destroy();
    }
    digest() {
        const out = new Uint8Array(this.outputLen);
        this.digestInto(out);
        return out;
    }
    destroy() {
        this.destroyed = true;
        clean(this.state);
    }
    _cloneInto(to) {
        const { blockLen, suffix, outputLen, rounds, enableXOF } = this;
        to ||= new Keccak(blockLen, suffix, outputLen, enableXOF, rounds);
        // Reused destinations can come from a different rate/capacity variant, so clone must rewrite
        // the sponge geometry as well as the state words.
        to.blockLen = blockLen;
        to.state32.set(this.state32);
        // Sponge padding and XOF output are positional, so both offsets are part of the clone state.
        to.pos = this.pos;
        to.posOut = this.posOut;
        to.finished = this.finished;
        to.rounds = rounds;
        // Suffix can change in cSHAKE
        to.suffix = suffix;
        to.outputLen = outputLen;
        to.enableXOF = enableXOF;
        // Clones must preserve the public capability bit too; `_KMAC` reuses this path and deep clone
        // tests compare instance fields directly, so leaving `canXOF` behind makes the clone lie.
        to.canXOF = this.canXOF;
        to.destroyed = this.destroyed;
        return to;
    }
}
const genKeccak = (suffix, blockLen, outputLen, info = {}) => createHasher$1(() => new Keccak(blockLen, suffix, outputLen), info);
/**
 * SHA3-384 hash function.
 * @param msg - message bytes to hash
 * @param opts - Reserved hash options.
 * @returns Digest bytes.
 * @example
 * Hash a message with SHA3-384.
 * ```ts
 * sha3_384(new Uint8Array([97, 98, 99]));
 * ```
 */
const sha3_384 = /* @__PURE__ */ genKeccak(0x06, 104, 48, 
/* @__PURE__ */ oidNist(0x09));
/**
 * SHA3-512 hash function.
 * @param msg - message bytes to hash
 * @param opts - Reserved hash options.
 * @returns Digest bytes.
 * @example
 * Hash a message with SHA3-512.
 * ```ts
 * sha3_512(new Uint8Array([97, 98, 99]));
 * ```
 */
const sha3_512 = /* @__PURE__ */ genKeccak(0x06, 72, 64, 
/* @__PURE__ */ oidNist(0x0a));
const genShake = (suffix, blockLen, outputLen, info = {}) => createHasher$1((opts = {}) => {
    opts = checkOpts({}, opts);
    return new Keccak(blockLen, suffix, opts.dkLen === undefined ? outputLen : opts.dkLen, true);
}, info);
/**
 * SHAKE128 XOF with 128-bit security and a 16-byte default output.
 * @param msg - message bytes to hash
 * @param opts - Optional output-length override. See {@link ShakeOpts}.
 * @returns Digest bytes.
 * @example
 * Hash a message with SHAKE128.
 * ```ts
 * shake128(new Uint8Array([97, 98, 99]), { dkLen: 32 });
 * ```
 */
const shake128 = 
/* @__PURE__ */
genShake(0x1f, 168, 16, /* @__PURE__ */ oidNist(0x0b));
/**
 * SHAKE256 XOF with 256-bit security and a 32-byte default output.
 * @param msg - message bytes to hash
 * @param opts - Optional output-length override. See {@link ShakeOpts}.
 * @returns Digest bytes.
 * @example
 * Hash a message with SHAKE256.
 * ```ts
 * shake256(new Uint8Array([97, 98, 99]), { dkLen: 64 });
 * ```
 */
const shake256 = 
/* @__PURE__ */
genShake(0x1f, 136, 32, /* @__PURE__ */ oidNist(0x0c));

/** Compact account identity for the separately versioned H3 research network.
 * An address is a digest, not a public key or proof of its possession. */
const PQ_H3_ADDRESS_PREFIX = 'lfc3';
const PQ_H3_ACCOUNT_DIGEST_BYTES = 48;
const PQ_H3_ACCOUNT_KEY_BYTES = 2592;
const CHECKSUM_BYTES = 4, ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const utf8$1 = new TextEncoder();
const ADDRESS_DOMAIN = utf8$1.encode('leofcoin:pq-research-h3:account:ml-dsa87:sha3-384:v1\0');
const CHECKSUM_DOMAIN = utf8$1.encode('leofcoin:pq-research-h3:account:checksum:v1\0');
const equal = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const concat$1 = (a, b) => { const out = new Uint8Array(a.length + b.length); out.set(a); out.set(b, a.length); return out; };
function bounded$1(x, n) {
    if (!(x instanceof Uint8Array) || x.length !== n)
        throw new TypeError('Invalid H3 account bytes');
    return Uint8Array.from(x);
}
function base58(bytes) {
    let n = 0n, zero = 0, out = '';
    for (const v of bytes)
        n = (n << 8n) | BigInt(v);
    while (zero < bytes.length && bytes[zero] === 0)
        zero++;
    while (n) {
        out = ALPHABET[Number(n % 58n)] + out;
        n /= 58n;
    }
    return '1'.repeat(zero) + out;
}
function unbase58(text) {
    if (!/^[1-9A-HJ-NP-Za-km-z]{1,72}$/.test(text))
        throw new TypeError('Invalid H3 account encoding');
    let n = 0n, zero = 0;
    const digits = [];
    for (const c of text)
        n = n * 58n + BigInt(ALPHABET.indexOf(c));
    while (n) {
        digits.push(Number(n & 255n));
        n >>= 8n;
    }
    while (zero < text.length && text[zero] === '1')
        zero++;
    const out = new Uint8Array(zero + digits.length);
    out.set(digits.reverse(), zero);
    if (base58(out) !== text)
        throw new TypeError('Noncanonical H3 account encoding');
    return out;
}
function pqH3AccountDigest(publicKey) {
    return sha3_384(concat$1(ADDRESS_DOMAIN, bounded$1(publicKey, PQ_H3_ACCOUNT_KEY_BYTES)));
}
function encodePqH3AddressDigest(digest) {
    const d = bounded$1(digest, PQ_H3_ACCOUNT_DIGEST_BYTES);
    return PQ_H3_ADDRESS_PREFIX + base58(concat$1(d, sha3_384(concat$1(CHECKSUM_DOMAIN, d)).subarray(0, CHECKSUM_BYTES)));
}
function decodePqH3Address(address) {
    if (typeof address !== 'string' || !address.startsWith(PQ_H3_ADDRESS_PREFIX) || address.length > 76)
        throw new TypeError('Invalid H3 account address');
    const b = unbase58(address.slice(PQ_H3_ADDRESS_PREFIX.length));
    if (b.length !== PQ_H3_ACCOUNT_DIGEST_BYTES + CHECKSUM_BYTES)
        throw new TypeError('Invalid H3 address length');
    const digest = b.subarray(0, PQ_H3_ACCOUNT_DIGEST_BYTES), checksum = b.subarray(PQ_H3_ACCOUNT_DIGEST_BYTES);
    if (!equal(checksum, sha3_384(concat$1(CHECKSUM_DOMAIN, digest)).subarray(0, CHECKSUM_BYTES)) || encodePqH3AddressDigest(digest) !== address)
        throw new TypeError('Invalid H3 account checksum');
    return Uint8Array.from(digest);
}
function pqH3Address(publicKey) { return encodePqH3AddressDigest(pqH3AccountDigest(publicKey)); }
function assertPqH3Address(address) { decodePqH3Address(address); }
/** Verify the full witness-to-address binding before handing key bytes to a signature verifier. */
function pqH3BoundPublicKey(address, publicKey) {
    const key = bounded$1(publicKey, PQ_H3_ACCOUNT_KEY_BYTES);
    if (!equal(decodePqH3Address(address), pqH3AccountDigest(key)))
        throw new TypeError('H3 public key does not match account address');
    return key;
}

/** Explicit offline H3 research namespace. No live runtime selection. */
const PQ_H3_PROFILE = 'leofcoin:research:pq-h3:sha3-512:account-sha3-384:ml-dsa87-pure:v1';
const PQ_H3_NETWORK = 'leofcoin:pq-research-h3';
const PQ_H3_VERSION = 'research-pqh3-v1';
const PQ_H3_ID_PREFIX = 'lfc-pq-research-h3:';
const PQ_H3_MAX_CONTENT_BYTES = 1024 * 1024;
const PQ_H3_MAX_BUNDLE_BYTES = 4 * 1024 * 1024;
const kinds = ['contract', 'chain', 'transaction', 'block'];
function assertPqH3Id(value, kind) {
    if (!kinds.includes(kind))
        throw new TypeError('Invalid H3 ID kind');
    const prefix = PQ_H3_ID_PREFIX + kind + ':';
    if (typeof value !== 'string' || value.length !== prefix.length + 128 ||
        !value.startsWith(prefix) || !/^[0-9a-f]{128}$/.test(value.slice(prefix.length)))
        throw new TypeError('Mixed or invalid H3 ' + kind + ' ID');
    return value;
}
/** Full bytes, canonical scope and domain. Never hash an old digest as content. */
function createPqH3ContentPreimage(kind, bytes, chainId) {
    if (!kinds.includes(kind))
        throw new TypeError('Invalid H3 content kind');
    const scoped = kind === 'block' || kind === 'transaction';
    if (scoped)
        assertPqH3Id(chainId, 'chain');
    else if (chainId !== undefined)
        throw new TypeError('Unexpected H3 chain scope');
    if (!(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > PQ_H3_MAX_CONTENT_BYTES)
        throw new TypeError('Invalid bounded H3 content');
    return encodeValue$1([PQ_H3_PROFILE, 'content:' + kind, scoped ? chainId : '', Uint8Array.from(bytes)], {
        maxBytes: PQ_H3_MAX_BUNDLE_BYTES
    });
}
function pqH3ContentId(kind, bytes, chainId) {
    return PQ_H3_ID_PREFIX + kind + ':' + bytesToHex(sha3_512(createPqH3ContentPreimage(kind, bytes, chainId)));
}
const PQ_H3_MAX_TRANSACTION_BYTES = 16 * 1024;
const signaturePurposes = ['transaction', 'producer', 'proposal', 'prevote', 'precommit', 'round-proposal'];
/** Full pure ML-DSA message preimage; caller validates the inner message. */
function createPqH3SignaturePreimage(purpose, chainId, bytes, validatorContract) {
    if (!signaturePurposes.includes(purpose))
        throw new TypeError('Invalid H3 signature purpose');
    assertPqH3Id(chainId, 'chain');
    if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > PQ_H3_MAX_CONTENT_BYTES)
        throw new TypeError('Invalid bounded H3 signature preimage');
    return encodeValue$1([PQ_H3_PROFILE, 'signature:' + purpose, chainId, '', Uint8Array.from(bytes)], {
        maxBytes: PQ_H3_MAX_BUNDLE_BYTES
    });
}
function pqH3SignatureContext(chainId) {
    assertPqH3Id(chainId, 'chain');
    const result = new TextEncoder().encode('Leofcoin:research:h3:ML-DSA-87:pure:v1:' + chainId);
    if (result.length > 255)
        throw new TypeError('Invalid H3 signature context length');
    return result;
}

/** Explicit immutable H3 fresh-genesis artifact. Not accepted by the current runtime. */
const requiredNames = ['nativeToken', 'contractFactory', 'validators', 'nameService'];
const allNames = [...requiredNames, 'dexFactory'];
const built = new WeakSet();
const pinned = new WeakSet();
const MAX_UINT256 = (1n << 256n) - 1n;
const frameLimits = { maxBytes: PQ_H3_MAX_BUNDLE_BYTES, maxDepth: 8, maxNodes: 64 };
const sameBytes = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
function record(value, required, optional = []) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        ![null, Object.prototype].includes(Object.getPrototypeOf(value)) ||
        Object.getOwnPropertySymbols(value).length)
        throw new TypeError('Invalid H3 genesis record');
    const keys = Object.keys(value);
    if (Object.getOwnPropertyNames(value).length !== keys.length ||
        required.some(key => !keys.includes(key)) || keys.some(key => !required.includes(key) && !optional.includes(key)))
        throw new TypeError('Invalid H3 genesis fields');
    const result = {};
    for (const key of keys) {
        const field = Object.getOwnPropertyDescriptor(value, key);
        if (!field || !('value' in field))
            throw new TypeError('Invalid H3 genesis field');
        result[key] = field.value;
    }
    return result;
}
function array(input, minimum, maximum) {
    if (!Array.isArray(input) || input.length < minimum || input.length > maximum ||
        Object.keys(input).length !== input.length || Object.getOwnPropertyNames(input).length !== input.length + 1 ||
        Object.getOwnPropertySymbols(input).length)
        throw new TypeError('Invalid bounded H3 genesis array');
    const result = [];
    for (let i = 0; i < input.length; i++) {
        const entry = Object.getOwnPropertyDescriptor(input, String(i));
        if (!entry || !('value' in entry))
            throw new TypeError('Invalid H3 genesis array entry');
        result.push(entry.value);
    }
    return result;
}
function address(value) {
    if (typeof value !== 'string')
        throw new TypeError('Invalid H3 genesis account');
    assertPqH3Address(value);
    return value;
}
function amount(value) {
    if (typeof value !== 'string' || value.length < 1 || value.length > 78 ||
        !/^[1-9][0-9]*$/.test(value) || /[^0-9]/.test(value))
        throw new TypeError('H3 supply/allocation must be canonical positive integer base units');
    const integer = BigInt(value);
    if (integer > MAX_UINT256)
        throw new RangeError('H3 supply/allocation exceeds uint256');
    return { text: value, integer };
}
function normalize(input) {
    const value = record(input, ['creator', 'target', 'initial', 'allocations', 'committee'], ['dexFactory']);
    const creator = address(value.creator), target = amount(value.target), initial = amount(value.initial);
    if (initial.integer !== target.integer)
        throw new RangeError('H3 research requires fixed zero-issuance supply');
    if (Object.hasOwn(value, 'dexFactory') && typeof value.dexFactory !== 'boolean')
        throw new TypeError('Invalid H3 dexFactory flag');
    let total = 0n;
    const seen = new Set();
    const allocations = array(value.allocations, 1, 100).map(item => {
        const field = record(item, ['address', 'amount']), account = address(field.address), allocation = amount(field.amount);
        if (seen.has(account))
            throw new Error('Duplicate H3 genesis allocation');
        seen.add(account);
        total += allocation.integer;
        if (total > initial.integer)
            throw new RangeError('H3 allocation exceeds initial supply');
        return { address: account, amount: allocation.text };
    }).sort((a, b) => a.address < b.address ? -1 : a.address > b.address ? 1 : 0);
    if (total !== initial.integer || !seen.has(creator))
        throw new Error('H3 genesis must allocate its initial supply and fund creator');
    // This is the explicitly fixed four-member research roster, not a production
    // validator-selection rule. Do not silently sort an externally pinned roster.
    const keys = array(value.committee, 4, 4).map(key => { if (!(key instanceof Uint8Array) || key.length !== PQ_H3_ACCOUNT_KEY_BYTES)
        throw new TypeError('Invalid H3 committee public key'); return Uint8Array.from(key); });
    const committee = keys.map(pqH3Address);
    if (!committee.includes(creator) || committee.some((member, i) => !seen.has(member) || (i > 0 && committee[i - 1] >= member)))
        throw new Error('Invalid H3 funded ordered committee');
    return { creator, target: target.text, initial: initial.text, allocations, committee, keys, dexFactory: value.dexFactory !== false };
}
function manifest(keys, addresses) {
    return encodeValue$1([PQ_H3_PROFILE, PQ_H3_NETWORK, PQ_H3_VERSION, keys,
        allNames.filter(name => Object.hasOwn(addresses, name)).map(name => [name, addresses[name]])], frameLimits);
}
function assertBuilt(value) {
    if (!value || typeof value !== 'object' || !built.has(value))
        throw new Error('H3 genesis must be locally built or validated');
}
/** Only the verifier taking a separate expected chain ID grants this brand. */
function assertPinnedPqH3Genesis(value) {
    if (!value || typeof value !== 'object' || !pinned.has(value))
        throw new Error('H3 genesis must be locally validated against independently pinned chain identity');
}
function pqH3GenesisContractBytes(value, name) {
    assertBuilt(value);
    if (!allNames.includes(name) || !Object.hasOwn(value.bytecodes, name))
        throw new Error('Unknown H3 genesis contract');
    return hexToBytes(value.bytecodes[name]);
}
/** Derive direct from reviewed bundled source bytes; the old hash path is never invoked. */
function createPqH3Genesis(input) {
    const plan = normalize(input);
    const addresses = {};
    const encoded = {};
    const add = (name, parameters) => {
        const source = name === 'dexFactory' ? new TextEncoder().encode(dexSource) : new ContractMessage(bytecodes[name]).decoded.contract;
        if (!(source instanceof Uint8Array) || !source.length)
            throw new Error('Missing reviewed H3 genesis source');
        const message = new ContractMessage({ creator: plan.creator, contract: Uint8Array.from(source), constructorParameters: parameters });
        const bytes = Uint8Array.from(message.encode());
        if (bytes.length > PQ_H3_MAX_CONTENT_BYTES || !sameBytes(new ContractMessage(bytes).encode(), bytes))
            throw new Error('Noncanonical H3 genesis contract');
        addresses[name] = pqH3ContentId('contract', bytes);
        encoded[name] = bytesToHex(bytes);
    };
    add('nativeToken', [plan.target, plan.initial, plan.allocations]);
    add('contractFactory', [addresses.nativeToken, GENESIS_REGISTRATION_FEE]);
    add('validators', [addresses.nativeToken]);
    add('nameService', [addresses.contractFactory, addresses.nativeToken, addresses.validators, GENESIS_REGISTRATION_FEE]);
    if (plan.dexFactory)
        add('dexFactory', []);
    const committee = Object.freeze([...plan.committee]);
    const result = Object.freeze({
        profile: PQ_H3_PROFILE, network: PQ_H3_NETWORK, version: PQ_H3_VERSION,
        chainId: pqH3ContentId('chain', manifest(plan.keys, addresses)),
        committee, committeeKeys: Object.freeze(Object.fromEntries(committee.map((account, i) => [account, bytesToHex(plan.keys[i])]))), addresses: Object.freeze(addresses), bytecodes: Object.freeze(encoded)
    });
    built.add(result);
    return result;
}
/** Canonical wire bytes, with raw contract messages shared by the H3 research graph.
 * Never expose the mutable bytes retained by a validated artifact. */
function encodePqH3Genesis(value) {
    assertBuilt(value);
    const bytecodes = {};
    for (const name of allNames)
        if (Object.hasOwn(value.bytecodes, name))
            bytecodes[name] = pqH3GenesisContractBytes(value, name);
    return encodeValue$1({ profile: value.profile, network: value.network, version: value.version,
        chainId: value.chainId, committee: value.committee.map(a => hexToBytes(value.committeeKeys[a])), addresses: value.addresses, bytecodes }, frameLimits);
}
/** Rebuild executable bytes and every link from bundled source and require a
 * separately pinned chain identity. Never trust supplied executable code. */
function validatePqH3Genesis(encoded, expectedChainId) {
    assertPqH3Id(expectedChainId, 'chain');
    if (!(encoded instanceof Uint8Array) || !encoded.length || encoded.length > PQ_H3_MAX_BUNDLE_BYTES)
        throw new TypeError('Invalid bounded H3 genesis bundle');
    const snapshot = Uint8Array.from(encoded);
    const decoded = record(decodeValue$1(snapshot, frameLimits), ['profile', 'network', 'version', 'chainId', 'committee', 'addresses', 'bytecodes']);
    if (decoded.profile !== PQ_H3_PROFILE || decoded.network !== PQ_H3_NETWORK ||
        decoded.version !== PQ_H3_VERSION || decoded.chainId !== expectedChainId)
        throw new Error('Untrusted or mixed H3 genesis identity');
    const addresses = record(decoded.addresses, requiredNames, ['dexFactory']);
    const codes = record(decoded.bytecodes, requiredNames, ['dexFactory']);
    if (Object.hasOwn(addresses, 'dexFactory') !== Object.hasOwn(codes, 'dexFactory'))
        throw new Error('H3 genesis contract set mismatch');
    for (const name of allNames)
        if (Object.hasOwn(codes, name)) {
            assertPqH3Id(addresses[name], 'contract');
            const content = codes[name];
            if (!(content instanceof Uint8Array) || !content.length || content.length > PQ_H3_MAX_CONTENT_BYTES)
                throw new TypeError('Invalid bounded H3 contract bytes');
        }
    const bytes = codes.nativeToken;
    const native = new ContractMessage(Uint8Array.from(bytes));
    if (!sameBytes(native.encode(), bytes))
        throw new Error('Noncanonical H3 native token bytes');
    const [target, initial, allocations] = array(native.decoded.constructorParameters, 3, 3);
    // normalize validates canonical strings, array values and funding before any rebuild.
    const rebuilt = createPqH3Genesis({ creator: native.decoded.creator, target, initial, allocations,
        committee: decoded.committee, dexFactory: Object.hasOwn(codes, 'dexFactory') });
    if (rebuilt.chainId !== expectedChainId || !sameBytes(encodePqH3Genesis(rebuilt), snapshot))
        throw new Error('H3 genesis source bytes or full-width links differ');
    pinned.add(rebuilt);
    return rebuilt;
}

/**
 * Hex, bytes and number utilities.
 * @module
 */
/*! noble-curves - MIT License (c) 2022 Paul Miller (paulmillr.com) */
/**
 * Asserts something is a plain object-ish value, not null or array.
 * @param value - Value to validate.
 * @param title - Label included in thrown errors.
 * @returns The validated object.
 * @throws On wrong argument types. {@link TypeError}
 * @example
 * Validate an options object before checking fields.
 *
 * ```ts
 * aobject({ flag: true });
 * ```
 */
function aobject$1(value, title = 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
        throw new TypeError(title === 'object'
            ? 'expected valid options object'
            : `"${title}" expected object, got type=${typeof value}`);
    return value;
}
// Shared error-message prefix builder. Only called on throw paths, so assert
// success paths never pay for the string concatenation.
const atitle = (title) => (title ? `"${title}" ` : '');
/**
 * Validates that a flag is boolean.
 * @param value - Value to validate.
 * @param title - Optional field name.
 * @returns Original value.
 * @throws On wrong argument types. {@link TypeError}
 * @example
 * Reject non-boolean option flags early.
 *
 * ```ts
 * abool(true);
 * ```
 */
function abool(value, title = '') {
    if (typeof value !== 'boolean')
        throw new TypeError(atitle(title) + 'expected boolean, got type=' + typeof value);
    return value;
}
/**
 * Validates declared required and optional field types on a plain object.
 * Extra keys are intentionally ignored because many callers validate only the subset they use from
 * richer option bags or runtime objects.
 * This walks field schemas and formats detailed errors, so avoid it on hot paths; use direct
 * one-line guards such as `aobject()`, `afunction()`, `abool()`, or `asafenumber()` instead.
 * @param object - Object to validate.
 * @param fields - Required field types.
 * @param optFields - Optional field types.
 * @param title - Object label included in thrown errors.
 * @throws On wrong argument types. {@link TypeError}
 * @example
 * Check user options before building a curve helper.
 *
 * ```ts
 * validateObject({ flag: true }, { flag: 'boolean' });
 * ```
 */
function validateObject(object, fields = {}, optFields = {}, title = 'object') {
    aobject$1(object, title);
    aobject$1(fields, 'fields');
    aobject$1(optFields, 'optFields');
    function checkField(fieldName, expectedType, isOpt) {
        const label = title === 'object' ? `param "${String(fieldName)}"` : `"${title}.${String(fieldName)}"`;
        // Config fields must be explicit own properties. Optional inherited values are rejected too
        // because callers keep reading the same options object after validation.
        const val = object[fieldName];
        // Runtime objects such as Field instances intentionally satisfy required method slots
        // via their shared prototype.
        if (!Object.hasOwn(object, fieldName) &&
            (isOpt ? val !== undefined : expectedType !== 'function')) {
            throw new TypeError(`${label} is invalid: expected own property`);
        }
        if (isOpt && val === undefined)
            return;
        const current = typeof val;
        if (current !== expectedType || val === null)
            throw new TypeError(`${label} is invalid: expected ${expectedType}, got ${current}`);
    }
    const iter = (f, isOpt) => Object.entries(f).forEach(([k, v]) => checkField(k, v, isOpt));
    iter(fields, false);
    iter(optFields, true);
}

/**
 * Experimental implementation of NTT / FFT (Fast Fourier Transform) over finite fields.
 * API may change at any time. The code has not been audited. Feature requests are welcome.
 * @module
 */
function checkU32(n, title = 'n') {
    // 0xff_ff_ff_ff
    if (typeof n !== 'number')
        throw new TypeError(`wrong u32 integer "${title}": expected number, got type=${typeof n}`);
    if (!Number.isSafeInteger(n) || n < 0 || n > 0xffffffff)
        throw new RangeError(`wrong u32 integer "${title}": expected 0..4294967295, got ${n}`);
    return n;
}
/**
 * Checks if integer is in form of `1 << X`.
 * @param x - Integer to inspect.
 * @returns `true` when the value is a power of two.
 * @example
 * Validate that an FFT size is a power of two.
 *
 * ```ts
 * isPowerOfTwo(8);
 * ```
 */
function isPowerOfTwo(x) {
    checkU32(x, 'x');
    return (x & (x - 1)) === 0 && x !== 0;
}
/**
 * @param n - Value to reverse.
 * @param bits - Number of bits to use.
 * @returns Bit-reversed integer.
 * @throws If `n` is not a valid unsigned 32-bit integer. {@link Error}
 * @example
 * Reverse the low `bits` bits of one index.
 *
 * ```ts
 * reverseBits(3, 3);
 * ```
 */
function reverseBits(n, bits) {
    checkU32(n);
    if (typeof bits !== 'number')
        throw new TypeError('"bits" expected number, got type=' + typeof bits);
    if (!Number.isSafeInteger(bits) || bits < 0 || bits > 32)
        throw new Error(`expected integer 0 <= bits <= 32, got ${bits}`);
    let reversed = 0;
    for (let i = 0; i < bits; i++, n >>>= 1)
        reversed = (reversed << 1) | (n & 1);
    // JS bitwise ops are signed i32; cast back so 32-bit reversals stay in the unsigned u32 domain.
    return reversed >>> 0;
}
/**
 * Similar to `bitLen(x)-1` but much faster for small integers, like indices.
 * @param n - Input value.
 * @returns Base-2 logarithm. For `n = 0`, the current implementation returns `-1`.
 * @example
 * Compute the radix-2 stage count for one transform size.
 *
 * ```ts
 * log2(8);
 * ```
 */
function log2(n) {
    checkU32(n);
    return 31 - Math.clz32(n);
}
/**
 * Moves lowest bit to highest position, which at first step splits
 * array on even and odd indices, then it applied again to each part,
 * which is core of fft
 * @param values - Mutable coefficient array.
 * @returns Mutated input array.
 * @throws If the array length is not a positive power of two. {@link Error}
 * @example
 * Reorder coefficients into bit-reversed order in place.
 *
 * ```ts
 * const values = Uint8Array.from([0, 1, 2, 3]);
 * bitReversalInplace(values);
 * ```
 */
function bitReversalInplace(values) {
    if (!values ||
        typeof values !== 'object' ||
        typeof values.length !== 'number')
        throw new TypeError('"values" expected array-like, got type=' + typeof values);
    const n = values.length;
    // Size-1 FFT is the identity, so bit-reversal must stay a no-op there instead of rejecting it.
    if (!isPowerOfTwo(n))
        throw new Error('expected positive power-of-two length, got ' + n);
    const bits = log2(n);
    for (let i = 0; i < n; i++) {
        const j = reverseBits(i, bits);
        if (i < j) {
            const tmp = values[i];
            values[i] = values[j];
            values[j] = tmp;
        }
    }
    return values;
}
/**
 * Constructs different flavors of FFT. radix2 implementation of low level mutating API. Flavors:
 *
 * - DIT (Decimation-in-Time): Bottom-Up (leaves to root), Cooley-Tukey
 * - DIF (Decimation-in-Frequency): Top-Down (root to leaves), Gentleman-Sande
 *
 * DIT takes brp input, returns natural output.
 * DIF takes natural input, returns brp output.
 *
 * The output is actually identical. Time / frequence distinction is not meaningful
 * for Polynomial multiplication in fields.
 * Which means if protocol supports/needs brp output/inputs, then we can skip this step.
 *
 * Cyclic NTT: Rq = Zq[x]/(x^n-1). butterfly_DIT+loop_DIT OR butterfly_DIF+loop_DIT, roots are omega
 * Negacyclic NTT: Rq = Zq[x]/(x^n+1). butterfly_DIT+loop_DIF, at least for mlkem / mldsa
 *
 * `invertButterflies` indexes roots by a per-butterfly-group counter (`grp`): forward
 * (`dit: false`) reads `roots[grp]` with grp = 1..; inverse (`dit: true`) reads `roots[N - grp]`
 * with grp restarting at 1. With `skipStages: 0` one table serves both directions (ωᴺ = 1 makes
 * the reversed walk self-inverse). With `skipStages > 0` the inverse walk starts at `N - 1`
 * instead of continuing where the skipped stages would have left off, so the caller must supply
 * a table shaped for that (ML-KEM: `ζ^BitRev7(i)` over all N=256 indices, whose aliased upper
 * half is exactly the FIPS 203 inverse walk).
 * @param F - Field operations.
 * @param coreOpts - FFT configuration. See {@link FFTCoreOpts}:
 *   - `N`: Transform size. Must be a power of two.
 *   - `roots`: Stage roots for the selected transform size.
 *   - `dit`: Whether to run the DIT variant instead of DIF.
 *   - `invertButterflies` (optional): Whether to invert butterfly placement.
 *   - `skipStages` (optional): Number of initial stages to skip.
 *   - `brp` (optional): Whether to apply bit-reversal permutation at the boundary.
 * @returns Low-level FFT loop.
 * @throws If the FFT options or cached roots are invalid for the requested size. {@link Error}
 * @example
 * Constructs different flavors of FFT.
 *
 * ```ts
 * import { FFTCore, rootsOfUnity } from '@noble/curves/abstract/fft.js';
 * import { Field } from '@noble/curves/abstract/modular.js';
 * const Fp = Field(17n);
 * const roots = rootsOfUnity(Fp).roots(2);
 * const loop = FFTCore(Fp, { N: 4, roots, dit: true });
 * const values = loop([1n, 2n, 3n, 4n]);
 * ```
 */
const FFTCore = (F, coreOpts) => {
    validateObject(coreOpts, { N: 'number', roots: 'object', dit: 'boolean' }, { invertButterflies: 'boolean', skipStages: 'number', brp: 'boolean' }, 'coreOpts');
    const { N, roots, dit, invertButterflies = false, skipStages = 0, brp = true } = coreOpts;
    checkU32(N, 'coreOpts.N');
    const bits = log2(N);
    if (!isPowerOfTwo(N))
        throw new Error('FFT: Polynomial size should be power of two');
    checkU32(skipStages, 'coreOpts.skipStages');
    const maxSkipStages = bits === 0 ? 0 : bits - 1;
    // Skipping every stage leaves only boundary layout changes, not a valid FFT loop shape.
    if (skipStages > maxSkipStages)
        throw new Error(`FFT: wrong skipStages: expected 0 <= skipStages <= ${maxSkipStages}`);
    // Wrong-sized root tables can stay in-bounds for some loop shapes and silently compute nonsense.
    if (roots.length !== N)
        throw new Error(`FFT: wrong roots length: expected ${N}, got ${roots.length}`);
    const isDit = dit !== invertButterflies;
    return (values) => {
        if (values.length !== N)
            throw new Error('FFT: wrong Polynomial length');
        if (dit && brp)
            bitReversalInplace(values);
        for (let i = 0, g = 1; i < bits - skipStages; i++) {
            // For each stage s (sub-FFT length m = 2^s)
            const s = dit ? i + 1 + skipStages : bits - i;
            const m = 1 << s;
            const m2 = m >> 1;
            const stride = N >> s;
            // Loop over each subarray of length m
            for (let k = 0; k < N; k += m) {
                // Loop over each butterfly within the subarray
                for (let j = 0, grp = g++; j < m2; j++) {
                    const rootPos = invertButterflies ? (dit ? N - grp : grp) : j * stride;
                    const i0 = k + j;
                    const i1 = k + j + m2;
                    const omega = roots[rootPos];
                    const b = values[i1];
                    const a = values[i0];
                    // Inlining gives us 10% perf in kyber vs functions
                    if (isDit) {
                        const t = F.mul(b, omega); // Standard DIT butterfly
                        values[i0] = F.add(a, t);
                        values[i1] = F.sub(a, t);
                    }
                    else if (invertButterflies) {
                        values[i0] = F.add(b, a); // DIT loop + inverted butterflies (Kyber decode)
                        values[i1] = F.mul(F.sub(b, a), omega);
                    }
                    else {
                        values[i0] = F.add(a, b); // Standard DIF butterfly
                        values[i1] = F.mul(F.sub(a, b), omega);
                    }
                }
            }
        }
        if (!dit && brp)
            bitReversalInplace(values);
        return values;
    };
};

/**
 * Utilities for hex, bytearray and number handling.
 * @module
 */
/*! noble-post-quantum - MIT License (c) 2024 Paul Miller (paulmillr.com) */
/**
 * Asserts that a value is a byte array and optionally checks its length.
 * Returns the original reference unchanged on success, and currently also accepts Node `Buffer`
 * values through the upstream validator.
 * This helper throws on malformed input, so APIs that must return `false` need to guard lengths
 * before decoding or before calling it.
 * @example
 * Validate that a value is a byte array with the expected length.
 * ```ts
 * abytes(new Uint8Array([1]), 1);
 * ```
 */
const abytesDoc = abytes;
/**
 * Returns cryptographically secure random bytes.
 * Requires `globalThis.crypto.getRandomValues` and throws if that API is unavailable.
 * `bytesLength` is validated by the upstream helper as a non-negative integer before allocation,
 * so negative and fractional values both throw instead of truncating through JS `ToIndex`.
 * @param bytesLength - Number of random bytes to generate.
 * @returns Fresh random bytes.
 * @example
 * Generate a fresh random seed.
 * ```ts
 * const seed = randomBytes(4);
 * ```
 */
const randomBytes = randomBytes$1;
function aarray(item, title, inner = () => { }) {
    if (!Array.isArray(item))
        throw new TypeError(`"${title}" expected array, got type=${typeof item}`);
    for (let i = 0; i < item.length; i++)
        inner(item[i], `${title}[${i}]`);
    return item;
}
function aobject(value, title = 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
        throw new TypeError(title === 'object'
            ? 'expected valid options object'
            : `"${title}" expected object, got type=${typeof value}`);
    return value;
}
/**
 * Compares two byte arrays in a length-constant way for equal lengths.
 * Inputs are validated as byte arrays; unequal lengths return `false` immediately.
 * @param a - First byte array.
 * @param b - Second byte array.
 * @returns Whether both arrays contain the same bytes.
 * @example
 * Compare two byte arrays for equality.
 * ```ts
 * equalBytes(new Uint8Array([1]), new Uint8Array([1]));
 * ```
 */
function equalBytes(a, b) {
    a = abytes(a);
    b = abytes(b);
    if (a.length !== b.length)
        return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++)
        diff |= a[i] ^ b[i];
    return diff === 0;
}
/**
 * Validates that an options bag is a plain object.
 * @param opts - Options object to validate.
 * @throws On wrong argument types. {@link TypeError}
 * @example
 * Validate that an options bag is a plain object.
 * ```ts
 * validateOpts({});
 * ```
 */
function validateOpts(opts) {
    // Arrays silently passed here before, but these call sites expect named option-bag fields.
    if (isBytes(opts))
        throw new TypeError('"opts" expected object, got Uint8Array');
    aobject(opts, 'opts');
    const proto = Object.getPrototypeOf(opts);
    // Options are security parameters, not general class instances. Restricting the bag to own
    // properties prevents values injected through Object.prototype (or a custom shared prototype)
    // from silently changing signing behavior. Null-prototype records remain supported.
    if (proto !== null && proto !== Object.prototype)
        throw new TypeError('"opts" expected a plain object');
}
// Frozen because they are exported: an unfrozen array export lets anything in the
// process push a key onto the accepted set and silently re-open exactly the hole this
// validation closes.
/** Keys accepted by `verify`. */
const VER_OPT_KEYS = /* @__PURE__ */ Object.freeze([
    'context',
]);
/** Keys accepted by `sign`. */
const SIG_OPT_KEYS = /* @__PURE__ */ Object.freeze([
    'context',
    'extraEntropy',
]);
/**
 * Rejects option keys the caller did not mean to set.
 *
 * Validating the types of known keys while ignoring unknown ones makes a typo
 * indistinguishable from an omission, and for these options an omission is a
 * security downgrade rather than a no-op: `{ ctx }` instead of `{ context }` signs
 * with no domain separation, succeeds, and verifies for anyone who also supplies
 * none. Nothing at any layer reports it. TypeScript catches this through excess
 * property checks, so the exposure is JavaScript callers specifically.
 *
 * @param opts - Options object to check.
 * @param allowed - The keys this call site accepts.
 * Returns a frozen null-prototype snapshot so later reads cannot fall through to a polluted
 * prototype. Like `checkOpts()` in noble-hashes, only enumerable own properties are copied.
 * @throws If any other copied key is present or the bag has a custom prototype. {@link TypeError}
 * @returns Sanitized snapshot of the enumerable own options.
 * @example
 * Accept a known option key. A key the list does not name, such as `ctx`, throws instead.
 * ```ts
 * import { checkOptKeys } from '@noble/post-quantum/utils.js';
 * checkOptKeys({ context: new Uint8Array() }, ['context']);
 * ```
 */
function checkOptKeys(opts, allowed) {
    validateOpts(opts);
    // Snapshot once before validation: Object.assign follows the same own-enumerable option-bag
    // semantics as noble-hashes, while the null prototype keeps omitted fields immune to pollution.
    const normalized = Object.assign(Object.create(null), opts);
    for (const [k, v] of Object.entries(normalized)) {
        // `undefined` means unset everywhere else in these validators, and building an options bag by
        // spread is a normal way to reach these calls, so present-but-undefined stays equivalent to
        // omission.
        if (v === undefined)
            continue;
        if (!allowed.includes(k))
            throw new TypeError('unexpected option "' + String(k) + '"; expected one of: ' + allowed.join(', '));
    }
    return Object.freeze(normalized);
}
/**
 * Validates common verification options.
 * `context` itself is validated with `abytes(...)`, and individual algorithms may narrow support
 * further after this shared plain-object gate.
 * @param opts - Verification options. See {@link VerOpts}.
 * @param allowed - Keys this call site accepts. Defaults to {@link VER_OPT_KEYS}; surfaces that
 * take extra keys, or take fewer, pass their own list.
 * @throws On wrong argument types. {@link TypeError}
 * @returns Frozen null-prototype snapshot of the validated options.
 * @example
 * Validate common verification options.
 * ```ts
 * validateVerOpts({ context: new Uint8Array([1]) });
 * ```
 */
function validateVerOpts(opts, allowed = VER_OPT_KEYS) {
    const normalized = checkOptKeys(opts, allowed);
    if (normalized.context !== undefined)
        abytes(normalized.context, undefined, 'opts.context');
    return normalized;
}
/**
 * Validates common signing options.
 * `extraEntropy` is validated with `abytes(...)`; exact lengths and extra algorithm-specific
 * restrictions are enforced later by callers.
 * @param opts - Signing options. See {@link SigOpts}.
 * @param allowed - Keys this call site accepts. Defaults to {@link SIG_OPT_KEYS}; surfaces that
 * take extra keys, or take fewer, pass their own list.
 * @throws On wrong argument types. {@link TypeError}
 * @returns Frozen null-prototype snapshot of the validated options.
 * @example
 * Validate common signing options.
 * ```ts
 * validateSigOpts({ extraEntropy: new Uint8Array([1]) });
 * ```
 */
function validateSigOpts(opts, allowed = SIG_OPT_KEYS) {
    const normalized = checkOptKeys(opts, allowed);
    if (normalized.context !== undefined)
        abytes(normalized.context, undefined, 'opts.context');
    if (normalized.extraEntropy !== false && normalized.extraEntropy !== undefined)
        abytes(normalized.extraEntropy, undefined, 'opts.extraEntropy');
    return normalized;
}
/**
 * Builds a fixed-layout coder from byte lengths and nested coders.
 * Raw-length fields decode as zero-copy `subarray(...)` views, and nested coders may preserve that
 * aliasing too. Nested coder `encode(...)` results are treated as owned scratch: `splitCoder`
 * copies them into the output and then zeroizes them with `fill(0)`. If a nested encoder forwards
 * caller-owned bytes, it must do so only after detaching them into a disposable copy.
 * @param label - Label used in validation errors.
 * @param lengths - Field lengths or nested coders.
 * @returns Composite fixed-length coder.
 * @example
 * Build a fixed-layout coder from byte lengths and nested coders.
 * ```ts
 * splitCoder('demo', 1, 2).encode([new Uint8Array([1]), new Uint8Array([2, 3])]);
 * ```
 */
function splitCoder(label, ...lengths) {
    const getLength = (c) => typeof c === 'number' ? c : c.bytesLen;
    const bytesLen = lengths.reduce((sum, a) => sum + getLength(a), 0);
    return {
        bytesLen,
        encode: (bufs) => {
            const res = new Uint8Array(bytesLen);
            for (let i = 0, pos = 0; i < lengths.length; i++) {
                const c = lengths[i];
                const l = getLength(c);
                const b = typeof c === 'number' ? bufs[i] : c.encode(bufs[i]);
                abytes(b, l, label);
                res.set(b, pos);
                if (typeof c !== 'number')
                    b.fill(0); // clean
                pos += l;
            }
            return res;
        },
        decode: (buf) => {
            abytes(buf, bytesLen, label);
            const res = [];
            for (const c of lengths) {
                const l = getLength(c);
                const b = buf.subarray(0, l);
                res.push(typeof c === 'number' ? b : c.decode(b));
                buf = buf.subarray(l);
            }
            return res;
        },
    };
}
// nano-packed.array (fixed size)
/**
 * Builds a fixed-length vector coder from another fixed-length coder.
 * Element decoding receives `subarray(...)` views, so aliasing depends on the element coder.
 * Element coder `encode(...)` results are treated as owned scratch: `vecCoder` copies them into
 * the output and then zeroizes them with `fill(0)`. If an element encoder forwards caller-owned
 * bytes, it must do so only after detaching them into a disposable copy. `vecCoder` also trusts
 * the `BytesCoderLen` contract: each encoded element must already be exactly `c.bytesLen` bytes.
 * @param c - Element coder.
 * @param vecLen - Number of elements in the vector.
 * @returns Fixed-length vector coder.
 * @example
 * Build a fixed-length vector coder from another fixed-length coder.
 * ```ts
 * vecCoder(
 *   { bytesLen: 1, encode: (n: number) => Uint8Array.of(n), decode: (b: Uint8Array) => b[0] || 0 },
 *   2
 * ).encode([1, 2]);
 * ```
 */
function vecCoder(c, vecLen) {
    const coder = c;
    const bytesLen = vecLen * coder.bytesLen;
    return {
        bytesLen,
        encode: (u) => {
            const uArr = aarray(u, 'u');
            if (uArr.length !== vecLen)
                throw new RangeError(`vecCoder.encode: wrong length=${uArr.length}. Expected: ${vecLen}`);
            const res = new Uint8Array(bytesLen);
            for (let i = 0, pos = 0; i < uArr.length; i++) {
                const b = coder.encode(uArr[i]);
                res.set(b, pos);
                b.fill(0); // clean
                pos += b.length;
            }
            return res;
        },
        decode: (a) => {
            abytes(a, bytesLen);
            const r = [];
            for (let i = 0; i < a.length; i += coder.bytesLen)
                r.push(coder.decode(a.subarray(i, i + coder.bytesLen)));
            return r;
        },
    };
}
/**
 * Overwrites supported typed-array inputs with zeroes in place.
 * Accepts direct typed arrays and one-level arrays of them.
 * @param list - Typed arrays or one-level lists of typed arrays to clear.
 * @example
 * Overwrite typed arrays with zeroes.
 * ```ts
 * const buf = Uint8Array.of(1, 2, 3);
 * cleanBytes(buf);
 * ```
 */
function cleanBytes(...list) {
    for (const t of list) {
        if (Array.isArray(t))
            for (const b of t)
                b.fill(0);
        else
            t.fill(0);
    }
}
/**
 * Creates a 32-bit mask with the lowest `bits` bits set.
 * @param bits - Number of low bits to keep.
 * @returns Bit mask with `bits` ones.
 * @throws On wrong argument types. {@link TypeError}
 * @throws On wrong argument ranges or values. {@link RangeError}
 * @example
 * Create a low-bit mask for packed-field operations.
 * ```ts
 * const mask = getMask(4);
 * ```
 */
function getMask(bits) {
    anumber(bits, 'bits');
    if (bits > 32)
        throw new RangeError('"bits" expected <= 32, got ' + bits);
    // JS shifts are modulo 32, so bit 32 needs an explicit full-width mask.
    return bits === 32 ? 0xffffffff : ~(-1 << bits) >>> 0;
}
/** Shared empty byte array used as the default context. */
const EMPTY$1 = /* @__PURE__ */ Uint8Array.of();
/**
 * Builds the domain-separated message payload for the pure sign/verify paths.
 * Context length `255` is valid; only `ctx.length > 255` is rejected.
 * @param msg - Message bytes.
 * @param ctx - Optional context bytes.
 * @returns Domain-separated message payload.
 * @throws On wrong argument ranges or values. {@link RangeError}
 * @example
 * Build the domain-separated payload before direct signing.
 * ```ts
 * const payload = getMessage(new Uint8Array([1, 2]));
 * ```
 */
function getMessage(msg, ctx = EMPTY$1) {
    abytes(msg, undefined, 'msg');
    abytes(ctx, undefined, 'ctx');
    if (ctx.length > 255)
        throw new RangeError('context should be 255 bytes or less');
    return concatBytes(new Uint8Array([0, ctx.length]), ctx, msg);
}
// DER tag+length plus the shared NIST hash OID arc 2.16.840.1.101.3.4.2.* used by the
// FIPS 204 / FIPS 205 pre-hash wrappers; the final byte selects SHA-256, SHA-512, SHAKE128,
// SHAKE256, or another approved hash/XOF under that subtree.
// 06 09 60 86 48 01 65 03 04 02
const oidNistP = /* @__PURE__ */ Uint8Array.from([6, 9, 0x60, 0x86, 0x48, 1, 0x65, 3, 4, 2]);
/**
 * Output length, in bytes, that each XOF OID under this arc denotes.
 *
 * Unlike a fixed hash, an XOF's OID is a promise about the digest length: RFC 8702
 * defines id-shake128 as SHAKE128 with 256-bit output and id-shake256 as SHAKE256 with
 * 512-bit output, and FIPS 204 / FIPS 205 use exactly those pairings for pre-hash. Both
 * bare noble-hashes defaults are half these values, so neither can be signed under its
 * own OID.
 */
const XOF_OID_OUTPUT_LEN = /* @__PURE__ */ (() => ({
    '060960864801650304020b': 32, // id-shake128, SHAKE128(M, 256)
    '060960864801650304020c': 64, // id-shake256, SHAKE256(M, 512)
}))();
/**
 * Validates that a hash exposes a NIST hash OID and enough collision resistance.
 * Current accepted surface is broader than the FIPS algorithm tables: any hash/XOF under the NIST
 * `2.16.840.1.101.3.4.2.*` subtree is accepted if its effective `outputLen` is strong enough.
 * XOF callers must pass a callable whose `outputLen` matches the digest length they actually intend
 * to sign; bare `shake128` / `shake256` defaults are too short for the stronger prehash modes.
 * @param hash - Hash function to validate.
 * @param requiredStrength - Minimum required collision-resistance strength in bits.
 * @throws If the hash metadata or collision resistance is insufficient. {@link Error}
 * @example
 * Validate that a hash exposes a NIST hash OID and enough collision resistance.
 * ```ts
 * import { sha256 } from '@noble/hashes/sha2.js';
 * import { checkHash } from '@noble/post-quantum/utils.js';
 * checkHash(sha256, 128);
 * ```
 */
function checkHash(hash, requiredStrength = 0) {
    if (typeof hash !== 'function' || typeof hash.create !== 'function')
        throw new TypeError('"hash" expected hash function, got type=' + typeof hash);
    ahash(hash);
    anumber(requiredStrength, 'requiredStrength');
    const oid = hash.oid;
    abytes(oid, undefined, 'hash.oid');
    if (!equalBytes(oid.subarray(0, 10), oidNistP))
        throw new Error('"hash.oid" is invalid: expected NIST hash');
    // FIPS 204 / FIPS 205 require both collision and second-preimage strength; for approved NIST
    // hashes/XOFs under this OID subtree, the collision bound from the configured digest length is
    // the tighter runtime check, so enforce that lower bound here.
    // XOFs under this arc are identified by an OID that fixes their output length:
    // FIPS 204 §5.4.1 (SHAKE128) and FIPS 205 §10.2.2 (both SHAKEs), matching RFC 8702, pair
    // id-shake128 with SHAKE128(M, 256) and id-shake256 with SHAKE256(M, 512). getMessagePrehash embeds
    // hash.oid beside hash(msg), so a shorter digest signs an M' that claims a length
    // it does not have: noble-hashes' bare shake256 defaults to 32 bytes and cleared
    // the collision bound at the 128-bit level, producing signatures a conformant
    // verifier rejects because it recomputes 512 bits. Check the length the OID
    // denotes rather than the generic bound.
    const xofLen = XOF_OID_OUTPUT_LEN[bytesToHex(oid)];
    if (xofLen !== undefined && hash.outputLen !== xofLen) {
        throw new Error('Pre-hash XOF output length must be ' + xofLen + ' bytes for this OID, got: ' + hash.outputLen);
    }
    const collisionResistance = (hash.outputLen * 8) / 2;
    if (requiredStrength > collisionResistance) {
        throw new Error('Pre-hash security strength too low: ' +
            collisionResistance +
            ', required: ' +
            requiredStrength);
    }
}
/**
 * Builds the domain-separated prehash payload for the prehash sign/verify paths.
 * Callers are expected to vet `hash.oid` first, e.g. via `checkHash(...)`; calling this helper
 * directly with a hash object that lacks `oid` currently throws later inside `concatBytes(...)`.
 * Context length `255` is valid; only `ctx.length > 255` is rejected.
 * @param hash - Prehash function.
 * @param msg - Message bytes.
 * @param ctx - Optional context bytes.
 * @returns Domain-separated prehash payload.
 * @throws On wrong argument ranges or values. {@link RangeError}
 * @example
 * Build the domain-separated prehash payload for external hashing.
 * ```ts
 * import { sha256 } from '@noble/hashes/sha2.js';
 * import { getMessagePrehash } from '@noble/post-quantum/utils.js';
 * getMessagePrehash(sha256, new Uint8Array([1, 2]));
 * ```
 */
function getMessagePrehash(hash, msg, ctx = EMPTY$1) {
    checkHash(hash);
    abytes(msg, undefined, 'msg');
    abytes(ctx, undefined, 'ctx');
    if (ctx.length > 255)
        throw new RangeError('context should be 255 bytes or less');
    const hashed = hash(msg);
    return concatBytes(new Uint8Array([1, ctx.length]), ctx, hash.oid, hashed);
}

/**
 * Internal methods for lattice-based ML-KEM and ML-DSA.
 * @module
 */
/*! noble-post-quantum - MIT License (c) 2024 Paul Miller (paulmillr.com) */
/**
 * Creates shared modular arithmetic, NTT, and packing helpers for CRYSTALS schemes.
 * @param opts - Polynomial and transform parameters. See {@link CrystalOpts}.
 * @returns CRYSTALS arithmetic and encoding helpers.
 * @example
 * Create shared modular arithmetic and NTT helpers for a CRYSTALS parameter set.
 * ```ts
 * const crystals = genCrystals({
 *   newPoly: (n) => new Uint16Array(n),
 *   N: 256,
 *   Q: 3329,
 *   F: 3303,
 *   ROOT_OF_UNITY: 17,
 *   brvBits: 7,
 *   isKyber: true,
 * });
 * const reduced = crystals.mod(-1);
 * ```
 */
const genCrystals = (opts) => {
    // isKyber: true means Kyber, false means Dilithium
    const { newPoly, N, Q, F, ROOT_OF_UNITY, brvBits} = opts;
    // Normalize JS `%` into the canonical Z_m representative `[0, modulo-1]` expected by
    // FIPS 203 §2.3 / FIPS 204 §2.3 before downstream mod-q arithmetic.
    const mod = (a, modulo = Q) => {
        const result = (a % modulo) | 0;
        return (result >= 0 ? result | 0 : (modulo + result) | 0) | 0;
    };
    // FIPS 204 §7.4 uses the centered `mod ±` representative for low bits, keeping the
    // positive midpoint when `modulo` is even.
    // Center to `[-floor((modulo-1)/2), floor(modulo/2)]`.
    const smod = (a, modulo = Q) => {
        const r = mod(a, modulo) | 0;
        return (r > modulo >> 1 ? (r - modulo) | 0 : r) | 0;
    };
    // Kyber uses the FIPS 203 Appendix A `BitRev_7` table here via the first 128 entries, while
    // Dilithium uses the FIPS 204 §7.5 / Appendix B `BitRev_8` zetas table over all 256 entries.
    function getZettas() {
        const out = newPoly(N);
        for (let i = 0; i < N; i++) {
            const b = reverseBits(i, brvBits);
            const p = BigInt(ROOT_OF_UNITY) ** BigInt(b) % BigInt(Q);
            out[i] = Number(p) | 0;
        }
        return out;
    }
    const nttZetas = getZettas();
    // Number-Theoretic Transform
    // Explained: https://electricdusk.com/ntt.html
    // Kyber has slightly different params, since there is no 512th primitive root of unity mod q,
    // only 256th primitive root of unity mod. Which also complicates MultiplyNTT.
    const inv = (_a) => {
        throw new Error('not implemented');
    };
    // ML-KEM (Kyber) polynomials always enter the transform reduced to [0, Q), so add/sub only
    // need one conditional correction instead of `%`; measured ~20% faster NTT there.
    // ML-DSA keeps the generic mod() path on purpose: its first forward stage sees centered
    // (negative) coefficients, and `sub(a, t)` can drop below -Q (t is a mul output in [0, Q)),
    // so a single correction is not enough. A guarded fast path with mod() fallback was measured
    // slower than plain `%` for the 23-bit Q (V8 int32 modulo is one div; the branches lose).
    const field = {
            add: (a, b) => mod((a | 0) + (b | 0)) | 0,
            sub: (a, b) => mod((a | 0) - (b | 0)) | 0,
            mul: (a, b) => mod((a | 0) * (b | 0)) | 0,
            inv,
        };
    const nttOpts = {
        N,
        roots: nttZetas,
        invertButterflies: true,
        skipStages: 0,
        brp: false,
    };
    const dif = FFTCore(field, { dit: false, ...nttOpts });
    const dit = FFTCore(field, { dit: true, ...nttOpts });
    const NTT = {
        encode: (r) => {
            return dif(r);
        },
        decode: (r) => {
            dit(r);
            // The inverse-NTT normalization factor is family-specific: FIPS 203 Algorithm 10 line 14
            // uses `128^-1 mod q` for Kyber, while FIPS 204 Algorithm 42 lines 21-23 use `256^-1 mod q`.
            // kyber uses 128 here, because brv && stuff
            for (let i = 0; i < r.length; i++)
                r[i] = mod(F * r[i]);
            return r;
        },
    };
    // Pack one little-endian `d`-bit word per coefficient, matching FIPS 203 ByteEncode /
    // ByteDecode and the FIPS 204 BitsToBytes-based polynomial packing helpers.
    const bitsCoder = (d, c) => {
        // Validate the carry shape once: JS bitwise operations silently truncate wider accumulators.
        for (let i = 0, bufLen = 0; i < N; i++) {
            bufLen += d;
            if (bufLen > 32)
                getMask(bufLen);
            bufLen %= 8;
        }
        const mask = getMask(d);
        const bytesLen = d * (N / 8);
        return {
            bytesLen,
            encode: (poly_) => {
                const poly = poly_;
                const r = new Uint8Array(bytesLen);
                for (let i = 0, buf = 0, bufLen = 0, pos = 0; i < poly.length; i++) {
                    buf |= (c.encode(poly[i]) & mask) << bufLen;
                    bufLen += d;
                    // Take the low byte directly: `& 0xff` matches the previous getMask(bufLen) result
                    // after Uint8Array truncation, without a validated function call per output byte.
                    for (; bufLen >= 8; bufLen -= 8, buf >>= 8)
                        r[pos++] = buf & 0xff;
                }
                return r;
            },
            decode: (bytes) => {
                const r = newPoly(N);
                for (let i = 0, buf = 0, bufLen = 0, pos = 0; i < bytes.length; i++) {
                    buf |= bytes[i] << bufLen;
                    bufLen += 8;
                    for (; bufLen >= d; bufLen -= d, buf >>= d)
                        r[pos++] = c.decode(buf & mask);
                }
                return r;
            },
        };
    };
    return {
        mod,
        smod,
        nttZetas: nttZetas,
        NTT: {
            encode: (r) => NTT.encode(r),
            decode: (r) => NTT.decode(r),
        },
        bitsCoder: bitsCoder,
    };
};
const createXofShake = (shake) => (seed, blockLen) => {
    if (!blockLen)
        blockLen = shake.blockLen;
    // Optimizations that won't mater:
    // - cached seed update (two .update(), on start and on the end)
    // - another cache which cloned into working copy
    // Faster than multiple updates, since seed less than blockLen
    const _seed = new Uint8Array(seed.length + 2);
    _seed.set(seed);
    const seedLen = seed.length;
    const buf = new Uint8Array(blockLen); // == shake128.blockLen
    let h = shake.create({});
    let calls = 0;
    let xofs = 0;
    return {
        stats: () => ({ calls, xofs }),
        get: (x, y) => {
            // Rebind to `seed || x || y` so callers can implement the spec's per-coordinate
            // SHAKE inputs like `rho || j || i` and `rho || IntegerToBytes(counter, 2)`.
            _seed[seedLen + 0] = x;
            _seed[seedLen + 1] = y;
            h.destroy();
            h = shake.create({}).update(_seed);
            calls++;
            return () => {
                xofs++;
                return h.xofInto(buf);
            };
        },
        clean: () => {
            h.destroy();
            cleanBytes(buf, _seed);
        },
    };
};
/**
 * SHAKE128-based extendable-output reader factory used by ML-KEM.
 * `get(x, y)` selects one coordinate pair at a time; calling it again invalidates previously
 * returned readers, and each squeeze reuses one mutable internal output buffer.
 * @param seed - Seed bytes for the reader.
 * @param blockLen - Optional output block length.
 * @returns Stateful XOF reader.
 * @example
 * Build the ML-KEM SHAKE128 matrix expander and read one block.
 * ```ts
 * import { randomBytes } from '@noble/post-quantum/utils.js';
 * import { XOF128 } from '@noble/post-quantum/_crystals.js';
 * const reader = XOF128(randomBytes(32));
 * const block = reader.get(0, 0)();
 * ```
 */
const XOF128 = /* @__PURE__ */ createXofShake(shake128);
/**
 * SHAKE256-based extendable-output reader factory used by ML-DSA.
 * `get(x, y)` appends raw one-byte coordinates to the seed, invalidates previously returned
 * readers, and reuses one mutable internal output buffer for each squeeze.
 * @param seed - Seed bytes for the reader.
 * @param blockLen - Optional output block length.
 * @returns Stateful XOF reader.
 * @example
 * Build the ML-DSA SHAKE256 coefficient expander and read one block.
 * ```ts
 * import { randomBytes } from '@noble/post-quantum/utils.js';
 * import { XOF256 } from '@noble/post-quantum/_crystals.js';
 * const reader = XOF256(randomBytes(32));
 * const block = reader.get(0, 0)();
 * ```
 */
const XOF256 = /* @__PURE__ */ createXofShake(shake256);

/**
 * ML-DSA: Module Lattice-based Digital Signature Algorithm from
 * [FIPS-204](https://csrc.nist.gov/pubs/fips/204/ipd). A.k.a. CRYSTALS-Dilithium.
 *
 * Has similar internals to ML-KEM, but their keys and params are different.
 * Check out [official site](https://www.pq-crystals.org/dilithium/index.shtml),
 * [repo](https://github.com/pq-crystals/dilithium).
 * @module
 */
/*! noble-post-quantum - MIT License (c) 2024 Paul Miller (paulmillr.com) */
/**
 * Keys each internal surface accepts.
 *
 * `context` is deliberately absent from both. The internal functions never read it: the
 * public wrappers consume it when they format `M'` and must not pass it down, because a
 * key that is accepted and then not acted on is the same silent downgrade this validation
 * exists to prevent. `externalMu` is the mirror case, existing here and rejected above.
 * `extraEntropy` is signing-only, so verification does not take it either.
 */
const INTERNAL_SIG_OPT_KEYS = /* @__PURE__ */ Object.freeze([
    'extraEntropy',
    'externalMu',
]);
const INTERNAL_VER_OPT_KEYS = /* @__PURE__ */ Object.freeze(['externalMu']);
function validateInternalOpts(opts, allowed) {
    const normalized = checkOptKeys(opts, allowed);
    if (normalized.externalMu !== undefined)
        abool(normalized.externalMu, 'opts.externalMu');
    return normalized;
}
// Constants
// FIPS 204 fixes ML-DSA over R = Z[X]/(X^256 + 1), so every polynomial has 256 coefficients.
const N = 256;
// 2**23 − 2**13 + 1, 23 bits: multiply will be 46. We have enough precision in JS to avoid bigints
const Q = 8380417;
// FIPS 204 §2.5 / Table 1 fixes zeta = 1753 as the 512th root of unity used by ML-DSA's NTT.
const ROOT_OF_UNITY = 1753;
// f = 256**−1 mod q, pow(256, -1, q) = 8347681 (python3)
const F = 8347681;
// FIPS 204 Table 1 / §7.4 fixes d = 13 dropped low bits for Power2Round on t.
const D = 13;
// FIPS 204 Table 1 fixes gamma2 to (q-1)/88 for ML-DSA-44 and (q-1)/32 for ML-DSA-65/87;
// §7.4 then uses alpha = 2*gamma2 for Decompose / MakeHint / UseHint.
// Dilithium is kinda parametrized over GAMMA2, but everything will break with any other value.
const GAMMA2_1 = Math.floor((Q - 1) / 88) | 0;
const GAMMA2_2 = Math.floor((Q - 1) / 32) | 0;
/** Internal params for different versions of ML-DSA  */
// prettier-ignore
/** Built-in ML-DSA parameter presets keyed by security categories `2/3/5`
 * for `ml_dsa44` / `ml_dsa65` / `ml_dsa87`.
 * This is only the Table 1 subset used directly here: `BETA = TAU * ETA` is derived later,
 * while `C_TILDE_BYTES`, `TR_BYTES`, `CRH_BYTES`, and `securityLevel` live in the preset wrappers.
 */
const PARAMS = /* @__PURE__ */ (() => Object.freeze({
    2: Object.freeze({
        K: 4, L: 4, D, GAMMA1: 2 ** 17, GAMMA2: GAMMA2_1, TAU: 39, ETA: 2, OMEGA: 80
    }),
    3: Object.freeze({
        K: 6, L: 5, D, GAMMA1: 2 ** 19, GAMMA2: GAMMA2_2, TAU: 49, ETA: 4, OMEGA: 55
    }),
    5: Object.freeze({
        K: 8, L: 7, D, GAMMA1: 2 ** 19, GAMMA2: GAMMA2_2, TAU: 60, ETA: 2, OMEGA: 75
    }),
}))();
const newPoly = (n) => new Int32Array(n);
// Shared CRYSTALS helper in the ML-DSA branch: non-Kyber mode, 8-bit bit-reversal,
// and Int32Array polys because ordinary-form coefficients can be negative / centered.
const crystals = /* @__PURE__ */ genCrystals({
    N,
    Q,
    F,
    ROOT_OF_UNITY,
    newPoly,
    brvBits: 8,
});
const id = (n) => n;
// compress()/verify() must be compatible in both directions:
// wrap the shared d-bit packer with the FIPS 204 SimpleBitPack / BitPack coefficient maps.
// malformed-input rejection only happens through the optional verify hook.
const polyCoder = (d, compress = id, verify = id) => crystals.bitsCoder(d, {
    encode: (i) => compress(verify(i)),
    decode: (i) => verify(compress(i)),
});
// Mutates `a` in place; callers must pass same-length polynomials.
// NOTE: conditional-reduction variants (as in ml-kem) were measured performance-neutral here —
// int32 `%` with 23-bit Q is already cheap — so the simpler mod() form is kept for audit.
const polyAdd = (a_, b_) => {
    const a = a_;
    const b = b_;
    for (let i = 0; i < a.length; i++)
        a[i] = crystals.mod(a[i] + b[i]);
    return a;
};
// Mutates `a` in place; callers must pass same-length polynomials.
const polySub = (a_, b_) => {
    const a = a_;
    const b = b_;
    for (let i = 0; i < a.length; i++)
        a[i] = crystals.mod(a[i] - b[i]);
    return a;
};
// Mutates `p` in place and assumes it is a decoded `t1`-range polynomial.
const polyShiftl = (p_) => {
    const p = p_;
    for (let i = 0; i < N; i++)
        p[i] <<= D;
    return p;
};
const polyChknorm = (p_, B) => {
    const p = p_;
    // FIPS 204 Algorithms 7 and 8 express the same centered-norm check with explicit inequalities.
    for (let i = 0; i < N; i++)
        if (Math.abs(crystals.smod(p[i])) >= B)
            return true;
    return false;
};
// Both inputs must already be in NTT / `T_q` form.
const MultiplyNTTs = (a_, b_) => {
    const a = a_;
    const b = b_;
    // NOTE: we don't use montgomery reduction in code, since it requires 64 bit ints,
    // which is not available in JS. mod(a[i] * b[i]) is ok, since Q is 23 bit,
    // which means a[i] * b[i] is 46 bit, which is safe to use in JS. (number is 53 bits).
    // Barrett reduction is slower than mod :(
    const c = newPoly(N);
    for (let i = 0; i < a.length; i++)
        c[i] = crystals.mod(a[i] * b[i]);
    return c;
};
// Return poly in NTT representation
function RejNTTPoly(xof_) {
    const xof = xof_;
    // Samples a polynomial ∈ Tq. xof() must return byte lengths divisible by 3.
    const r = newPoly(N);
    // NOTE: we can represent 3xu24 as 4xu32, but it doesn't improve perf :(
    for (let j = 0; j < N;) {
        const b = xof();
        if (b.length % 3)
            throw new Error('RejNTTPoly: unaligned block');
        for (let i = 0; j < N && i <= b.length - 3; i += 3) {
            // FIPS 204 Algorithm 14 clears the top bit of b2 before forming the 23-bit candidate.
            const t = (b[i + 0] | (b[i + 1] << 8) | (b[i + 2] << 16)) & 0x7fffff; // 3 bytes
            if (t < Q)
                r[j++] = t;
        }
    }
    return r;
}
// Instantiate one ML-DSA parameter set from the Table 1 lattice constants plus the
// Table 2 byte lengths / hash-width choices used by the public wrappers below.
function getDilithium(opts_) {
    const opts = opts_;
    const { K, L, GAMMA1, GAMMA2, TAU, ETA, OMEGA } = opts;
    const { CRH_BYTES, TR_BYTES, C_TILDE_BYTES, XOF128, XOF256, securityLevel } = opts;
    if (![2, 4].includes(ETA))
        throw new Error('Wrong ETA');
    if (![1 << 17, 1 << 19].includes(GAMMA1))
        throw new Error('Wrong GAMMA1');
    if (![GAMMA2_1, GAMMA2_2].includes(GAMMA2))
        throw new Error('Wrong GAMMA2');
    const BETA = TAU * ETA;
    const decompose = (r) => {
        // Decomposes r into (r1, r0) such that r ≡ r1(2γ2) + r0 mod q.
        const rPlus = crystals.mod(r);
        const r0 = crystals.smod(rPlus, 2 * GAMMA2) | 0;
        // FIPS 204 Algorithm 36 folds the top bucket `q-1` back to `(r1, r0) = (0, r0-1)`.
        if (rPlus - r0 === Q - 1)
            return { r1: 0 | 0, r0: (r0 - 1) | 0 };
        const r1 = Math.floor((rPlus - r0) / (2 * GAMMA2)) | 0;
        return { r1, r0 }; // r1 = HighBits, r0 = LowBits
    };
    const HighBits = (r) => decompose(r).r1;
    const LowBits = (r) => decompose(r).r0;
    const MakeHint = (z, r) => {
        // Compute hint bit indicating whether adding z to r alters the high bits of r.
        // FIPS 204 §6.2 also permits the Section 5.1 alternative from [6], which uses the
        // transformed low-bits/high-bits state at this call site instead of Algorithm 39 literally.
        // This optimized predicate only applies to those transformed Section 5.1 inputs; it is
        // not a drop-in replacement for Algorithm 39 on arbitrary `(z, r)` pairs.
        // From dilithium code
        const res0 = z <= GAMMA2 || z > Q - GAMMA2 || (z === Q - GAMMA2 && r === 0) ? 0 : 1;
        // from FIPS204:
        // // const r1 = HighBits(r);
        // // const v1 = HighBits(r + z);
        // // const res1 = +(r1 !== v1);
        // But they return different results! However, decompose is same.
        // So, either there is a bug in Dilithium ref implementation or in FIPS204.
        // For now, lets use dilithium one, so test vectors can be passed.
        // The round-3 Dilithium / ML-DSA code uses the same low-bits / high-bits convention after
        // `r0 += ct0`.
        // See dilithium-py README section "Optimising decomposition and making hints".
        return res0;
    };
    // m = (q-1)/(2γ2): 44 for ML-DSA-44, 16 for 65/87. Hoisted out of UseHint, which runs
    // per coefficient during verification.
    const HINT_M = Math.floor((Q - 1) / (2 * GAMMA2));
    const UseHint = (h, r) => {
        // Returns the high bits of r adjusted according to hint h
        const { r1, r0 } = decompose(r);
        // 3: if h = 1 and r0 > 0 return (r1 + 1) mod m
        // 4: if h = 1 and r0 ≤ 0 return (r1 − 1) mod m
        if (h === 1)
            return r0 > 0 ? crystals.mod(r1 + 1, HINT_M) | 0 : crystals.mod(r1 - 1, HINT_M) | 0;
        return r1 | 0;
    };
    const Power2Round = (r) => {
        // Decomposes r into (r1, r0) such that r ≡ r1*(2**d) + r0 mod q.
        const rPlus = crystals.mod(r);
        const r0 = crystals.smod(rPlus, 2 ** D) | 0;
        return { r1: Math.floor((rPlus - r0) / 2 ** D) | 0, r0 };
    };
    const hintCoder = {
        bytesLen: OMEGA + K,
        encode: (h_) => {
            const h = h_;
            if (h === false)
                throw new Error('hint.encode: hint is false'); // should never happen
            const res = new Uint8Array(OMEGA + K);
            for (let i = 0, k = 0; i < K; i++) {
                for (let j = 0; j < N; j++)
                    if (h[i][j] !== 0)
                        res[k++] = j;
                res[OMEGA + i] = k;
            }
            return res;
        },
        decode: (buf) => {
            const h = [];
            let k = 0;
            for (let i = 0; i < K; i++) {
                const hi = newPoly(N);
                if (buf[OMEGA + i] < k || buf[OMEGA + i] > OMEGA)
                    return false;
                for (let j = k; j < buf[OMEGA + i]; j++) {
                    if (j > k && buf[j] <= buf[j - 1])
                        return false;
                    hi[buf[j]] = 1;
                }
                k = buf[OMEGA + i];
                h.push(hi);
            }
            for (let j = k; j < OMEGA; j++)
                if (buf[j] !== 0)
                    return false;
            return h;
        },
    };
    const ETACoder = polyCoder(ETA === 2 ? 3 : 4, (i) => ETA - i, (i) => {
        if (!(-ETA <= i && i <= ETA))
            throw new Error(`malformed key s1/s3 ${i} outside of ETA range [${-ETA}, ${ETA}]`);
        return i;
    });
    const T0Coder = polyCoder(13, (i) => (1 << (D - 1)) - i);
    const T1Coder = polyCoder(10);
    // Requires smod. Need to fix!
    const ZCoder = polyCoder(GAMMA1 === 1 << 17 ? 18 : 20, (i) => crystals.smod(GAMMA1 - i));
    const W1Coder = polyCoder(GAMMA2 === GAMMA2_1 ? 6 : 4);
    const W1Vec = vecCoder(W1Coder, K);
    // Main structures
    const publicCoder = splitCoder('publicKey', 32, vecCoder(T1Coder, K));
    const secretCoder = splitCoder('secretKey', 32, 32, TR_BYTES, vecCoder(ETACoder, L), vecCoder(ETACoder, K), vecCoder(T0Coder, K));
    const sigCoder = splitCoder('signature', C_TILDE_BYTES, vecCoder(ZCoder, L), hintCoder);
    const CoefFromHalfByte = ETA === 2
        ? (n) => (n < 15 ? 2 - (n % 5) : false)
        : (n) => (n < 9 ? 4 - n : false);
    // Return poly in ordinary representation.
    // This helper returns ordinary-form `[-ETA, ETA]` coefficients for ExpandS; callers apply
    // `NTT.encode()` later when needed.
    function RejBoundedPoly(xof_) {
        const xof = xof_;
        // Samples an element a ∈ Rq with coeffcients in [−η, η] computed via rejection sampling from ρ.
        const r = newPoly(N);
        for (let j = 0; j < N;) {
            const b = xof();
            for (let i = 0; j < N && i < b.length; i += 1) {
                // half byte. Should be superfast with vector instructions. But very slow with js :(
                const d1 = CoefFromHalfByte(b[i] & 0x0f);
                const d2 = CoefFromHalfByte((b[i] >> 4) & 0x0f);
                if (d1 !== false)
                    r[j++] = d1;
                if (j < N && d2 !== false)
                    r[j++] = d2;
            }
        }
        return r;
    }
    const SampleInBall = (seed) => {
        // Samples a polynomial c ∈ Rq with coeffcients from {−1, 0, 1} and Hamming weight τ
        const pre = newPoly(N);
        const s = shake256.create({}).update(seed);
        const buf = new Uint8Array(shake256.blockLen);
        s.xofInto(buf);
        // FIPS 204 Algorithm 29 uses the first 8 squeezed bytes as the 64 sign bits `h`,
        // then rejection-samples coefficient positions from the remaining XOF stream.
        const masks = buf.slice(0, 8);
        for (let i = N - TAU, pos = 8, maskPos = 0, maskBit = 0; i < N; i++) {
            let b = i + 1;
            for (; b > i;) {
                b = buf[pos++];
                if (pos < shake256.blockLen)
                    continue;
                s.xofInto(buf);
                pos = 0;
            }
            pre[i] = pre[b];
            pre[b] = 1 - (((masks[maskPos] >> maskBit++) & 1) << 1);
            if (maskBit >= 8) {
                maskPos++;
                maskBit = 0;
            }
        }
        return pre;
    };
    const polyPowerRound = (p_) => {
        const p = p_;
        const res0 = newPoly(N);
        const res1 = newPoly(N);
        for (let i = 0; i < p.length; i++) {
            const { r0, r1 } = Power2Round(p[i]);
            res0[i] = r0;
            res1[i] = r1;
        }
        return { r0: res0, r1: res1 };
    };
    const polyUseHint = (u_, h_) => {
        const u = u_;
        const h = h_;
        // In-place on `u`: verification only needs the recovered high bits, so reuse the
        // temporary `wApprox` buffer instead of allocating another polynomial.
        for (let i = 0; i < N; i++)
            u[i] = UseHint(h[i], u[i]);
        return u;
    };
    const polyMakeHint = (a_, b_) => {
        const a = a_;
        const b = b_;
        const v = newPoly(N);
        let cnt = 0;
        for (let i = 0; i < N; i++) {
            const h = MakeHint(a[i], b[i]);
            v[i] = h;
            cnt += h;
        }
        return { v, cnt };
    };
    const signRandBytes = 32;
    const seedCoder = splitCoder('seed', 32, 64, 32);
    // API & argument positions are exactly as in FIPS204.
    const internal = Object.freeze({
        info: Object.freeze({ type: 'internal-ml-dsa' }),
        lengths: Object.freeze({
            secretKey: secretCoder.bytesLen,
            publicKey: publicCoder.bytesLen,
            seed: 32,
            signature: sigCoder.bytesLen,
            signRand: signRandBytes,
        }),
        keygen: (seed) => {
            // H(𝜉||IntegerToBytes(𝑘, 1)||IntegerToBytes(ℓ, 1), 128) 2: ▷ expand seed
            const seedDst = new Uint8Array(32 + 2);
            const randSeed = seed === undefined;
            if (randSeed)
                seed = randomBytes(32);
            abytesDoc(seed, 32, 'seed');
            seedDst.set(seed);
            if (randSeed)
                cleanBytes(seed);
            seedDst[32] = K;
            seedDst[33] = L;
            const [rho, rhoPrime, K_] = seedCoder.decode(shake256(seedDst, { dkLen: seedCoder.bytesLen }));
            const xofPrime = XOF256(rhoPrime);
            const s1 = [];
            for (let i = 0; i < L; i++)
                s1.push(RejBoundedPoly(xofPrime.get(i & 0xff, (i >> 8) & 0xff)));
            const s2 = [];
            for (let i = L; i < L + K; i++)
                s2.push(RejBoundedPoly(xofPrime.get(i & 0xff, (i >> 8) & 0xff)));
            const s1Hat = s1.map((i) => crystals.NTT.encode(i.slice()));
            const t0 = [];
            const t1 = [];
            const xof = XOF128(rho);
            const t = newPoly(N);
            for (let i = 0; i < K; i++) {
                // t ← NTT−1(A*NTT(s1)) + s2
                cleanBytes(t); // don't-reallocate
                for (let j = 0; j < L; j++) {
                    const aij = RejNTTPoly(xof.get(j, i)); // super slow!
                    polyAdd(t, MultiplyNTTs(aij, s1Hat[j]));
                }
                crystals.NTT.decode(t);
                const { r0, r1 } = polyPowerRound(polyAdd(t, s2[i])); // (t1, t0) ← Power2Round(t, d)
                t0.push(r0);
                t1.push(r1);
            }
            const publicKey = publicCoder.encode([rho, t1]); // pk ← pkEncode(ρ, t1)
            const tr = shake256(publicKey, { dkLen: TR_BYTES }); // tr ← H(BytesToBits(pk), 512)
            // sk ← skEncode(ρ, K,tr, s1, s2, t0)
            const secretKey = secretCoder.encode([rho, K_, tr, s1, s2, t0]);
            xof.clean();
            xofPrime.clean();
            // STATS
            // Kyber512: { calls: 4, xofs: 12 }, Kyber768: { calls: 9, xofs: 27 },
            // Kyber1024: { calls: 16, xofs: 48 }
            // DSA44: { calls: 24, xofs: 24 }, DSA65: { calls: 41, xofs: 41 },
            // DSA87: { calls: 71, xofs: 71 }
            cleanBytes(rho, rhoPrime, K_, s1, s2, s1Hat, t, t0, t1, tr, seedDst);
            return {
                publicKey: publicKey,
                secretKey: secretKey,
            };
        },
        getPublicKey: (secretKey) => {
            // (ρ, K,tr, s1, s2, t0) ← skDecode(sk)
            const [rho, _K, _tr, s1, s2, _t0] = secretCoder.decode(secretKey);
            const xof = XOF128(rho);
            const s1Hat = s1.map((p) => crystals.NTT.encode(p.slice()));
            const t1 = [];
            const tmp = newPoly(N);
            for (let i = 0; i < K; i++) {
                tmp.fill(0);
                for (let j = 0; j < L; j++) {
                    const aij = RejNTTPoly(xof.get(j, i)); // A_ij in NTT
                    polyAdd(tmp, MultiplyNTTs(aij, s1Hat[j])); // += A_ij * s1_j
                }
                crystals.NTT.decode(tmp); // NTT⁻¹
                polyAdd(tmp, s2[i]); // t_i = A·s1 + s2
                const { r1 } = polyPowerRound(tmp); // r1 = t1, r0 ≈ t0
                t1.push(r1);
            }
            xof.clean();
            cleanBytes(tmp, s1Hat, _t0, s1, s2);
            return publicCoder.encode([rho, t1]);
        },
        // NOTE: random is optional.
        sign: (msg, secretKey, opts = {}) => {
            opts = validateSigOpts(opts, INTERNAL_SIG_OPT_KEYS);
            opts = validateInternalOpts(opts, INTERNAL_SIG_OPT_KEYS);
            const { extraEntropy: random, externalMu = false } = opts;
            // FIPS 204 external-mu mode expects the 64-byte message representative µ = H(tr || M).
            if (externalMu)
                abytesDoc(msg, CRH_BYTES, 'mu');
            // Prepare entropy before touching decoded secrets: randomBytes() may throw, and an RNG
            // failure must not leave expanded secret-polynomial copies behind.
            const ownRnd = random === false || random === undefined;
            const rnd = random === false
                ? new Uint8Array(32)
                : random === undefined
                    ? randomBytes(signRandBytes)
                    : random;
            abytesDoc(rnd, 32, 'extraEntropy');
            // This part can be pre-cached per secretKey, but there is only minor performance improvement,
            // since we re-use a lot of variables to computation.
            // (ρ, K,tr, s1, s2, t0) ← skDecode(sk)
            const decoded = (() => {
                try {
                    return secretCoder.decode(secretKey);
                }
                catch (error) {
                    // A malformed key must not strand entropy owned by the library.
                    if (ownRnd)
                        cleanBytes(rnd);
                    throw error;
                }
            })();
            const [rho, _K, tr, s1, s2, t0] = decoded;
            // Cache matrix to avoid re-compute later
            const A = []; // A ← ExpandA(ρ)
            const xof = XOF128(rho);
            for (let i = 0; i < K; i++) {
                const pv = [];
                for (let j = 0; j < L; j++)
                    pv.push(RejNTTPoly(xof.get(j, i)));
                A.push(pv);
            }
            xof.clean();
            for (let i = 0; i < L; i++)
                crystals.NTT.encode(s1[i]); // sˆ1 ← NTT(s1)
            for (let i = 0; i < K; i++) {
                crystals.NTT.encode(s2[i]); // sˆ2 ← NTT(s2)
                crystals.NTT.encode(t0[i]); // tˆ0 ← NTT(t0)
            }
            // This part is per msg
            const mu = externalMu
                ? msg
                : // 6: µ ← H(tr||M, 512)
                    //    ▷ Compute message representative µ
                    shake256.create({ dkLen: CRH_BYTES }).update(tr).update(msg).digest();
            const rhoprime = shake256
                .create({ dkLen: CRH_BYTES })
                .update(_K)
                .update(rnd)
                .update(mu)
                .digest(); // ρ′← H(K||rnd||µ, 512)
            // Only wipe entropy we generated; caller-provided extraEntropy stays caller-owned.
            if (ownRnd)
                cleanBytes(rnd);
            abytesDoc(rhoprime, CRH_BYTES);
            const x256 = XOF256(rhoprime, ZCoder.bytesLen);
            //  Rejection sampling loop
            main_loop: for (let kappa = 0;;) {
                const y = [];
                // y ← ExpandMask(ρ , κ)
                for (let i = 0; i < L; i++, kappa++)
                    y.push(ZCoder.decode(x256.get(kappa & 0xff, kappa >> 8)()));
                const z = y.map((i) => crystals.NTT.encode(i.slice()));
                const w = [];
                for (let i = 0; i < K; i++) {
                    // w ← NTT−1(A ◦ NTT(y))
                    const wi = newPoly(N);
                    for (let j = 0; j < L; j++)
                        polyAdd(wi, MultiplyNTTs(A[i][j], z[j]));
                    crystals.NTT.decode(wi);
                    w.push(wi);
                }
                const w1 = w.map((j) => j.map(HighBits)); // w1 ← HighBits(w)
                // Commitment hash: c˜ ∈{0, 1 2λ } ← H(µ||w1Encode(w1), 2λ)
                const cTilde = shake256
                    .create({ dkLen: C_TILDE_BYTES })
                    .update(mu)
                    .update(W1Vec.encode(w1))
                    .digest();
                // Verifer’s challenge
                // c ← SampleInBall(c˜1); cˆ ← NTT(c)
                const cHat = crystals.NTT.encode(SampleInBall(cTilde));
                // ⟨⟨cs1⟩⟩ ← NTT−1(cˆ◦ sˆ1)
                const cs1 = s1.map((i) => MultiplyNTTs(i, cHat));
                for (let i = 0; i < L; i++) {
                    polyAdd(crystals.NTT.decode(cs1[i]), y[i]); // z ← y + ⟨⟨cs1⟩⟩
                    if (polyChknorm(cs1[i], GAMMA1 - BETA)) {
                        // Rejected. Wipe this iteration's secret-derived buffers before retrying; the
                        // accepted path wipes the same set, and only the persistent key material (s1, s2,
                        // t0, A, rhoprime) is kept for the next iteration and cleaned at the very end.
                        cleanBytes(cTilde, cs1, cHat, w1, w, z, y);
                        continue main_loop; // ||z||∞ ≥ γ1 − β
                    }
                }
                // cs1 is now z (▷ Signer’s response)
                let cnt = 0;
                const h = [];
                for (let i = 0; i < K; i++) {
                    const cs2 = crystals.NTT.decode(MultiplyNTTs(s2[i], cHat)); // ⟨⟨cs2⟩⟩ ← NTT−1(cˆ◦ sˆ2)
                    const r0 = polySub(w[i], cs2).map(LowBits); // r0 ← LowBits(w − ⟨⟨cs2⟩⟩)
                    if (polyChknorm(r0, GAMMA2 - BETA)) {
                        cleanBytes(cTilde, cs1, cHat, w1, w, z, y, h, cs2, r0);
                        continue main_loop; // ||r0||∞ ≥ γ2 − β
                    }
                    const ct0 = crystals.NTT.decode(MultiplyNTTs(t0[i], cHat)); // ⟨⟨ct0⟩⟩ ← NTT−1(cˆ◦ tˆ0)
                    if (polyChknorm(ct0, GAMMA2)) {
                        cleanBytes(cTilde, cs1, cHat, w1, w, z, y, h, cs2, r0, ct0);
                        continue main_loop;
                    }
                    polyAdd(r0, ct0);
                    // ▷ Signer’s hint
                    const hint = polyMakeHint(r0, w1[i]); // h ← MakeHint(−⟨⟨ct0⟩⟩, w− ⟨⟨cs2⟩⟩ + ⟨⟨ct0⟩⟩)
                    h.push(hint.v);
                    cnt += hint.cnt;
                }
                if (cnt > OMEGA) {
                    cleanBytes(cTilde, cs1, cHat, w1, w, z, y, h);
                    continue; // the number of 1’s in h is greater than ω
                }
                x256.clean();
                const res = sigCoder.encode([cTilde, cs1, h]); // σ ← sigEncode(c˜, z mod±q, h)
                // rho, _K, tr is subarray of secretKey, cannot clean.
                cleanBytes(cTilde, cs1, h, cHat, w1, w, z, y, rhoprime, s1, s2, t0, ...A);
                // `externalMu` hands ownership of `mu` to the caller,
                // so only wipe the internally derived digest form here;
                // zeroizing caller memory would break the caller's own reuse / verify path.
                if (!externalMu)
                    cleanBytes(mu);
                return res;
            }
            // @ts-ignore
            throw new Error('Unreachable code path reached, report this error');
        },
        verify: (sig, msg, publicKey, opts = {}) => {
            opts = validateInternalOpts(opts, INTERNAL_VER_OPT_KEYS);
            const { externalMu = false } = opts;
            // FIPS 204 external-mu mode expects the 64-byte message representative µ = H(tr || M).
            if (externalMu)
                abytesDoc(msg, CRH_BYTES, 'mu');
            // ML-DSA.Verify(pk, M, σ): Verifes a signature σ for a message M.
            const [rho, t1] = publicCoder.decode(publicKey); // (ρ, t1) ← pkDecode(pk)
            const tr = shake256(publicKey, { dkLen: TR_BYTES }); // 6: tr ← H(BytesToBits(pk), 512)
            if (sig.length !== sigCoder.bytesLen)
                return false; // return false instead of exception
            // (c˜, z, h) ← sigDecode(σ)
            // ▷ Signer’s commitment hash c ˜, response z and hint
            const [cTilde, z, h] = sigCoder.decode(sig);
            if (h === false)
                return false; // if h = ⊥ then return false
            for (let i = 0; i < L; i++)
                if (polyChknorm(z[i], GAMMA1 - BETA))
                    return false;
            const mu = externalMu
                ? msg
                : // 7: µ ← H(tr||M, 512)
                    shake256.create({ dkLen: CRH_BYTES }).update(tr).update(msg).digest();
            // Compute verifer’s challenge from c˜
            const c = crystals.NTT.encode(SampleInBall(cTilde)); // c ← SampleInBall(c˜1)
            const zNtt = z.map((i) => i.slice()); // zNtt = NTT(z)
            for (let i = 0; i < L; i++)
                crystals.NTT.encode(zNtt[i]);
            const wTick1 = [];
            const xof = XOF128(rho);
            for (let i = 0; i < K; i++) {
                const ct12d = MultiplyNTTs(crystals.NTT.encode(polyShiftl(t1[i])), c); //c * t1 * (2**d)
                const Az = newPoly(N); // // A * z
                for (let j = 0; j < L; j++) {
                    const aij = RejNTTPoly(xof.get(j, i)); // A[i][j] inplace
                    polyAdd(Az, MultiplyNTTs(aij, zNtt[j]));
                }
                // wApprox = A*z - c*t1 * (2**d)
                const wApprox = crystals.NTT.decode(polySub(Az, ct12d));
                // Reconstruction of signer’s commitment
                wTick1.push(polyUseHint(wApprox, h[i])); // w ′ ← UseHint(h, w'approx )
            }
            xof.clean();
            // c˜′← H (µ||w1Encode(w′1), 2λ),  Hash it; this should match c˜
            const c2 = shake256
                .create({ dkLen: C_TILDE_BYTES })
                .update(mu)
                .update(W1Vec.encode(wTick1))
                .digest();
            // Additional checks in FIPS-204:
            // [[ ||z||∞ < γ1 − β ]] and [[c ˜ = c˜′]] and [[number of 1’s in h is ≤ ω]]
            for (const t of h) {
                const sum = t.reduce((acc, i) => acc + i, 0);
                if (!(sum <= OMEGA))
                    return false;
            }
            for (const t of z)
                if (polyChknorm(t, GAMMA1 - BETA))
                    return false;
            return equalBytes(cTilde, c2);
        },
    });
    return Object.freeze({
        info: Object.freeze({ type: 'ml-dsa' }),
        internal,
        securityLevel: securityLevel,
        keygen: internal.keygen,
        lengths: internal.lengths,
        getPublicKey: internal.getPublicKey,
        sign: (msg, secretKey, opts = {}) => {
            opts = validateSigOpts(opts);
            const M = getMessage(msg, opts.context);
            // `context` is consumed by getMessage() above; forwarding it would make the internal
            // surface accept a key it never reads.
            const res = internal.sign(M, secretKey, {
                extraEntropy: opts.extraEntropy,
                externalMu: false,
            });
            cleanBytes(M);
            return res;
        },
        verify: (sig, msg, publicKey, opts = {}) => {
            opts = validateVerOpts(opts);
            abytesDoc(sig, undefined, 'signature');
            return internal.verify(sig, getMessage(msg, opts.context), publicKey, { externalMu: false });
        },
        prehash: (hash) => {
            checkHash(hash, securityLevel);
            const rawHash = hash;
            return Object.freeze({
                info: Object.freeze({ type: 'hashml-dsa' }),
                securityLevel: securityLevel,
                lengths: internal.lengths,
                keygen: internal.keygen,
                getPublicKey: internal.getPublicKey,
                sign: (msg, secretKey, opts = {}) => {
                    opts = validateSigOpts(opts);
                    const M = getMessagePrehash(rawHash, msg, opts.context);
                    // As above: getMessagePrehash() consumes `context`, so it must not travel further.
                    const res = internal.sign(M, secretKey, {
                        extraEntropy: opts.extraEntropy,
                        externalMu: false,
                    });
                    cleanBytes(M);
                    return res;
                },
                verify: (sig, msg, publicKey, opts = {}) => {
                    opts = validateVerOpts(opts);
                    abytesDoc(sig, undefined, 'signature');
                    return internal.verify(sig, getMessagePrehash(rawHash, msg, opts.context), publicKey, {
                        externalMu: false,
                    });
                },
            });
        },
    });
}
/** ML-DSA-87 for 256-bit security level. OK after 2030, as per ASD. */
const ml_dsa87 = /* @__PURE__ */ (() => getDilithium({
    ...PARAMS[5],
    CRH_BYTES: 64,
    TR_BYTES: 64,
    C_TILDE_BYTES: 64,
    XOF128,
    XOF256,
    securityLevel: 256,
}))();

/** Direct restricted native transfer for H3; canonical raw key/signature,
 * compact fixed-width account digests and raw dependency digests. */
const MAX = PQ_H3_MAX_TRANSACTION_BYTES, limits$2 = { maxBytes: MAX, maxDepth: 6, maxNodes: 64 };
const same$2 = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const check$1 = (x, msg) => { if (!x)
    throw new TypeError(msg); };
function bytes$2(x, max, exact = false) { if (!(x instanceof Uint8Array) || !x.length || (exact ? x.length !== max : x.length > max))
    throw new TypeError('Invalid bounded H3 transfer bytes'); return Uint8Array.from(x); }
const verified = new WeakMap();
const dependencyPrefix = PQ_H3_ID_PREFIX + 'transaction:';
function encodeH3UnsignedTransfer(input) {
    check$1(input && Object.keys(input).every(k => ['from', 'recipient', 'amount', 'nonce', 'timestamp', 'priority', 'dependsOn'].includes(k)), 'Unknown H3 transfer field');
    const sender = decodePqH3Address(input.from), recipient = decodePqH3Address(input.recipient);
    check$1(typeof input.amount === 'bigint' && input.amount > 0n && input.amount < (1n << 256n), 'Invalid H3 transfer amount');
    check$1(Number.isSafeInteger(input.nonce) && input.nonce >= 1 && Number.isSafeInteger(input.timestamp) && input.timestamp >= 0 && !Object.is(input.timestamp, -0), 'Invalid H3 transfer coordinates');
    check$1(input.priority === undefined || typeof input.priority === 'boolean', 'Invalid H3 transfer priority');
    const deps = input.dependsOn ?? [];
    check$1(Array.isArray(deps) && deps.length <= 8 && new Set(deps).size === deps.length, 'Invalid H3 dependency list');
    const rawDeps = deps.map(id => hexToBytes(assertPqH3Id(id, 'transaction').slice(dependencyPrefix.length)));
    return encodeValue$1(['h3-transfer:v1', sender, recipient, input.amount, input.nonce, input.timestamp, input.priority ?? null, rawDeps], limits$2);
}
function decodeH3UnsignedTransfer(encoded) {
    const raw = bytes$2(encoded, MAX), d = decodeValue$1(raw, limits$2);
    if (!Array.isArray(d) || d.length !== 8 || d[0] !== 'h3-transfer:v1' || !Array.isArray(d[7]) || !(d[6] === null || typeof d[6] === 'boolean'))
        throw new TypeError('Invalid direct H3 transfer');
    const input = { from: encodePqH3AddressDigest(bytes$2(d[1], PQ_H3_ACCOUNT_DIGEST_BYTES, true)), recipient: encodePqH3AddressDigest(bytes$2(d[2], PQ_H3_ACCOUNT_DIGEST_BYTES, true)), amount: d[3], nonce: d[4], timestamp: d[5], priority: d[6] === null ? undefined : d[6], dependsOn: d[7].map(x => dependencyPrefix + bytesToHex(bytes$2(x, 64, true))) };
    check$1(same$2(encodeH3UnsignedTransfer(input), raw), 'Noncanonical H3 transfer');
    return input;
}
function verifyH3Transfer(genesis, encoded) {
    assertPinnedPqH3Genesis(genesis);
    const wire = bytes$2(encoded, MAX), d = decodeValue$1(wire, limits$2);
    if (!Array.isArray(d) || d.length !== 4 || d[0] !== 'h3-signed-transfer:v1')
        throw new TypeError('Invalid H3 signed transfer');
    const content = bytes$2(d[1], MAX), input = decodeH3UnsignedTransfer(content), key = pqH3BoundPublicKey(input.from, bytes$2(d[2], 2592, true)), sig = bytes$2(d[3], 4627, true);
    check$1(same$2(encodeValue$1(['h3-signed-transfer:v1', content, key, sig], limits$2), wire), 'Noncanonical H3 signed transfer');
    const preimage = createPqH3SignaturePreimage('transaction', genesis.chainId, content);
    check$1(ml_dsa87.verify(sig, preimage, key, { context: pqH3SignatureContext(genesis.chainId) }), 'Invalid H3 signature');
    const id = pqH3ContentId('transaction', wire, genesis.chainId);
    check$1(!input.dependsOn?.includes(id), 'Self-dependent H3 transaction');
    const result = Object.freeze({ chainId: genesis.chainId, id, from: input.from, recipient: input.recipient, to: genesis.addresses.nativeToken, method: 'transfer', amount: input.amount, nonce: input.nonce, timestamp: input.timestamp, priority: input.priority, dependsOn: Object.freeze([...(input.dependsOn ?? [])]), size: wire.length });
    verified.set(result, wire);
    return result;
}

/** Compact H3 fixed-roster proof boundary. This verifies canonical body,
 * ancestry and signatures; it does not authorize signing or execute state. */
const H3_MAX_BLOCK_BYTES = 16 * 1024, H3_MAX_CERTIFICATE_BYTES = 32 * 1024, H3_MAX_BLOCK_TRANSACTIONS = 8;
const SIG_BYTES = 4627, MAX_COORD = 0xffffffffffffffffn;
const same$1 = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const check = (x, msg) => { if (!x)
    throw new TypeError(msg); };
const coord = (x) => typeof x === 'bigint' && x >= 0n && x <= MAX_COORD;
const limits$1 = (maxBytes) => ({ maxBytes, maxDepth: 8, maxNodes: 96 });
function bytes$1(x, max, exact = false) { if (!(x instanceof Uint8Array) || !x.length || (exact ? x.length !== max : x.length > max))
    throw new TypeError('Invalid bounded H3 proof bytes'); return Uint8Array.from(x); }
function idBytes(id, kind) { return hexToBytes(assertPqH3Id(id, kind).slice((PQ_H3_ID_PREFIX + kind + ':').length)); }
function rawId(input, kind) { return PQ_H3_ID_PREFIX + kind + ':' + bytesToHex(bytes$1(input, 64, true)); }
function member(genesis, index) { if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= genesis.committee.length || Object.is(index, -0))
    throw new TypeError('Invalid H3 roster index'); return genesis.committee[index]; }
function slot(genesis, account) { const i = genesis.committee.indexOf(account); if (i < 0)
    throw new TypeError('H3 account not in pinned roster'); return i; }
function encodeH3UnsignedBlock(genesis, h) {
    assertPinnedPqH3Genesis(genesis);
    check(h && coord(h.index) && Number.isSafeInteger(h.timestamp) && h.timestamp >= 0 && !Object.is(h.timestamp, -0), 'Invalid H3 block header');
    check(Array.isArray(h.transactionIds) && h.transactionIds.length <= H3_MAX_BLOCK_TRANSACTIONS && new Set(h.transactionIds).size === h.transactionIds.length, 'Invalid H3 block transaction IDs');
    check((h.index === 0n) === (h.previousHash === '0x0'), 'Invalid H3 block parent position');
    return encodeValue$1(['h3-block:v1', h.index, h.previousHash === '0x0' ? null : idBytes(h.previousHash, 'block'), h.timestamp, slot(genesis, h.producer), h.transactionIds.map(id => idBytes(id, 'transaction'))], limits$1(H3_MAX_BLOCK_BYTES));
}
function decodeH3UnsignedBlock(genesis, input) {
    const raw = bytes$1(input, H3_MAX_BLOCK_BYTES), d = decodeValue$1(raw, limits$1(H3_MAX_BLOCK_BYTES));
    if (!Array.isArray(d) || d.length !== 6 || d[0] !== 'h3-block:v1' || !Array.isArray(d[5]))
        throw new TypeError('Invalid H3 block frame');
    const h = { index: d[1], previousHash: d[2] === null ? '0x0' : rawId(d[2], 'block'), timestamp: d[3], producer: member(genesis, d[4]), transactionIds: Object.freeze(d[5].map(x => rawId(x, 'transaction'))) };
    check(same$1(encodeH3UnsignedBlock(genesis, h), raw), 'Noncanonical H3 block');
    return Object.freeze(h);
}
function parseH3SignedBlock(genesis, input) {
    assertPinnedPqH3Genesis(genesis);
    const wire = bytes$1(input, H3_MAX_BLOCK_BYTES), d = decodeValue$1(wire, limits$1(H3_MAX_BLOCK_BYTES));
    if (!Array.isArray(d) || d.length !== 3 || d[0] !== 'h3-signed-block:v1')
        throw new TypeError('Invalid H3 signed block');
    const unsigned = bytes$1(d[1], H3_MAX_BLOCK_BYTES), sig = bytes$1(d[2], SIG_BYTES, true), h = decodeH3UnsignedBlock(genesis, unsigned);
    check(same$1(encodeValue$1(['h3-signed-block:v1', unsigned, sig], limits$1(H3_MAX_BLOCK_BYTES)), wire), 'Noncanonical H3 signed block');
    return { wire, unsigned, sig, h };
}
/** Canonical structure and derived ID only, NOT verified producer/body/ancestry,
 * not a local verification brand. A ledger must independently execute proof. */
function inspectH3Block(genesis, input) {
    const { wire, h } = parseH3SignedBlock(genesis, input);
    return Object.freeze({ ...h, id: pqH3ContentId('block', wire, genesis.chainId) });
}

class EasyWorker {
    #messageEvent = 'message';
    #errorEvent = 'error';
    #isBrowser = false;
    #isWorker = false;
    #messageHandler = null;
    #errorHandler = null;
    worker;
    get isWorker() {
        return this.#isWorker;
    }
    constructor(url, options) {
        return this.#init(url, options);
    }
    #init(url, options = {}) {
        if (url) {
            if (globalThis.Worker) {
                this.#isBrowser = true;
                this.worker = new Worker(url, { ...options });
            }
            else {
                return new Promise((resolve, reject) => {
                    Promise.resolve().then(function () { return _polyfillNode_child_process; }).then(({ fork }) => {
                        const child = fork(url, ['easy-worker-child'], options);
                        child.once('error', reject);
                        this.worker = child;
                        resolve(this);
                    }).catch(reject);
                });
            }
        }
        else {
            this.#isWorker = true;
            if (globalThis.process?.argv[2] === 'easy-worker-child') {
                this.worker = process;
            }
            else {
                this.#isBrowser = true;
                this.worker = globalThis;
            }
        }
        return this;
    }
    onmessage(fn) {
        if (this.#isBrowser) {
            this.worker.onmessage = ({ data }) => fn(data);
        }
        else {
            if (this.#messageHandler)
                this.worker.off(this.#messageEvent, this.#messageHandler);
            this.#messageHandler = fn;
            this.worker.on(this.#messageEvent, fn);
        }
    }
    postMessage(message) {
        if (this.#isBrowser)
            this.worker.postMessage(message);
        else
            this.worker.send(message);
    }
    terminate() {
        if (this.#isBrowser)
            this.worker.terminate();
        else
            this.worker.kill();
    }
    onerror(fn) {
        if (this.#isBrowser) {
            this.worker.onerror = fn;
        }
        else {
            if (this.#errorHandler)
                this.worker.off(this.#errorEvent, this.#errorHandler);
            this.#errorHandler = fn;
            this.worker.on(this.#errorEvent, fn);
        }
    }
    /**
     *
     * @param {*} data
     * @returns {Promise} resolves result onmessage & rejects on error
     */
    once(data) {
        return new Promise((resolve, reject) => {
            if (this.#isBrowser) {
                const handleMessage = ({ data: result }) => {
                    this.worker.onerror = null;
                    resolve(result);
                    this.terminate();
                };
                const handleError = (error) => {
                    this.worker.onmessage = null;
                    reject(error);
                    this.terminate();
                };
                this.worker.onmessage = handleMessage;
                this.worker.onerror = handleError;
            }
            else {
                const handleMessage = (result) => {
                    this.worker.off(this.#errorEvent, handleError);
                    resolve(result);
                    this.terminate();
                };
                const handleError = (error) => {
                    this.worker.off(this.#messageEvent, handleMessage);
                    reject(error);
                    this.terminate();
                };
                this.worker.once(this.#messageEvent, handleMessage);
                this.worker.once(this.#errorEvent, handleError);
            }
            this.postMessage(data);
        });
    }
}

/** @leofcoin/binary: dependency-free unsigned framing, with no global byte counters. */
const MAX_BIGINT = (1n << 256n) - 1n;
function size(value) {
    if (!Number.isSafeInteger(value) || value < 0)
        throw new RangeError('Expected an unsigned safe integer');
}
function bytes(value) {
    if (!(value instanceof Uint8Array))
        throw new TypeError('Expected Uint8Array');
}
function varUintLength(value) {
    size(value);
    let length = 1;
    while (value >= 128) {
        value = Math.floor(value / 128);
        length++;
    }
    return length;
}
function varBigIntLength(value) {
    if (typeof value !== 'bigint')
        throw new TypeError('Expected BigInt');
    if (value < 0n || value > MAX_BIGINT)
        throw new RangeError('Expected an unsigned 256-bit integer');
    let length = 1;
    // Count whole eight-byte varint groups before the short tail.
    while (value >= 0x100000000000000n) {
        value >>= 56n;
        length += 8;
    }
    while (value >= 128n) {
        value >>= 7n;
        length++;
    }
    return length;
}
/** Reads views of the original buffer. Failed operations leave the cursor unchanged. */
class BinaryReader {
    #buffer;
    #position = 0;
    constructor(buffer) {
        bytes(buffer);
        this.#buffer = buffer;
    }
    get position() {
        return this.#position;
    }
    get remaining() {
        return this.#buffer.length - this.#position;
    }
    readVarUint(canonical = true) {
        let result = 0;
        let multiplier = 1;
        for (let index = 0; index < 8; index++) {
            const cursor = this.#position + index;
            if (cursor >= this.#buffer.length)
                throw new RangeError('Truncated varint');
            const byte = this.#buffer[cursor];
            const payload = byte & 127;
            if (index === 7 && payload > Math.floor((Number.MAX_SAFE_INTEGER - result) / multiplier))
                throw new RangeError('Varint exceeds safe integer range');
            result += payload * multiplier;
            if (byte < 128) {
                if (canonical && index > 0 && payload === 0)
                    throw new RangeError('Non-canonical varint');
                this.#position = cursor + 1;
                return result;
            }
            multiplier *= 128;
        }
        throw new RangeError('Varint exceeds safe integer range');
    }
    readVarBigInt(canonical = true) {
        let result = 0n;
        for (let index = 0; index < 37; index++) {
            const cursor = this.#position + index;
            if (cursor >= this.#buffer.length)
                throw new RangeError('Truncated varint');
            const byte = this.#buffer[cursor];
            result |= BigInt(byte & 127) << BigInt(index * 7);
            if (result > MAX_BIGINT)
                throw new RangeError('Varint exceeds 256 bits');
            if (byte < 128) {
                if (canonical && index > 0 && byte === 0)
                    throw new RangeError('Non-canonical varint');
                this.#position = cursor + 1;
                return result;
            }
        }
        throw new RangeError('Varint exceeds 256 bits');
    }
    readBytes(length) {
        size(length);
        if (length > this.remaining)
            throw new RangeError('Truncated binary field');
        const start = this.#position;
        this.#position += length;
        return this.#buffer.subarray(start, this.#position);
    }
    readFrame(canonical = true) {
        const start = this.#position;
        try {
            return this.readBytes(this.readVarUint(canonical));
        }
        catch (error) {
            this.#position = start;
            throw error;
        }
    }
}

const MAGIC$1 = new Uint8Array([0x4c, 0x46, 0x43, 1]);
const utf8 = new TextEncoder();
const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const defaults = { maxBytes: 16 * 1024 * 1024, maxDepth: 64, maxNodes: 200000 };
const BIGINT_LIMB = 1n << 49n;
const BIGINT_MASK = BIGINT_LIMB - 1n;
const limitsFor = (options) => {
    const limits = { ...defaults, ...options };
    for (const value of Object.values(limits))
        if (!Number.isSafeInteger(value) || value < 1)
            throw new RangeError('Invalid binary limits');
    return limits;
};
/** Canonical UTF-8 length without allocating a temporary encoded string. */
function stringLength(value, maximum) {
    if (value.length > maximum)
        throw new RangeError('Invalid binary string');
    let length = value.length;
    for (let index = 0; index < value.length; index++) {
        const code = value.charCodeAt(index);
        if (code < 0x80)
            continue;
        if (code < 0x800) {
            length++;
            continue;
        }
        if (code >= 0xd800 && code <= 0xdbff) {
            const low = value.charCodeAt(++index);
            if (!(low >= 0xdc00 && low <= 0xdfff))
                throw new RangeError('Invalid binary string');
            length += 2;
        }
        else {
            if (code >= 0xdc00 && code <= 0xdfff)
                throw new RangeError('Invalid binary string');
            length += 2;
        }
    }
    return length;
}
/** Versioned canonical typed values. Validation/planning allocates no byte buffers. */
function encodeValue(value, options = {}) {
    return encodeValueWithPrefix(value, EMPTY, options);
}
const EMPTY = new Uint8Array();
/** Prepend an existing framing/codec header in the same allocation.
 * maxBytes bounds the typed value (including MAGIC), as with encodeValue.
 * The caller-owned prefix is separate framing and is copied, never retained.
 */
function encodeValueWithPrefix(value, prefix, options = {}) {
    if (!(prefix instanceof Uint8Array))
        throw new TypeError('Expected Uint8Array prefix');
    const limits = limitsFor(options);
    // Flat plan retains validated data-property values; writing never reads user properties again.
    // Internal tag 11 is an untagged map key and is never emitted on the wire.
    const plan = [];
    const ancestors = new Set();
    let size = MAGIC$1.length;
    let nodes = 0;
    const reserve = (length) => {
        size += length;
        if (size > limits.maxBytes)
            throw new RangeError('Binary value exceeds byte limit');
    };
    const string = (value, tag) => {
        const length = stringLength(value, limits.maxBytes);
        reserve((tag === 7 ? 1 : 0) + varUintLength(length) + length);
        plan.push(tag, value, length);
    };
    const visit = (value, depth) => {
        if (++nodes > limits.maxNodes || depth > limits.maxDepth)
            throw new RangeError('Binary value exceeds complexity limit');
        if (value === undefined || value === null || typeof value === 'boolean') {
            reserve(1);
            plan.push(value === undefined ? 0 : value === null ? 1 : value === false ? 2 : 3);
            return;
        }
        if (typeof value === 'number') {
            if (!Number.isFinite(value))
                throw new TypeError('Binary numbers must be finite');
            reserve(9);
            plan.push(4, value);
            return;
        }
        if (typeof value === 'bigint') {
            const magnitude = value < 0n ? -value : value;
            reserve(1 + varBigIntLength(magnitude));
            plan.push(value < 0n ? 6 : 5, magnitude);
            return;
        }
        if (typeof value === 'string')
            return string(value, 7);
        if (value instanceof Uint8Array) {
            reserve(1 + varUintLength(value.length) + value.length);
            plan.push(8, value, value.length);
            return;
        }
        if (typeof value !== 'object')
            throw new TypeError('Unsupported binary value');
        if (ancestors.has(value))
            throw new TypeError('Cyclic binary value');
        ancestors.add(value);
        try {
            if (Array.isArray(value)) {
                if (value.length > limits.maxNodes - nodes)
                    throw new RangeError('Binary array exceeds node limit');
                if (Object.keys(value).length !== value.length || Object.getOwnPropertySymbols(value).length)
                    throw new TypeError('Binary arrays cannot have extra properties or holes');
                reserve(1 + varUintLength(value.length));
                plan.push(9, value.length);
                for (let index = 0; index < value.length; index++) {
                    const entry = Object.getOwnPropertyDescriptor(value, String(index));
                    if (!entry || !('value' in entry))
                        throw new TypeError('Sparse arrays and accessors are not binary values');
                    visit(entry.value, depth + 1);
                }
            }
            else {
                const prototype = Object.getPrototypeOf(value);
                if (prototype !== Object.prototype && prototype !== null)
                    throw new TypeError('Binary maps must be plain objects');
                const keys = Object.keys(value).sort();
                if (Object.getOwnPropertySymbols(value).length)
                    throw new TypeError('Symbol keys are not binary values');
                if (keys.length > limits.maxNodes - nodes)
                    throw new RangeError('Binary map exceeds node limit');
                reserve(1 + varUintLength(keys.length));
                plan.push(10, keys.length);
                for (const key of keys) {
                    const entry = Object.getOwnPropertyDescriptor(value, key);
                    if (!('value' in entry))
                        throw new TypeError('Accessors are not binary values');
                    string(key, 11);
                    visit(entry.value, depth + 1);
                }
            }
        }
        finally {
            ancestors.delete(value);
        }
    };
    visit(value, 0);
    const capacity = prefix.length + size;
    if (!Number.isSafeInteger(capacity))
        throw new RangeError('Binary output is too large');
    const output = new Uint8Array(capacity);
    output.set(prefix);
    output.set(MAGIC$1, prefix.length);
    let position = prefix.length + MAGIC$1.length;
    let view;
    const uint = (value) => {
        while (value >= 128) {
            output[position++] = value % 128 | 128;
            value = Math.floor(value / 128);
        }
        output[position++] = value;
    };
    for (let cursor = 0; cursor < plan.length;) {
        const tag = plan[cursor++];
        if (tag !== 11)
            output[position++] = tag;
        if (tag < 4)
            continue;
        if (tag === 4) {
            view ??= new DataView(output.buffer);
            view.setFloat64(position, plan[cursor++], false);
            position += 8;
        }
        else if (tag === 5 || tag === 6) {
            let value = plan[cursor++];
            // Seven varint bytes fit exactly in a safe-integer Number (49 bits).
            // Extract one BigInt limb rather than shifting/masking BigInt for every byte.
            while (value >= BIGINT_LIMB) {
                let limb = Number(value & BIGINT_MASK);
                for (let index = 0; index < 7; index++) {
                    output[position++] = limb % 128 | 128;
                    limb = Math.floor(limb / 128);
                }
                value >>= 49n;
            }
            uint(Number(value));
        }
        else if (tag === 7 || tag === 11) {
            const value = plan[cursor++];
            const length = plan[cursor++];
            uint(length);
            if (length === value.length) {
                for (let index = 0; index < length; index++)
                    output[position++] = value.charCodeAt(index);
            }
            else {
                const result = utf8.encodeInto(value, output.subarray(position, position + length));
                if (result.read !== value.length || result.written !== length)
                    throw new Error('UTF-8 planning mismatch');
                position += length;
            }
        }
        else if (tag === 8) {
            const value = plan[cursor++];
            const length = plan[cursor++];
            if (value.length !== length)
                throw new RangeError('Byte input changed while encoding');
            uint(length);
            output.set(value, position);
            position += length;
        }
        else {
            uint(plan[cursor++]);
        }
    }
    if (position !== capacity)
        throw new Error('Binary planning mismatch');
    return output;
}
/** Strict decoder: byte input, version, canonical ordering, bounds and complete consumption. */
function decodeValue(input, options = {}) {
    const limits = limitsFor(options);
    if (!(input instanceof Uint8Array))
        throw new TypeError('Wire payload must be Uint8Array');
    if (input.length > limits.maxBytes)
        throw new RangeError('Binary value exceeds byte limit');
    const reader = new BinaryReader(input);
    if (reader.readBytes(MAGIC$1.length).some((byte, index) => byte !== MAGIC$1[index]))
        throw new TypeError('Unsupported binary wire version');
    let nodes = 0;
    const string = () => text.decode(reader.readFrame());
    const read = (depth) => {
        if (++nodes > limits.maxNodes || depth > limits.maxDepth)
            throw new RangeError('Binary value exceeds complexity limit');
        const tag = reader.readBytes(1)[0];
        if (tag === 0)
            return undefined;
        if (tag === 1)
            return null;
        if (tag === 2)
            return false;
        if (tag === 3)
            return true;
        if (tag === 4) {
            const bytes = reader.readBytes(8);
            const value = new DataView(bytes.buffer, bytes.byteOffset, 8).getFloat64(0, false);
            if (!Number.isFinite(value))
                throw new TypeError('Binary numbers must be finite');
            return value;
        }
        if (tag === 5 || tag === 6) {
            const value = reader.readVarBigInt();
            if (tag === 6 && value === 0n)
                throw new TypeError('Non-canonical negative zero');
            return tag === 6 ? -value : value;
        }
        if (tag === 7)
            return string();
        if (tag === 8)
            return new Uint8Array(reader.readFrame());
        if (tag === 9 || tag === 10) {
            const count = reader.readVarUint();
            if (count > limits.maxNodes - nodes || count > reader.remaining)
                throw new RangeError('Invalid binary collection size');
            if (tag === 9)
                return Array.from({ length: count }, () => read(depth + 1));
            const result = {};
            let previous;
            for (let index = 0; index < count; index++) {
                const key = string();
                if (previous !== undefined && key <= previous)
                    throw new TypeError('Non-canonical binary map keys');
                previous = key;
                Object.defineProperty(result, key, { value: read(depth + 1), enumerable: true, writable: true, configurable: true });
            }
            return result;
        }
        throw new TypeError('Unknown binary value tag');
    };
    const value = read(0);
    if (reader.remaining)
        throw new TypeError('Trailing binary data');
    return value;
}
/** Domain separation prevents RPC bytes from being accepted as worker/chat/peer messages. */
const encodeWire = (channel, value, limits) => encodeValue([channel, value], limits);
function decodeWire(channel, bytes, limits) {
    const envelope = decodeValue(bytes, limits);
    if (!Array.isArray(envelope) || envelope.length !== 2 || envelope[0] !== channel)
        throw new TypeError('Wrong binary message channel');
    return envelope[1];
}

/** Decoded objects stay inside a process. Every actual IPC payload is canonical bytes. */
class BinaryWorker {
    #transport;
    #errorHandler;
    constructor(url, options = {}) {
        const transport = new EasyWorker(url, { ...options, serialization: 'advanced' });
        // EasyWorker's parent constructor is asynchronous, the child constructor is not.
        if (transport && typeof transport.then === 'function')
            return transport.then(value => { this.#transport = value; this.worker = value.worker; return this; });
        this.#transport = transport;
        this.worker = transport.worker;
    }
    postMessage(value) { this.#transport.postMessage(encodeWire('worker', value)); }
    onmessage(handler) {
        this.#transport.onmessage(bytes => {
            let value;
            try {
                value = decodeWire('worker', bytes);
            }
            catch (error) {
                if (this.#errorHandler)
                    this.#errorHandler(error);
                else
                    throw error;
                return;
            }
            handler(value);
        });
    }
    onerror(handler) { this.#errorHandler = handler; this.#transport.onerror(handler); }
    terminate() { return this.#transport.terminate(); }
    async once(value) {
        let timer;
        try {
            return await new Promise((resolve, reject) => {
                timer = setTimeout(() => reject(new Error('Binary worker request timed out')), 10000);
                this.onerror(reject);
                this.onmessage(resolve);
                this.postMessage(value);
            });
        }
        finally {
            clearTimeout(timer);
            this.terminate();
        }
    }
}

/** Browser/native independently executing H3 replica. Never trusts a peer's
 * claimed height or state. The actual isolated SES H3 Machine worker verifies
 * every exact body, transfer, ancestry and quorum certificate. */
const H3_PEER_RECORD_MAX=256*1024,H3_PEER_MAX_BLOCKS=1024;
const MAX_BYTES=64*1024*1024, limits={maxBytes:H3_PEER_RECORD_MAX,maxDepth:8,maxNodes:64};
const same=(a,b)=>a.length===b.length&&a.every((v,i)=>v===b[i]);
const bounded=(x,max)=>{if(!(x instanceof Uint8Array)||!x.length||x.length>max)throw Error('Invalid bounded H3 record field');return Uint8Array.from(x)};
function parseH3PeerRecord(genesis,raw){
 const bytes=bounded(raw,H3_PEER_RECORD_MAX),d=decodeValue$1(bytes,limits);
 const chain=hexToBytes(assertPqH3Id(genesis.chainId,'chain').slice(-128));
 if(!Array.isArray(d)||d.length!==6||d[0]!=='h3-ledger-block:v1'||!(d[1] instanceof Uint8Array)||!same(d[1],chain)||typeof d[3]!=='bigint'||d[3]<0n||d[3]>0xffffffffffffffffn||!Array.isArray(d[5])||d[5].length>H3_MAX_BLOCK_TRANSACTIONS||!same(encodeValue$1(d,limits),bytes))throw Error('Invalid canonical H3 record scope')
 const input={block:bounded(d[2],H3_MAX_BLOCK_BYTES),round:d[3],certificate:bounded(d[4],H3_MAX_CERTIFICATE_BYTES),transactions:d[5].map(x=>bounded(x,PQ_H3_MAX_TRANSACTION_BYTES))};
 const h=inspectH3Block(genesis,input.block);
 if(h.index<0n||h.index>=BigInt(H3_PEER_MAX_BLOCKS))throw Error('H3 record height out of range')
 return {bytes,input,index:h.index,id:h.id,previousHash:h.previousHash}
}
class DedicatedWorker {
 #worker;#pending;#sequence=0;#closed=false
 constructor(worker){
  this.#worker=worker;
  const fail=reason=>this.close(reason instanceof Error?reason:new Error('H3 verification worker failed'));
  worker.onerror(fail);
  worker.worker?.on?.('exit',()=>fail(Error('H3 verification worker exited')));
  worker.onmessage(message=>{
   if(message?.type==='debug'||message?.type==='contractError')return
   if(!this.#pending||message?.id!==this.#pending.id||message?.type==='ask')return fail(Error('Unexpected H3 verification worker response'))
   const p=this.#pending;this.#pending=undefined;clearTimeout(p.timer);
   if(message.type==='response')p.resolve(message.value);
   else {p.reject(Error('H3 worker rejected record'));this.close(Error('H3 worker rejected record'));}
  });
 }
 static async start(url){
  if(typeof url!=='string'&&!(url instanceof URL))throw Error('Explicit isolated Machine worker URL required')
  return new DedicatedWorker(await new BinaryWorker(String(url),{type:'module'}))
 }
 request(type,input){
  if(this.#closed||this.#pending||!['initH3','applyH3','snapshotH3'].includes(type))return Promise.reject(Error('H3 worker unavailable or busy'))
  return new Promise((resolve,reject)=>{
   const id=String(++this.#sequence),timer=setTimeout(()=>this.close(Error('H3 verification timeout')),30000);
   this.#pending={id,timer,resolve,reject};
   try{this.#worker.postMessage({id,type,input});}catch(e){this.close(e);}
  })
 }
 close(reason=Error('H3 worker closed')){
  if(this.#closed)return
  this.#closed=true;
  if(this.#pending){const p=this.#pending;this.#pending=undefined;clearTimeout(p.timer);p.reject(reason);}
  try{this.#worker.terminate();}catch{}
 }
}
class H3PeerReplica {
 #genesis;#worker;#records=[];#committed=new Set();#nonces=new Map();#bytes=0;#tip=null;#closed=false;#busy=false
 constructor(token){if(token!==INTERNAL$1)throw Error('Create replica through the dedicated initializer')}
 static async open({genesisBytes,expectedChainId,workerURL}){
  return H3PeerReplica.#open({genesisBytes,expectedChainId,workerURL})
 }
 static async #open({genesisBytes,expectedChainId,workerURL}){
  const replica=new H3PeerReplica(INTERNAL$1);
  replica.#genesis=validatePqH3Genesis(bounded(genesisBytes,4*1024*1024),expectedChainId);
  replica.#worker=await DedicatedWorker.start(workerURL);
  try{if(await replica.#worker.request('initH3',{genesis:Uint8Array.from(genesisBytes),expectedChainId})!==true)throw Error('H3 worker init rejected');return replica}
  catch(e){replica.close();throw e}
 }
 get chainId(){return this.#genesis.chainId}
 get tip(){return this.#tip?Object.freeze({...this.#tip}):null}
 get count(){return this.#records.length}
 hasCommitted(id){return this.#committed.has(id)}
 nonce(account){return this.#nonces.get(account)??0}
 record(index){if(!Number.isSafeInteger(index)||index<0||index>=this.#records.length)return undefined;return this.#records[index].slice()}
 async append(raw){
  if(this.#closed||this.#busy)throw Error('Replica closed or busy')
  const parsed=parseH3PeerRecord(this.#genesis,raw);
  if(parsed.index!==BigInt(this.#records.length)||(this.#tip?parsed.previousHash!==this.#tip.id:parsed.previousHash!=='0x0')||this.#bytes+parsed.bytes.length>MAX_BYTES)throw Error('H3 replica ancestry or capacity mismatch')
  const transfers=parsed.input.transactions.map(raw=>verifyH3Transfer(this.#genesis,raw));
  this.#busy=true;
  try{
   const result=await this.#worker.request('applyH3',parsed.input);
   if(this.#closed||result?.index!==parsed.index||result?.id!==parsed.id||result?.transactions!==parsed.input.transactions.length)throw Error('Invalid independent worker acknowledgement')
   this.#records.push(parsed.bytes);for(const tx of transfers){this.#committed.add(tx.id);this.#nonces.set(tx.from,tx.nonce);}this.#bytes+=parsed.bytes.length;this.#tip={index:parsed.index,id:parsed.id};return this.tip
  }catch(e){this.close();throw e}finally{this.#busy=false;}
 }
 async snapshot(){if(this.#closed||this.#busy)throw Error('Replica closed or busy');const result=await this.#worker.request('snapshotH3');if(result?.chainId!==this.#genesis.chainId||result?.tip!==(this.#tip?.id??'0x0')){this.close();throw Error('Unexpected H3 snapshot')}return result}
 async balance(address){assertPqH3Address(address);const s=await this.snapshot(),balances=s.snapshot?.states?.[this.#genesis.addresses.nativeToken]?.balances;if(!balances||typeof balances!=='object')throw Error('Missing independently replayed balance state');const balance=Object.hasOwn(balances,address)?balances[address]:0n;if(typeof balance!=='bigint'||balance<0n)throw Error('Invalid independently replayed balance');return balance}
 close(){this.#closed=true;this.#worker?.close();}
}
const INTERNAL$1=Symbol('private H3 replica');

/** H3 peer application protocol over Swarm's authenticated session gate.
 * No arbitrary HTTP/RPC, no wallet keys or validator authority. Star only
 * discovers/relays encrypted records. Each participant independently executes
 * the complete certified prefix. */
const MAGIC=Uint8Array.of(72,51,80,49); // H3P1
const MAX_TX=16384;
const H3_NETWORK='e0e759e2-3f0b-4d6b-9bb6-b547f655545b:research-pqh3-peer';
const H3_VERSION='h3-peer-v1';
const SCOPE='ML-KEM-1024/ML-DSA-87/HKDF-SHA512/AES-256-GCM/v1';
const concat=(...a)=>{const b=new Uint8Array(a.reduce((n,x)=>n+x.length,0));let i=0;for(const x of a){b.set(x,i);i+=x.length;}return b};
const frame=(kind,body=new Uint8Array())=>concat(MAGIC,Uint8Array.of(kind),body);
const parse=(raw,max)=>{if(!(raw instanceof Uint8Array)||raw.length<5||raw.length>max+5||!MAGIC.every((v,i)=>v===raw[i]))throw Error('Invalid H3 peer frame');return {kind:raw[4],body:raw.slice(5)}};
const pair=n=>Uint8Array.of(n>>8,n&255);
const count=b=>{if(b.length!==2)throw Error('Invalid H3 peer height');const n=b[0]*256+b[1];if(n>H3_PEER_MAX_BLOCKS)throw Error('H3 peer height out of bounds');return n};
const validId=x=>typeof x==='string'&&/^pq-peer1:[0-9a-f]{128}$/.test(x);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
class H3PeerLink {
 #client;#identity;#bus;#listen;#replica;#genesis;#accept;#pending=new Map();#nonces=new Set();#rates=new Map();#busy=false;#closed=false
 constructor(token,{Client,createIdentity,createProvider,replica,genesisBytes,expectedChainId,stars,allowLoopback,acceptTransfers}){
  if(token!==INTERNAL||!replica||replica.chainId!==expectedChainId)throw Error('Verified dedicated H3 replica required')
  this.#genesis=validatePqH3Genesis(genesisBytes,expectedChainId);
  if(!Array.isArray(stars)||!stars.length||stars.length>3||stars.some(s=>{try{const u=new URL(s);return (u.protocol!=='wss:'&&!(allowLoopback===true&&u.protocol==='ws:'&&['127.0.0.1','localhost'].includes(u.hostname)))||u.username||u.password||u.hash}catch{return true}}))throw Error('Explicit WSS stars required (loopback fixture only exception)')
  this.#replica=replica;this.#identity=createIdentity();
  const provider=createProvider({identity:this.#identity,allowExperimental:true});
  if(provider.suite!==SCOPE||!validId(provider.peerId)||Client.securityProtocolVersion!==1){this.#identity.destroy();throw Error('Required experimental SPQ boundary unavailable')}
  this.#client=new Client({peerId:provider.peerId,network:H3_NETWORK,protocolVersion:H3_VERSION,chainId:expectedChainId,stars:[...stars],security:Object.freeze({mode:'required-pq',provider:Object.freeze(provider)}),transport:allowLoopback===true?{kinds:['webtransport'],fallback:{enabled:true,order:['circuit'],connectTimeoutMs:500}}:{kinds:['webrtc','webtransport'],fallback:{enabled:true,order:['webrtc','webtransport','circuit'],connectTimeoutMs:1200}},retry:{retries:1,minTimeout:1000,maxTimeout:1000}});
  this.#bus=globalThis.pubsub;this.#accept=acceptTransfers===true;
  this.#listen=msg=>{void this.#receive(msg).catch(()=>{});};
  this.#bus.subscribe('peer:data',this.#listen);
 }
 static async open(options){const p=new H3PeerLink(INTERNAL,options);try{await p.#client.ready;return p}catch(e){await p.close();throw e}}
 get peerId(){return this.#client.peerId}
 get peers(){return Object.keys(this.#client.connections).filter(validId)}
 get scope(){return Object.freeze({network:H3_NETWORK,protocolVersion:H3_VERSION,chainId:this.#genesis.chainId})}
 get queuedTransfers(){return [...this.#pending.values()].map(({tx})=>Object.freeze({id:tx.id,from:tx.from,nonce:tx.nonce}))}
 takeTransfer(id){const item=this.#pending.get(id);if(!item)return undefined;this.#pending.delete(id);this.#nonces.delete(item.key);return item.bytes.slice()}
 async #receive({from,peer,id,data}){
  if(this.#closed||!validId(from)||typeof id!=='string'||id.length>128||this.#client.getPeer(from)!==peer)return
  const now=performance.now();for(const [key,value] of this.#rates)if(now-value.at>60000)this.#rates.delete(key);
  const previous=this.#rates.get(from);
  // Bounded per-peer and global tracking; unsolicited traffic cannot grow state.
  if(!previous||now-previous.at>=1000){if(!previous&&this.#rates.size>=128)return;this.#rates.set(from,{at:now,n:0});}
  else if(previous.n>=8)return
  this.#rates.get(from).n++;
  let r;
  try{
   const p=parse(data,MAX_TX);
   if(p.kind===1&&p.body.length===0)r=frame(0x81,pair(this.#replica.count));
   else if(p.kind===2&&p.body.length===2){
    const index=count(p.body),bytes=this.#replica.record(index);
    r=bytes?frame(0x82,bytes):frame(0xff,Uint8Array.of(1));
   }else if(p.kind===3&&this.#accept){
    const tx=verifyH3Transfer(this.#genesis,p.body),key=tx.from+':'+tx.nonce;
    if(this.#pending.has(tx.id))r=frame(0x83,Uint8Array.of(2));
    else if(this.#replica.hasCommitted(tx.id)||tx.nonce<=this.#replica.nonce(tx.from)||this.#pending.size>=32||this.#nonces.has(key))r=frame(0xff,Uint8Array.of(2));
    else {this.#pending.set(tx.id,{tx,key,bytes:p.body});this.#nonces.add(key);r=frame(0x83,Uint8Array.of(1));}
   }else r=frame(0xff,Uint8Array.of(3));
  }catch{r=frame(0xff,Uint8Array.of(3));}
  if(!this.#closed&&this.#client.getPeer(from)===peer)await peer.send(r,id);
 }
 async #request(peerId,request,max,kind){
  if(this.#closed||!validId(peerId))throw Error('H3 link unavailable')
  const peer=this.#client.getPeer(peerId);if(!peer?.connected)throw Error('Authenticated H3 peer unavailable')
  const response=parse(await peer.request(request),max);
  if(this.#client.getPeer(peerId)!==peer||response.kind!==kind)throw Error('H3 peer rejected or returned incompatible response')
  return response.body
 }
 async syncFrom(peerId){
  if(this.#busy)throw Error('H3 sync already active')
  this.#busy=true;
  try{
   const total=count(await this.#request(peerId,frame(1),2,0x81));
   if(total<this.#replica.count)throw Error('Peer advertises shorter prefix')
   while(this.#replica.count<total){
    const index=this.#replica.count,raw=await this.#request(peerId,frame(2,pair(index)),H3_PEER_RECORD_MAX,0x82);
    await this.#replica.append(raw);
    // Keep requests within the recipient's bounded dispatch budget.
    if(this.#replica.count<total)await sleep(150);
   }
   return this.#replica.tip
  }finally{this.#busy=false;}
 }
 async submitTo(peerId,raw){
  if(!(raw instanceof Uint8Array)||raw.length>MAX_TX)throw Error('Invalid bounded H3 transfer')
  const tx=verifyH3Transfer(this.#genesis,Uint8Array.from(raw)),response=await this.#request(peerId,frame(3,raw),1,0x83);
  if(![1,2].includes(response[0])||response.length!==1)throw Error('Unexpected peer admission receipt')
  return {id:tx.id,queued:true,finalized:false,durable:false}
 }
 async close(){if(this.#closed)return;this.#closed=true;this.#bus?.unsubscribe('peer:data',this.#listen);this.#pending.clear();this.#nonces.clear();this.#rates.clear();this.#identity.destroy();await this.#client.close();}
}
const INTERNAL=Symbol('explicit H3 peer link');
/** Local composition boundary. Browser and native entry points import the exact
 * Swarm build rather than bundling one another or a legacy wallet. */
async function openH3PeerLinkWith(options,Client,createIdentity,createProvider){
 return H3PeerLink.open({...options,Client,createIdentity,createProvider})
}

const openH3PeerLink=options=>openH3PeerLinkWith(options,Client,createPqSessionIdentity,createPqSessionProvider);

const publicChainId="lfc-pq-research-h3:chain:d43711a450833ec6b098a08417fac7fdd4ac99f4405cf856ba467847b353130893ae43ab7b8100c8635568fca86d0fde4b610ba3aa4e06652bc7e65d382665f7";
const publicGenesisBase64="TEZDAQoHCWFkZHJlc3NlcwoFD2NvbnRyYWN0RmFjdG9yeQecAWxmYy1wcS1yZXNlYXJjaC1oMzpjb250cmFjdDowOTYzNzVlZTk4YjE0OTUyOThkYjY2ZDU3NzQ5ZDA1OTY2NDQ3YmNmMTdiMzQ4ZjgzODcxZTQzZjFiMzkyNmE4YzlmYWJiYWZiMjgzYjllZTU5ZWFiNmJjYmExZjM4Y2Y4ZTAxZWQ5MWE2MjgyNzQwYzQ4NjQ1ZTljMDBjN2RiYgpkZXhGYWN0b3J5B5wBbGZjLXBxLXJlc2VhcmNoLWgzOmNvbnRyYWN0Ojk0MzMwODQzY2ExMzAxODY0ZDM0NjUxYzU4ZWJkMmIzODkyNzNmZWZmODUxMzQ1ZjkxODA3ZTY3MmM4YTA0OGI0ZjBiNjA2MzMyZTI4MzJiYTIxYzViMTk3NWI5YTM2YTQyNDA2NDRmZDYwNDRlYjU0ZTZlOGExZTA3ZDEyYmRmC25hbWVTZXJ2aWNlB5wBbGZjLXBxLXJlc2VhcmNoLWgzOmNvbnRyYWN0OmRiMjMxNzg0MzIyMjg1OGE4ZTdkNTA3YWY1YzM0NDczNzY0NDkxOWFlOGMzNGJmMjc1YmM5Y2FhYjlmMjVkMWE1MTYxZGY5OWZjNGY4MmVmOWQ3NTFhZmQ1YTEyYmRjOWU5NTA3MTAzODdkMGE3NDdhNTUyZjQxYTNhNzVjNzE3C25hdGl2ZVRva2VuB5wBbGZjLXBxLXJlc2VhcmNoLWgzOmNvbnRyYWN0OmU5NDY4MWJhMjZhOTUzZTdkNmJkMWFhODcyNmY3NDcxNTRmMzBiMTY5MmQzYjVlZTA5NzQ1Nzg2NWYwMTRhNGMxNzcwNjZmM2RhZDRlMzEyY2RlZTU3MjEzNTFkYmNhN2IxYzU3M2I1OGNlZTYzNDFlNmNmNDc0YzE2ZTY0YTkyCnZhbGlkYXRvcnMHnAFsZmMtcHEtcmVzZWFyY2gtaDM6Y29udHJhY3Q6NjkxNDQwNGI5M2JlNWZiMWNlNGViMzc1ZTIwNzJhMGJlNGE3NTAwNWZjYmNjMjIwNzQ2OWI1MGJkMDg3NGYwZmFjNzRmNjI4YTU1Njc3YzEzNTE1MWY4YThlY2JmYzg5MDgxZGNiZjE4NzJkMjJkYjViZTdlZjQ3MmRkMDU0ODEJYnl0ZWNvZGVzCgUPY29udHJhY3RGYWN0b3J5COg17caNA0xGQwEJAwdLbGZjM3JOUHpQN1VFRktaSjZETmNpRGh1cWFkVTZBb2V1c3ZxeEprYzdXbzJyWFdtMU4ycFFSQ0FGSHl6OVB2Y3ppeXJRZlVOemdpCNUzY2xhc3MgTWV0YXsjY3JlYXRvcjsjY3JlYXRlZEF0O2NvbnN0cnVjdG9yKHN0YXRlKXtzdGF0ZT8odGhpcy4jY3JlYXRvcj1zdGF0ZS5jcmVhdG9yLHRoaXMuI2NyZWF0ZWRBdD1zdGF0ZS5jcmVhdGVkQXQpOih0aGlzLiNjcmVhdG9yPW1zZy5zZW5kZXIsdGhpcy4jY3JlYXRlZEF0PUJpZ0ludChEYXRlLm5vdygpKSl9Z2V0IHN0YXRlKCl7cmV0dXJue2NyZWF0b3I6dGhpcy4jY3JlYXRvcixjcmVhdGVkQXQ6dGhpcy4jY3JlYXRlZEF0fX1nZXQgY3JlYXRvcigpe3JldHVybiB0aGlzLiNjcmVhdG9yfWdldCBjcmVhdGVkQXQoKXtyZXR1cm4gdGhpcy4jY3JlYXRlZEF0fX1jbGFzcyBQdWJsaWNWb3RpbmcgZXh0ZW5kcyBNZXRheyN2b3Rlczsjdm90aW5nRGlzYWJsZWQ7I3ZvdGluZ0R1cmF0aW9uPTE3MjhlNTsjdm90ZU5vbmNlO2NvbnN0cnVjdG9yKHN0YXRlKXtzdXBlcihzdGF0ZSksc3RhdGU/KHRoaXMuI3ZvdGVzPXN0YXRlLnZvdGVzLHRoaXMuI3ZvdGluZ0Rpc2FibGVkPXN0YXRlLnZvdGluZ0Rpc2FibGVkLHRoaXMuI3ZvdGluZ0R1cmF0aW9uPXN0YXRlLnZvdGluZ0R1cmF0aW9uPz90aGlzLiN2b3RpbmdEdXJhdGlvbix0aGlzLiN2b3RlTm9uY2U9QmlnSW50KHN0YXRlLnZvdGVOb25jZT8/T2JqZWN0LmtleXMoc3RhdGUudm90ZXM/P3t9KS5sZW5ndGgpKToodGhpcy4jdm90ZXM9e30sdGhpcy4jdm90aW5nRGlzYWJsZWQ9ITEsdGhpcy4jdm90ZU5vbmNlPTBuKX1nZXQgdm90ZXMoKXtyZXR1cm57Li4udGhpcy4jdm90ZXN9fWdldCB2b3RpbmdEdXJhdGlvbigpe3JldHVybiB0aGlzLiN2b3RpbmdEdXJhdGlvbn1nZXQgdm90aW5nRGlzYWJsZWQoKXtyZXR1cm4gdGhpcy4jdm90aW5nRGlzYWJsZWR9Z2V0IHN0YXRlKCl7cmV0dXJuey4uLnN1cGVyLnN0YXRlLHZvdGVzOnRoaXMuI3ZvdGVzLHZvdGluZ0Rpc2FibGVkOnRoaXMuI3ZvdGluZ0Rpc2FibGVkLHZvdGluZ0R1cmF0aW9uOnRoaXMuI3ZvdGluZ0R1cmF0aW9uLHZvdGVOb25jZTp0aGlzLiN2b3RlTm9uY2V9fWdldCBpblByb2dyZXNzKCl7cmV0dXJuIE9iamVjdC5lbnRyaWVzKHRoaXMuI3ZvdGVzKS5maWx0ZXIoKFtpZCx2b3RlXSk9PiF2b3RlLmZpbmlzaGVkKS5tYXAoKFtpZCx2b3RlXSk9Pih7Li4udm90ZSxpZDppZH0pKX1jcmVhdGVWb3RlKHRpdGxlLGRlc2NyaXB0aW9uLGVuZFRpbWUsbWV0aG9kLGFyZ3M9W10pe2lmKCF0aGlzLiNjYW5Wb3RlKCkpdGhyb3cgbmV3IEVycm9yKCJOb3QgYWxsb3dlZCB0byBjcmVhdGUgYSB2b3RlIik7Y29uc3QgaWQ9KCsrdGhpcy4jdm90ZU5vbmNlKS50b1N0cmluZygpO3RoaXMuI3ZvdGVzW2lkXT17dGl0bGU6dGl0bGUsZGVzY3JpcHRpb246ZGVzY3JpcHRpb24sbWV0aG9kOm1ldGhvZCxlbmRUaW1lOmVuZFRpbWUsYXJnczphcmdzfX0jY2FuVm90ZSgpe3JldHVybiB0aGlzLl9jYW5Wb3RlPy4oKX0jYmVmb3JlVm90ZSgpe3JldHVybiB0aGlzLl9iZWZvcmVWb3RlPy4oKX0jZW5kVm90aW5nKHZvdGVJZCl7bGV0IGFncmVlPU9iamVjdC52YWx1ZXModGhpcy4jdm90ZXNbdm90ZUlkXS5yZXN1bHRzKS5maWx0ZXIocmVzdWx0PT4xPT09cmVzdWx0KSxkaXNhZ3JlZT1PYmplY3QudmFsdWVzKHRoaXMuI3ZvdGVzW3ZvdGVJZF0ucmVzdWx0cykuZmlsdGVyKHJlc3VsdD0+MD09PXJlc3VsdCk7YWdyZWUubGVuZ3RoPmRpc2FncmVlLmxlbmd0aCYmdGhpcy4jdm90ZXNbdm90ZUlkXS5lbm91Z2hWb3RlcyYmdGhpc1t0aGlzLiN2b3Rlc1t2b3RlSWRdLm1ldGhvZF0oLi4udGhpcy4jdm90ZXNbdm90ZUlkXS5hcmdzKSx0aGlzLiN2b3Rlc1t2b3RlSWRdLmZpbmlzaGVkPSEwfWFzeW5jIHZvdGUodm90ZUlkLHZvdGUpe2lmKDAhPT0odm90ZT1OdW1iZXIodm90ZSkpJiYuNSE9PXZvdGUmJjEhPT12b3RlKXRocm93IG5ldyBFcnJvcihgaW52YWxpZCB2b3RlIHZhbHVlICR7dm90ZX1gKTtpZighdGhpcy4jdm90ZXNbdm90ZUlkXSl0aHJvdyBuZXcgRXJyb3IoYE5vdGhpbmcgZm91bmQgZm9yICR7dm90ZUlkfWApO2NvbnN0IGVuZGVkPURhdGUubm93KCk+dGhpcy4jdm90ZXNbdm90ZUlkXS5lbmRUaW1lO2lmKGVuZGVkJiYhdGhpcy4jdm90ZXNbdm90ZUlkXS5maW5pc2hlZCYmdGhpcy4jZW5kVm90aW5nKHZvdGVJZCksZW5kZWQpdGhyb3cgbmV3IEVycm9yKCJ2b3RpbmcgYWxyZWFkeSBlbmRlZCIpO2lmKCF0aGlzLiNjYW5Wb3RlKCkpdGhyb3cgbmV3IEVycm9yKCJOb3QgYWxsb3dlZCB0byB2b3RlIik7YXdhaXQgdGhpcy4jYmVmb3JlVm90ZSgpLHRoaXMuI3ZvdGVzW3ZvdGVJZF1bbXNnLnNlbmRlcl09dm90ZX0jZGlzYWJsZVZvdGluZygpe3RoaXMuI3ZvdGluZ0Rpc2FibGVkPSEwfWRpc2FibGVWb3RpbmcoKXtpZighdGhpcy4jY2FuVm90ZSgpKXRocm93IG5ldyBFcnJvcigibm90IGEgYWxsb3dlZCIpO3RoaXMuY3JlYXRlVm90ZSgiZGlzYWJsZSB2b3RpbmciLCJXYXJuaW5nIHRoaXMgZGlzYWJsZXMgYWxsIHZvdGluZyBmZWF0dXJlcyBmb3JldmVyIixEYXRlLm5vdygpK3RoaXMuI3ZvdGluZ0R1cmF0aW9uLCIjZGlzYWJsZVZvdGluZyIsW10pfV9zeW5jKCl7Zm9yKGNvbnN0IHZvdGUgb2YgdGhpcy5pblByb2dyZXNzKXZvdGUuZW5kVGltZTxEYXRlLm5vdygpJiZ0aGlzLiNlbmRWb3Rpbmcodm90ZS5pZCl9fWNsYXNzIFRva2VuUmVjZWl2ZXIgZXh0ZW5kcyBQdWJsaWNWb3Rpbmd7I3Rva2VuVG9SZWNlaXZlOyN0b2tlbkFtb3VudFRvUmVjZWl2ZTsjdG9rZW5SZWNlaXZlcjsjdm90ZVR5cGU9InRyYW5zZmVyIjtjb25zdHJ1Y3Rvcih0b2tlblRvUmVjZWl2ZSx0b2tlbkFtb3VudFRvUmVjZWl2ZSxidXJucyxzdGF0ZSl7c3VwZXIoc3RhdGUpLHN0YXRlPyh0aGlzLiN0b2tlblJlY2VpdmVyPXN0YXRlLnRva2VuUmVjZWl2ZXIsdGhpcy4jdG9rZW5Ub1JlY2VpdmU9c3RhdGUudG9rZW5Ub1JlY2VpdmUsdGhpcy4jdG9rZW5BbW91bnRUb1JlY2VpdmU9QmlnSW50KHN0YXRlLnRva2VuQW1vdW50VG9SZWNlaXZlKSx0aGlzLiN2b3RlVHlwZT1zdGF0ZS52b3RlVHlwZSk6KHRoaXMuI3Rva2VuUmVjZWl2ZXI9bXNnLmNvbnRyYWN0LHRoaXMuI3Rva2VuVG9SZWNlaXZlPXRva2VuVG9SZWNlaXZlLHRoaXMuI3Rva2VuQW1vdW50VG9SZWNlaXZlPUJpZ0ludCh0b2tlbkFtb3VudFRvUmVjZWl2ZSksYnVybnMmJih0aGlzLiN2b3RlVHlwZT0iYnVybiIpKX1nZXQgdG9rZW5Ub1JlY2VpdmUoKXtyZXR1cm4gdGhpcy4jdG9rZW5Ub1JlY2VpdmV9Z2V0IHRva2VuQW1vdW50VG9SZWNlaXZlKCl7cmV0dXJuIHRoaXMuI3Rva2VuQW1vdW50VG9SZWNlaXZlfWdldCB0b2tlblJlY2VpdmVyKCl7cmV0dXJuIHRoaXMuI3Rva2VuUmVjZWl2ZXJ9Z2V0IHN0YXRlKCl7cmV0dXJuey4uLnN1cGVyLnN0YXRlLHRva2VuUmVjZWl2ZXI6dGhpcy4jdG9rZW5SZWNlaXZlcix0b2tlblRvUmVjZWl2ZTp0aGlzLiN0b2tlblRvUmVjZWl2ZSx0b2tlbkFtb3VudFRvUmVjZWl2ZTp0aGlzLiN0b2tlbkFtb3VudFRvUmVjZWl2ZSx2b3RlVHlwZTp0aGlzLiN2b3RlVHlwZX19YXN5bmMjY2FuVm90ZSgpe3JldHVybiBhd2FpdCBtc2cuc3RhdGljQ2FsbCh0aGlzLiN0b2tlblRvUmVjZWl2ZSwiYmFsYW5jZU9mIixbbXNnLnNlbmRlcl0pPj10aGlzLiN0b2tlbkFtb3VudFRvUmVjZWl2ZX1hc3luYyBfY2FuVm90ZSgpe3JldHVybiB0aGlzLiNjYW5Wb3RlKCl9YXN5bmMjYmVmb3JlVm90ZSgpe3JldHVybiJidXJuIj09PXRoaXMuI3ZvdGVUeXBlP21zZy5jYWxsKHRoaXMudG9rZW5Ub1JlY2VpdmUsImJ1cm4iLFt0aGlzLnRva2VuQW1vdW50VG9SZWNlaXZlXSk6bXNnLmNhbGwodGhpcy50b2tlblRvUmVjZWl2ZSwidHJhbnNmZXJGcm9tIixbbXNnLnNlbmRlcix0aGlzLnRva2VuUmVjZWl2ZXIsdGhpcy50b2tlbkFtb3VudFRvUmVjZWl2ZV0pfWFzeW5jIF9iZWZvcmVWb3RlKCl7YXdhaXQgdGhpcy4jYmVmb3JlVm90ZSgpfWFzeW5jIF9wYXlUb2tlblRvUmVjZWl2ZSgpe3JldHVybiBtc2cuY2FsbCh0aGlzLiN0b2tlblRvUmVjZWl2ZSwidHJhbnNmZXJGcm9tIixbbXNnLnNlbmRlcix0aGlzLiN0b2tlblJlY2VpdmVyLHRoaXMuI3Rva2VuQW1vdW50VG9SZWNlaXZlXSl9YXN5bmMgX2J1cm5Ub2tlblRvUmVjZWl2ZSgpe3JldHVybiBtc2cuY2FsbCh0aGlzLiN0b2tlblRvUmVjZWl2ZSwiYnVybiIsW3RoaXMuI3Rva2VuQW1vdW50VG9SZWNlaXZlXSl9I2NoYW5nZVRva2VuVG9SZWNlaXZlKGFkZHJlc3Mpe3RoaXMuI3Rva2VuVG9SZWNlaXZlPWFkZHJlc3N9I2NoYW5nZVRva2VuQW1vdW50VG9SZWNlaXZlKGFtb3VudCl7dGhpcy4jdG9rZW5BbW91bnRUb1JlY2VpdmU9YW1vdW50fSNjaGFuZ2VWb3RlVHlwZSh0eXBlKXt0aGlzLiN2b3RlVHlwZT10eXBlfSNnZXRUb2tlbnNPdXQoYW1vdW50LHJlY2VpdmVyKXtyZXR1cm4gbXNnLmNhbGwodGhpcy4jdG9rZW5SZWNlaXZlciwidHJhbnNmZXIiLFtyZWNlaXZlcixhbW91bnRdKX1hc3luYyBjaGFuZ2VWb3RlVHlwZSh0eXBlKXtpZighdGhpcy4jY2FuVm90ZSgpKXRocm93IG5ldyBFcnJvcigibm90IGEgYWxsb3dlZCIpO2lmKCJ0cmFuc2ZlciI9PT10aGlzLiN2b3RlVHlwZSYmYXdhaXQgdGhpcy4jYmFsYW5jZSgpPjBuKXRocm93IG5ldyBFcnJvcigiZ2V0IHRva2VucyBvdXQgZmlyc3Qgb3IgdGhleSBiZSBsb3N0IGZvcmV2ZXIiKTt0aGlzLmNyZWF0ZVZvdGUoImNoYW5nZSB0aGUgdG9rZW4gYW1vdW50IHRvIHJlY2VpdmUiLCJzZXQgdG9rZW5BbW91bnRUb1JlY2VpdmUiLERhdGUubm93KCkrdGhpcy52b3RpbmdEdXJhdGlvbiwiI2NoYW5nZVZvdGVUeXBlIixbdHlwZV0pfWdldFRva2Vuc091dChhbW91bnQscmVjZWl2ZXIpe2lmKCF0aGlzLiNjYW5Wb3RlKCkpdGhyb3cgbmV3IEVycm9yKCJub3QgYSBhbGxvd2VkIik7dGhpcy5jcmVhdGVWb3RlKCJ3aXRoZHJhdyBhbGwgdG9rZW5zIixgd2l0aGRyYXcgYWxsIHRva2VucyB0byAke3JlY2VpdmVyfWAsRGF0ZS5ub3coKSt0aGlzLnZvdGluZ0R1cmF0aW9uLCIjZ2V0VG9rZW5zT3V0IixbYW1vdW50LHJlY2VpdmVyXSl9Y2hhbmdlVG9rZW5BbW91bnRUb1JlY2VpdmUoKXtpZighdGhpcy4jY2FuVm90ZSgpKXRocm93IG5ldyBFcnJvcigibm90IGEgYWxsb3dlZCIpO3RoaXMuY3JlYXRlVm90ZSgiY2hhbmdlIHRoZSB0b2tlbiBhbW91bnQgdG8gcmVjZWl2ZSIsInNldCB0b2tlbkFtb3VudFRvUmVjZWl2ZSIsRGF0ZS5ub3coKSt0aGlzLnZvdGluZ0R1cmF0aW9uLCIjY2hhbmdlVG9rZW5BbW91bnRUb1JlY2VpdmUiLFtdKX0jYmFsYW5jZSgpe3JldHVybiBtc2cuc3RhdGljQ2FsbCh0aGlzLiN0b2tlblRvUmVjZWl2ZSwiYmFsYW5jZU9mIixbdGhpcy4jdG9rZW5SZWNlaXZlcl0pfWFzeW5jIGNoYW5nZVRva2VuVG9SZWNlaXZlKCl7aWYoIXRoaXMuI2NhblZvdGUoKSl0aHJvdyBuZXcgRXJyb3IoIm5vdCBhIGFsbG93ZWQiKTtpZigwbiE9PWF3YWl0IHRoaXMuI2JhbGFuY2UoKSYmInRyYW5zZmVyIj09PXRoaXMuI3ZvdGVUeXBlKXRocm93IG5ldyBFcnJvcigiZ2V0IHRva2VucyBvdXQgZmlyc3Qgb3IgdGhleSBiZSBsb3N0IGZvcmV2ZXIiKTt0aGlzLmNyZWF0ZVZvdGUoImNoYW5nZSB0aGUgdG9rZW4gdG8gcmVjZWl2ZSIsInNldCB0b2tlblRvUmVjZWl2ZSB0byBhIG5ldyBhZGRyZXNzIixEYXRlLm5vdygpK3RoaXMudm90aW5nRHVyYXRpb24sIiNjaGFuZ2VUb2tlblRvUmVjZWl2ZSIsW10pfX1jbGFzcyBGYWN0b3J5IGV4dGVuZHMgVG9rZW5SZWNlaXZlcnsjbmFtZT0iTGVvZmNvaW5Db250cmFjdEZhY3RvcnkiOyN0b3RhbENvbnRyYWN0cz1CaWdJbnQoMCk7I2NvbnRyYWN0cz1bXTtjb25zdHJ1Y3Rvcih0b2tlblRvUmVjZWl2ZSx0b2tlbkFtb3VudFRvUmVjZWl2ZSxzdGF0ZSl7c3VwZXIodG9rZW5Ub1JlY2VpdmUsdG9rZW5BbW91bnRUb1JlY2VpdmUsITAsc3RhdGUpLHN0YXRlJiYodGhpcy4jY29udHJhY3RzPXN0YXRlLmNvbnRyYWN0cyx0aGlzLiN0b3RhbENvbnRyYWN0cz1zdGF0ZS50b3RhbENvbnRyYWN0cyl9Z2V0IHN0YXRlKCl7cmV0dXJuey4uLnN1cGVyLnN0YXRlLHRvdGFsQ29udHJhY3RzOnRoaXMuI3RvdGFsQ29udHJhY3RzLGNvbnRyYWN0czp0aGlzLiNjb250cmFjdHN9fWdldCBuYW1lKCl7cmV0dXJuIHRoaXMuI25hbWV9Z2V0IGNvbnRyYWN0cygpe3JldHVyblsuLi50aGlzLiNjb250cmFjdHNdfWdldCB0b3RhbENvbnRyYWN0cygpe3JldHVybiB0aGlzLiN0b3RhbENvbnRyYWN0c31pc1JlZ2lzdGVyZWQoYWRkcmVzcyl7cmV0dXJuIHRoaXMuI2NvbnRyYWN0cy5pbmNsdWRlcyhhZGRyZXNzKX0jaXNDcmVhdG9yKGFkZHJlc3Mpe3JldHVybiBtc2cuc3RhdGljQ2FsbChhZGRyZXNzLCJjcmVhdG9yIil9aXNDcmVhdG9yKGFkZHJlc3Mpe3JldHVybiB0aGlzLiNpc0NyZWF0b3IoYWRkcmVzcyl9YXN5bmMgcmVnaXN0ZXJDb250cmFjdChhZGRyZXNzKXtpZighYXdhaXQgdGhpcy5pc0NyZWF0b3IoYWRkcmVzcykpdGhyb3cgbmV3IEVycm9yKCJZb3UgZG9uJ3Qgb3duIHRoYXQgY29udHJhY3QiKTtpZih0aGlzLiNjb250cmFjdHMuaW5jbHVkZXMoYWRkcmVzcykpdGhyb3cgbmV3IEVycm9yKCJhbHJlYWR5IHJlZ2lzdGVyZWQiKTthd2FpdCB0aGlzLl9wYXlUb2tlblRvUmVjZWl2ZSgpLHRoaXMuI3RvdGFsQ29udHJhY3RzKz0xbix0aGlzLiNjb250cmFjdHMucHVzaChhZGRyZXNzKX19CgpyZXR1cm4gRmFjdG9yeQkCB5wBbGZjLXBxLXJlc2VhcmNoLWgzOmNvbnRyYWN0OmU5NDY4MWJhMjZhOTUzZTdkNmJkMWFhODcyNmY3NDcxNTRmMzBiMTY5MmQzYjVlZTA5NzQ1Nzg2NWYwMTRhNGMxNzcwNjZmM2RhZDRlMzEyY2RlZTU3MjEzNTFkYmNhN2IxYzU3M2I1OGNlZTYzNDFlNmNmNDc0YzE2ZTY0YTkyBxYxMDAwMDAwMDAwMDAwMDAwMDAwMDAwCmRleEZhY3RvcnkI1xDtxo0DTEZDAQkDB0tsZmMzck5QelA3VUVGS1pKNkROY2lEaHVxYWRVNkFvZXVzdnF4SmtjN1dvMnJYV20xTjJwUVJDQUZIeXo5UHZjeml5clFmVU56Z2kI+w9jbGFzcyBNZXRheyNjcmVhdG9yOyNjcmVhdGVkQXQ7Y29uc3RydWN0b3Ioc3RhdGUpe3N0YXRlPyh0aGlzLiNjcmVhdG9yPXN0YXRlLmNyZWF0b3IsdGhpcy4jY3JlYXRlZEF0PXN0YXRlLmNyZWF0ZWRBdCk6KHRoaXMuI2NyZWF0b3I9bXNnLnNlbmRlcix0aGlzLiNjcmVhdGVkQXQ9QmlnSW50KERhdGUubm93KCkpKX1nZXQgc3RhdGUoKXtyZXR1cm57Y3JlYXRvcjp0aGlzLiNjcmVhdG9yLGNyZWF0ZWRBdDp0aGlzLiNjcmVhdGVkQXR9fWdldCBjcmVhdG9yKCl7cmV0dXJuIHRoaXMuI2NyZWF0b3J9Z2V0IGNyZWF0ZWRBdCgpe3JldHVybiB0aGlzLiNjcmVhdGVkQXR9fWNvbnN0IGNhbm9uaWNhbFBhaXI9KHRva2VuQSx0b2tlbkIpPT57aWYoIXRva2VuQXx8IXRva2VuQil0aHJvdyBuZXcgRXJyb3IoInRva2VuIGFkZHJlc3MgdW5kZWZpbmVkIik7aWYodG9rZW5BPT09dG9rZW5CKXRocm93IG5ldyBFcnJvcigicG9vbCB0b2tlbnMgbXVzdCBkaWZmZXIiKTtyZXR1cm5bdG9rZW5BLHRva2VuQl0uc29ydCgobGVmdCxyaWdodCk9PmxlZnQubG9jYWxlQ29tcGFyZShyaWdodCkpfTtjbGFzcyBMaXF1aWRpdHlQb29sRmFjdG9yeSBleHRlbmRzIE1ldGF7I3Bvb2xzPVtdOyNwb29sc0J5VG9rZW49e307Y29uc3RydWN0b3Ioc3RhdGUpe3N1cGVyKHN0YXRlKSxzdGF0ZSYmKHRoaXMuI3Bvb2xzPVsuLi5zdGF0ZS5wb29sc10sdGhpcy4jcG9vbHNCeVRva2VuPU9iamVjdC5mcm9tRW50cmllcyhPYmplY3QuZW50cmllcyhzdGF0ZS5wb29sc0J5VG9rZW4pLm1hcCgoW3Rva2VuMCxwb29sc10pPT5bdG9rZW4wLHsuLi5wb29sc31dKSkpfWdldCBzdGF0ZSgpe3JldHVybnsuLi5zdXBlci5zdGF0ZSxwb29sczpbLi4udGhpcy4jcG9vbHNdLHBvb2xzQnlUb2tlbjpPYmplY3QuZnJvbUVudHJpZXMoT2JqZWN0LmVudHJpZXModGhpcy4jcG9vbHNCeVRva2VuKS5tYXAoKFt0b2tlbjAscG9vbHNdKT0+W3Rva2VuMCx7Li4ucG9vbHN9XSkpfX1nZXQgcG9vbHMoKXtyZXR1cm5bLi4udGhpcy4jcG9vbHNdfWdldCB0b3RhbFBvb2xzKCl7cmV0dXJuIEJpZ0ludCh0aGlzLiNwb29scy5sZW5ndGgpfXBvb2xGb3IodG9rZW5BLHRva2VuQil7Y29uc3RbdG9rZW4wLHRva2VuMV09Y2Fub25pY2FsUGFpcih0b2tlbkEsdG9rZW5CKTtyZXR1cm4gdGhpcy4jcG9vbHNCeVRva2VuW3Rva2VuMF0/Llt0b2tlbjFdfWFzeW5jIHJlZ2lzdGVyUG9vbChwb29sKXtpZighcG9vbCl0aHJvdyBuZXcgRXJyb3IoInBvb2wgYWRkcmVzcyB1bmRlZmluZWQiKTtpZih0aGlzLiNwb29scy5pbmNsdWRlcyhwb29sKSl0aHJvdyBuZXcgRXJyb3IoInBvb2wgYWxyZWFkeSByZWdpc3RlcmVkIik7aWYobXNnLnNlbmRlciE9PXRoaXMuY3JlYXRvcil0aHJvdyBuZXcgRXJyb3IoIm9ubHkgdGhlIGZhY3Rvcnkgb3duZXIgbWF5IHJlZ2lzdGVyIHBvb2xzIik7aWYoYXdhaXQgbXNnLnN0YXRpY0NhbGwocG9vbCwiY3JlYXRvciIpIT09bXNnLnNlbmRlcil0aHJvdyBuZXcgRXJyb3IoImZhY3Rvcnkgb3duZXIgbXVzdCBkZXBsb3kgdGhlIHBvb2wiKTtjb25zdCBwb29sVG9rZW4wPWF3YWl0IG1zZy5zdGF0aWNDYWxsKHBvb2wsInRva2VuMCIpLHBvb2xUb2tlbjE9YXdhaXQgbXNnLnN0YXRpY0NhbGwocG9vbCwidG9rZW4xIiksW3Rva2VuMCx0b2tlbjFdPWNhbm9uaWNhbFBhaXIocG9vbFRva2VuMCxwb29sVG9rZW4xKSxmZWU9QmlnSW50KGF3YWl0IG1zZy5zdGF0aWNDYWxsKHBvb2wsImZlZUJhc2lzUG9pbnRzIikpO2lmKGZlZTwwbnx8ZmVlPj0xMDAwMG4pdGhyb3cgbmV3IEVycm9yKCJpbnZhbGlkIHBvb2wgZmVlIik7aWYodGhpcy4jcG9vbHNCeVRva2VuW3Rva2VuMF0/Llt0b2tlbjFdKXRocm93IG5ldyBFcnJvcigicGFpciBhbHJlYWR5IHJlZ2lzdGVyZWQiKTtyZXR1cm4gdGhpcy4jcG9vbHNCeVRva2VuW3Rva2VuMF18fCh0aGlzLiNwb29sc0J5VG9rZW5bdG9rZW4wXT17fSksdGhpcy4jcG9vbHNCeVRva2VuW3Rva2VuMF1bdG9rZW4xXT1wb29sLHRoaXMuI3Bvb2xzLnB1c2gocG9vbCkscG9vbH19CgpyZXR1cm4gTGlxdWlkaXR5UG9vbEZhY3RvcnkJAAtuYW1lU2VydmljZQi+Oe3GjQNMRkMBCQMHS2xmYzNyTlB6UDdVRUZLWko2RE5jaURodXFhZFU2QW9ldXN2cXhKa2M3V28yclhXbTFOMnBRUkNBRkh5ejlQdmN6aXlyUWZVTnpnaQjtNGNsYXNzIE1ldGF7I2NyZWF0b3I7I2NyZWF0ZWRBdDtjb25zdHJ1Y3RvcihzdGF0ZSl7c3RhdGU/KHRoaXMuI2NyZWF0b3I9c3RhdGUuY3JlYXRvcix0aGlzLiNjcmVhdGVkQXQ9c3RhdGUuY3JlYXRlZEF0KToodGhpcy4jY3JlYXRvcj1tc2cuc2VuZGVyLHRoaXMuI2NyZWF0ZWRBdD1CaWdJbnQoRGF0ZS5ub3coKSkpfWdldCBzdGF0ZSgpe3JldHVybntjcmVhdG9yOnRoaXMuI2NyZWF0b3IsY3JlYXRlZEF0OnRoaXMuI2NyZWF0ZWRBdH19Z2V0IGNyZWF0b3IoKXtyZXR1cm4gdGhpcy4jY3JlYXRvcn1nZXQgY3JlYXRlZEF0KCl7cmV0dXJuIHRoaXMuI2NyZWF0ZWRBdH19Y2xhc3MgUHVibGljVm90aW5nIGV4dGVuZHMgTWV0YXsjdm90ZXM7I3ZvdGluZ0Rpc2FibGVkOyN2b3RpbmdEdXJhdGlvbj0xNzI4ZTU7I3ZvdGVOb25jZTtjb25zdHJ1Y3RvcihzdGF0ZSl7c3VwZXIoc3RhdGUpLHN0YXRlPyh0aGlzLiN2b3Rlcz1zdGF0ZS52b3Rlcyx0aGlzLiN2b3RpbmdEaXNhYmxlZD1zdGF0ZS52b3RpbmdEaXNhYmxlZCx0aGlzLiN2b3RpbmdEdXJhdGlvbj1zdGF0ZS52b3RpbmdEdXJhdGlvbj8/dGhpcy4jdm90aW5nRHVyYXRpb24sdGhpcy4jdm90ZU5vbmNlPUJpZ0ludChzdGF0ZS52b3RlTm9uY2U/P09iamVjdC5rZXlzKHN0YXRlLnZvdGVzPz97fSkubGVuZ3RoKSk6KHRoaXMuI3ZvdGVzPXt9LHRoaXMuI3ZvdGluZ0Rpc2FibGVkPSExLHRoaXMuI3ZvdGVOb25jZT0wbil9Z2V0IHZvdGVzKCl7cmV0dXJuey4uLnRoaXMuI3ZvdGVzfX1nZXQgdm90aW5nRHVyYXRpb24oKXtyZXR1cm4gdGhpcy4jdm90aW5nRHVyYXRpb259Z2V0IHZvdGluZ0Rpc2FibGVkKCl7cmV0dXJuIHRoaXMuI3ZvdGluZ0Rpc2FibGVkfWdldCBzdGF0ZSgpe3JldHVybnsuLi5zdXBlci5zdGF0ZSx2b3Rlczp0aGlzLiN2b3Rlcyx2b3RpbmdEaXNhYmxlZDp0aGlzLiN2b3RpbmdEaXNhYmxlZCx2b3RpbmdEdXJhdGlvbjp0aGlzLiN2b3RpbmdEdXJhdGlvbix2b3RlTm9uY2U6dGhpcy4jdm90ZU5vbmNlfX1nZXQgaW5Qcm9ncmVzcygpe3JldHVybiBPYmplY3QuZW50cmllcyh0aGlzLiN2b3RlcykuZmlsdGVyKChbaWQsdm90ZV0pPT4hdm90ZS5maW5pc2hlZCkubWFwKChbaWQsdm90ZV0pPT4oey4uLnZvdGUsaWQ6aWR9KSl9Y3JlYXRlVm90ZSh0aXRsZSxkZXNjcmlwdGlvbixlbmRUaW1lLG1ldGhvZCxhcmdzPVtdKXtpZighdGhpcy4jY2FuVm90ZSgpKXRocm93IG5ldyBFcnJvcigiTm90IGFsbG93ZWQgdG8gY3JlYXRlIGEgdm90ZSIpO2NvbnN0IGlkPSgrK3RoaXMuI3ZvdGVOb25jZSkudG9TdHJpbmcoKTt0aGlzLiN2b3Rlc1tpZF09e3RpdGxlOnRpdGxlLGRlc2NyaXB0aW9uOmRlc2NyaXB0aW9uLG1ldGhvZDptZXRob2QsZW5kVGltZTplbmRUaW1lLGFyZ3M6YXJnc319I2NhblZvdGUoKXtyZXR1cm4gdGhpcy5fY2FuVm90ZT8uKCl9I2JlZm9yZVZvdGUoKXtyZXR1cm4gdGhpcy5fYmVmb3JlVm90ZT8uKCl9I2VuZFZvdGluZyh2b3RlSWQpe2xldCBhZ3JlZT1PYmplY3QudmFsdWVzKHRoaXMuI3ZvdGVzW3ZvdGVJZF0ucmVzdWx0cykuZmlsdGVyKHJlc3VsdD0+MT09PXJlc3VsdCksZGlzYWdyZWU9T2JqZWN0LnZhbHVlcyh0aGlzLiN2b3Rlc1t2b3RlSWRdLnJlc3VsdHMpLmZpbHRlcihyZXN1bHQ9PjA9PT1yZXN1bHQpO2FncmVlLmxlbmd0aD5kaXNhZ3JlZS5sZW5ndGgmJnRoaXMuI3ZvdGVzW3ZvdGVJZF0uZW5vdWdoVm90ZXMmJnRoaXNbdGhpcy4jdm90ZXNbdm90ZUlkXS5tZXRob2RdKC4uLnRoaXMuI3ZvdGVzW3ZvdGVJZF0uYXJncyksdGhpcy4jdm90ZXNbdm90ZUlkXS5maW5pc2hlZD0hMH1hc3luYyB2b3RlKHZvdGVJZCx2b3RlKXtpZigwIT09KHZvdGU9TnVtYmVyKHZvdGUpKSYmLjUhPT12b3RlJiYxIT09dm90ZSl0aHJvdyBuZXcgRXJyb3IoYGludmFsaWQgdm90ZSB2YWx1ZSAke3ZvdGV9YCk7aWYoIXRoaXMuI3ZvdGVzW3ZvdGVJZF0pdGhyb3cgbmV3IEVycm9yKGBOb3RoaW5nIGZvdW5kIGZvciAke3ZvdGVJZH1gKTtjb25zdCBlbmRlZD1EYXRlLm5vdygpPnRoaXMuI3ZvdGVzW3ZvdGVJZF0uZW5kVGltZTtpZihlbmRlZCYmIXRoaXMuI3ZvdGVzW3ZvdGVJZF0uZmluaXNoZWQmJnRoaXMuI2VuZFZvdGluZyh2b3RlSWQpLGVuZGVkKXRocm93IG5ldyBFcnJvcigidm90aW5nIGFscmVhZHkgZW5kZWQiKTtpZighdGhpcy4jY2FuVm90ZSgpKXRocm93IG5ldyBFcnJvcigiTm90IGFsbG93ZWQgdG8gdm90ZSIpO2F3YWl0IHRoaXMuI2JlZm9yZVZvdGUoKSx0aGlzLiN2b3Rlc1t2b3RlSWRdW21zZy5zZW5kZXJdPXZvdGV9I2Rpc2FibGVWb3RpbmcoKXt0aGlzLiN2b3RpbmdEaXNhYmxlZD0hMH1kaXNhYmxlVm90aW5nKCl7aWYoIXRoaXMuI2NhblZvdGUoKSl0aHJvdyBuZXcgRXJyb3IoIm5vdCBhIGFsbG93ZWQiKTt0aGlzLmNyZWF0ZVZvdGUoImRpc2FibGUgdm90aW5nIiwiV2FybmluZyB0aGlzIGRpc2FibGVzIGFsbCB2b3RpbmcgZmVhdHVyZXMgZm9yZXZlciIsRGF0ZS5ub3coKSt0aGlzLiN2b3RpbmdEdXJhdGlvbiwiI2Rpc2FibGVWb3RpbmciLFtdKX1fc3luYygpe2Zvcihjb25zdCB2b3RlIG9mIHRoaXMuaW5Qcm9ncmVzcyl2b3RlLmVuZFRpbWU8RGF0ZS5ub3coKSYmdGhpcy4jZW5kVm90aW5nKHZvdGUuaWQpfX1jbGFzcyBUb2tlblJlY2VpdmVyIGV4dGVuZHMgUHVibGljVm90aW5neyN0b2tlblRvUmVjZWl2ZTsjdG9rZW5BbW91bnRUb1JlY2VpdmU7I3Rva2VuUmVjZWl2ZXI7I3ZvdGVUeXBlPSJ0cmFuc2ZlciI7Y29uc3RydWN0b3IodG9rZW5Ub1JlY2VpdmUsdG9rZW5BbW91bnRUb1JlY2VpdmUsYnVybnMsc3RhdGUpe3N1cGVyKHN0YXRlKSxzdGF0ZT8odGhpcy4jdG9rZW5SZWNlaXZlcj1zdGF0ZS50b2tlblJlY2VpdmVyLHRoaXMuI3Rva2VuVG9SZWNlaXZlPXN0YXRlLnRva2VuVG9SZWNlaXZlLHRoaXMuI3Rva2VuQW1vdW50VG9SZWNlaXZlPUJpZ0ludChzdGF0ZS50b2tlbkFtb3VudFRvUmVjZWl2ZSksdGhpcy4jdm90ZVR5cGU9c3RhdGUudm90ZVR5cGUpOih0aGlzLiN0b2tlblJlY2VpdmVyPW1zZy5jb250cmFjdCx0aGlzLiN0b2tlblRvUmVjZWl2ZT10b2tlblRvUmVjZWl2ZSx0aGlzLiN0b2tlbkFtb3VudFRvUmVjZWl2ZT1CaWdJbnQodG9rZW5BbW91bnRUb1JlY2VpdmUpLGJ1cm5zJiYodGhpcy4jdm90ZVR5cGU9ImJ1cm4iKSl9Z2V0IHRva2VuVG9SZWNlaXZlKCl7cmV0dXJuIHRoaXMuI3Rva2VuVG9SZWNlaXZlfWdldCB0b2tlbkFtb3VudFRvUmVjZWl2ZSgpe3JldHVybiB0aGlzLiN0b2tlbkFtb3VudFRvUmVjZWl2ZX1nZXQgdG9rZW5SZWNlaXZlcigpe3JldHVybiB0aGlzLiN0b2tlblJlY2VpdmVyfWdldCBzdGF0ZSgpe3JldHVybnsuLi5zdXBlci5zdGF0ZSx0b2tlblJlY2VpdmVyOnRoaXMuI3Rva2VuUmVjZWl2ZXIsdG9rZW5Ub1JlY2VpdmU6dGhpcy4jdG9rZW5Ub1JlY2VpdmUsdG9rZW5BbW91bnRUb1JlY2VpdmU6dGhpcy4jdG9rZW5BbW91bnRUb1JlY2VpdmUsdm90ZVR5cGU6dGhpcy4jdm90ZVR5cGV9fWFzeW5jI2NhblZvdGUoKXtyZXR1cm4gYXdhaXQgbXNnLnN0YXRpY0NhbGwodGhpcy4jdG9rZW5Ub1JlY2VpdmUsImJhbGFuY2VPZiIsW21zZy5zZW5kZXJdKT49dGhpcy4jdG9rZW5BbW91bnRUb1JlY2VpdmV9YXN5bmMgX2NhblZvdGUoKXtyZXR1cm4gdGhpcy4jY2FuVm90ZSgpfWFzeW5jI2JlZm9yZVZvdGUoKXtyZXR1cm4iYnVybiI9PT10aGlzLiN2b3RlVHlwZT9tc2cuY2FsbCh0aGlzLnRva2VuVG9SZWNlaXZlLCJidXJuIixbdGhpcy50b2tlbkFtb3VudFRvUmVjZWl2ZV0pOm1zZy5jYWxsKHRoaXMudG9rZW5Ub1JlY2VpdmUsInRyYW5zZmVyRnJvbSIsW21zZy5zZW5kZXIsdGhpcy50b2tlblJlY2VpdmVyLHRoaXMudG9rZW5BbW91bnRUb1JlY2VpdmVdKX1hc3luYyBfYmVmb3JlVm90ZSgpe2F3YWl0IHRoaXMuI2JlZm9yZVZvdGUoKX1hc3luYyBfcGF5VG9rZW5Ub1JlY2VpdmUoKXtyZXR1cm4gbXNnLmNhbGwodGhpcy4jdG9rZW5Ub1JlY2VpdmUsInRyYW5zZmVyRnJvbSIsW21zZy5zZW5kZXIsdGhpcy4jdG9rZW5SZWNlaXZlcix0aGlzLiN0b2tlbkFtb3VudFRvUmVjZWl2ZV0pfWFzeW5jIF9idXJuVG9rZW5Ub1JlY2VpdmUoKXtyZXR1cm4gbXNnLmNhbGwodGhpcy4jdG9rZW5Ub1JlY2VpdmUsImJ1cm4iLFt0aGlzLiN0b2tlbkFtb3VudFRvUmVjZWl2ZV0pfSNjaGFuZ2VUb2tlblRvUmVjZWl2ZShhZGRyZXNzKXt0aGlzLiN0b2tlblRvUmVjZWl2ZT1hZGRyZXNzfSNjaGFuZ2VUb2tlbkFtb3VudFRvUmVjZWl2ZShhbW91bnQpe3RoaXMuI3Rva2VuQW1vdW50VG9SZWNlaXZlPWFtb3VudH0jY2hhbmdlVm90ZVR5cGUodHlwZSl7dGhpcy4jdm90ZVR5cGU9dHlwZX0jZ2V0VG9rZW5zT3V0KGFtb3VudCxyZWNlaXZlcil7cmV0dXJuIG1zZy5jYWxsKHRoaXMuI3Rva2VuUmVjZWl2ZXIsInRyYW5zZmVyIixbcmVjZWl2ZXIsYW1vdW50XSl9YXN5bmMgY2hhbmdlVm90ZVR5cGUodHlwZSl7aWYoIXRoaXMuI2NhblZvdGUoKSl0aHJvdyBuZXcgRXJyb3IoIm5vdCBhIGFsbG93ZWQiKTtpZigidHJhbnNmZXIiPT09dGhpcy4jdm90ZVR5cGUmJmF3YWl0IHRoaXMuI2JhbGFuY2UoKT4wbil0aHJvdyBuZXcgRXJyb3IoImdldCB0b2tlbnMgb3V0IGZpcnN0IG9yIHRoZXkgYmUgbG9zdCBmb3JldmVyIik7dGhpcy5jcmVhdGVWb3RlKCJjaGFuZ2UgdGhlIHRva2VuIGFtb3VudCB0byByZWNlaXZlIiwic2V0IHRva2VuQW1vdW50VG9SZWNlaXZlIixEYXRlLm5vdygpK3RoaXMudm90aW5nRHVyYXRpb24sIiNjaGFuZ2VWb3RlVHlwZSIsW3R5cGVdKX1nZXRUb2tlbnNPdXQoYW1vdW50LHJlY2VpdmVyKXtpZighdGhpcy4jY2FuVm90ZSgpKXRocm93IG5ldyBFcnJvcigibm90IGEgYWxsb3dlZCIpO3RoaXMuY3JlYXRlVm90ZSgid2l0aGRyYXcgYWxsIHRva2VucyIsYHdpdGhkcmF3IGFsbCB0b2tlbnMgdG8gJHtyZWNlaXZlcn1gLERhdGUubm93KCkrdGhpcy52b3RpbmdEdXJhdGlvbiwiI2dldFRva2Vuc091dCIsW2Ftb3VudCxyZWNlaXZlcl0pfWNoYW5nZVRva2VuQW1vdW50VG9SZWNlaXZlKCl7aWYoIXRoaXMuI2NhblZvdGUoKSl0aHJvdyBuZXcgRXJyb3IoIm5vdCBhIGFsbG93ZWQiKTt0aGlzLmNyZWF0ZVZvdGUoImNoYW5nZSB0aGUgdG9rZW4gYW1vdW50IHRvIHJlY2VpdmUiLCJzZXQgdG9rZW5BbW91bnRUb1JlY2VpdmUiLERhdGUubm93KCkrdGhpcy52b3RpbmdEdXJhdGlvbiwiI2NoYW5nZVRva2VuQW1vdW50VG9SZWNlaXZlIixbXSl9I2JhbGFuY2UoKXtyZXR1cm4gbXNnLnN0YXRpY0NhbGwodGhpcy4jdG9rZW5Ub1JlY2VpdmUsImJhbGFuY2VPZiIsW3RoaXMuI3Rva2VuUmVjZWl2ZXJdKX1hc3luYyBjaGFuZ2VUb2tlblRvUmVjZWl2ZSgpe2lmKCF0aGlzLiNjYW5Wb3RlKCkpdGhyb3cgbmV3IEVycm9yKCJub3QgYSBhbGxvd2VkIik7aWYoMG4hPT1hd2FpdCB0aGlzLiNiYWxhbmNlKCkmJiJ0cmFuc2ZlciI9PT10aGlzLiN2b3RlVHlwZSl0aHJvdyBuZXcgRXJyb3IoImdldCB0b2tlbnMgb3V0IGZpcnN0IG9yIHRoZXkgYmUgbG9zdCBmb3JldmVyIik7dGhpcy5jcmVhdGVWb3RlKCJjaGFuZ2UgdGhlIHRva2VuIHRvIHJlY2VpdmUiLCJzZXQgdG9rZW5Ub1JlY2VpdmUgdG8gYSBuZXcgYWRkcmVzcyIsRGF0ZS5ub3coKSt0aGlzLnZvdGluZ0R1cmF0aW9uLCIjY2hhbmdlVG9rZW5Ub1JlY2VpdmUiLFtdKX19Y2xhc3MgTmFtZVNlcnZpY2UgZXh0ZW5kcyBUb2tlblJlY2VpdmVyeyNuYW1lPSJMZW9mY29pbk5hbWVTZXJ2aWNlIjsjcmVnaXN0cnk9e307Z2V0IG5hbWUoKXtyZXR1cm4gdGhpcy4jbmFtZX1nZXQgcmVnaXN0cnkoKXtyZXR1cm57Li4udGhpcy4jcmVnaXN0cnl9fWdldCBzdGF0ZSgpe3JldHVybnsuLi5zdXBlci5zdGF0ZSxyZWdpc3RyeTp0aGlzLiNyZWdpc3RyeX19Y29uc3RydWN0b3IoZmFjdG9yeUFkZHJlc3MsdG9rZW5Ub1JlY2VpdmUsdmFsaWRhdG9yQWRkcmVzcyx0b2tlbkFtb3VudFRvUmVjZWl2ZSxzdGF0ZSl7c3VwZXIodG9rZW5Ub1JlY2VpdmUsdG9rZW5BbW91bnRUb1JlY2VpdmUsITAsc3RhdGUpLHN0YXRlP3RoaXMuI3JlZ2lzdHJ5PXN0YXRlLnJlZ2lzdHJ5Oih0aGlzLiNyZWdpc3RyeS5MZW9mY29pbkNvbnRyYWN0RmFjdG9yeT17b3duZXI6bXNnLnNlbmRlcixhZGRyZXNzOm1zZy5jb250cmFjdH0sdGhpcy4jcmVnaXN0cnkuTGVvZmNvaW5Ub2tlbj17b3duZXI6bXNnLnNlbmRlcixhZGRyZXNzOnRva2VuVG9SZWNlaXZlfSx0aGlzLiNyZWdpc3RyeS5MZW9mY29pblZhbGlkYXRvcnM9e293bmVyOm1zZy5zZW5kZXIsYWRkcmVzczp2YWxpZGF0b3JBZGRyZXNzfSl9YXN5bmMgcHVyY2hhc2VOYW1lKG5hbWUsYWRkcmVzcyl7aWYodGhpcy4jcmVnaXN0cnlbbmFtZV0pdGhyb3cgbmV3IEVycm9yKCJuYW1lIGFscmVhZHkgcmVnaXN0ZXJlZCIpO2F3YWl0IHRoaXMuX3BheVRva2VuVG9SZWNlaXZlKCksdGhpcy4jcmVnaXN0cnlbbmFtZV09e293bmVyOm1zZy5zZW5kZXIsYWRkcmVzczphZGRyZXNzfX1sb29rdXAobmFtZSl7cmV0dXJuIHRoaXMuI3JlZ2lzdHJ5W25hbWVdfXRyYW5zZmVyT3duZXJzaGlwKG5hbWUsdG8pe2lmKG1zZy5zZW5kZXIhPT10aGlzLiNyZWdpc3RyeVtuYW1lXS5vd25lcil0aHJvdyBuZXcgRXJyb3IoIm5vdCBhbGxvd2VkIik7dGhpcy4jcmVnaXN0cnlbbmFtZV0ub3duZXI9dG99Y2hhbmdlQWRkcmVzcyhuYW1lLGFkZHJlc3Mpe2lmKG1zZy5zZW5kZXIhPT10aGlzLiNyZWdpc3RyeVtuYW1lXS5vd25lcil0aHJvdyBuZXcgRXJyb3IoIm5vdCBhbGxvd2VkIik7dGhpcy4jcmVnaXN0cnlbbmFtZV0uYWRkcmVzcz1hZGRyZXNzfX0KCnJldHVybiBOYW1lU2VydmljZQkEB5wBbGZjLXBxLXJlc2VhcmNoLWgzOmNvbnRyYWN0OjA5NjM3NWVlOThiMTQ5NTI5OGRiNjZkNTc3NDlkMDU5NjY0NDdiY2YxN2IzNDhmODM4NzFlNDNmMWIzOTI2YThjOWZhYmJhZmIyODNiOWVlNTllYWI2YmNiYTFmMzhjZjhlMDFlZDkxYTYyODI3NDBjNDg2NDVlOWMwMGM3ZGJiB5wBbGZjLXBxLXJlc2VhcmNoLWgzOmNvbnRyYWN0OmU5NDY4MWJhMjZhOTUzZTdkNmJkMWFhODcyNmY3NDcxNTRmMzBiMTY5MmQzYjVlZTA5NzQ1Nzg2NWYwMTRhNGMxNzcwNjZmM2RhZDRlMzEyY2RlZTU3MjEzNTFkYmNhN2IxYzU3M2I1OGNlZTYzNDFlNmNmNDc0YzE2ZTY0YTkyB5wBbGZjLXBxLXJlc2VhcmNoLWgzOmNvbnRyYWN0OjY5MTQ0MDRiOTNiZTVmYjFjZTRlYjM3NWUyMDcyYTBiZTRhNzUwMDVmY2JjYzIyMDc0NjliNTBiZDA4NzRmMGZhYzc0ZjYyOGE1NTY3N2MxMzUxNTFmOGE4ZWNiZmM4OTA4MWRjYmYxODcyZDIyZGI1YmU3ZWY0NzJkZDA1NDgxBxYxMDAwMDAwMDAwMDAwMDAwMDAwMDAwC25hdGl2ZVRva2VuCItG7caNA0xGQwEJAwdLbGZjM3JOUHpQN1VFRktaSjZETmNpRGh1cWFkVTZBb2V1c3ZxeEprYzdXbzJyWFdtMU4ycFFSQ0FGSHl6OVB2Y3ppeXJRZlVOemdpCKVBY2xhc3MgTWV0YXsjY3JlYXRvcjsjY3JlYXRlZEF0O2NvbnN0cnVjdG9yKHN0YXRlKXtzdGF0ZT8odGhpcy4jY3JlYXRvcj1zdGF0ZS5jcmVhdG9yLHRoaXMuI2NyZWF0ZWRBdD1zdGF0ZS5jcmVhdGVkQXQpOih0aGlzLiNjcmVhdG9yPW1zZy5zZW5kZXIsdGhpcy4jY3JlYXRlZEF0PUJpZ0ludChEYXRlLm5vdygpKSl9Z2V0IHN0YXRlKCl7cmV0dXJue2NyZWF0b3I6dGhpcy4jY3JlYXRvcixjcmVhdGVkQXQ6dGhpcy4jY3JlYXRlZEF0fX1nZXQgY3JlYXRvcigpe3JldHVybiB0aGlzLiNjcmVhdG9yfWdldCBjcmVhdGVkQXQoKXtyZXR1cm4gdGhpcy4jY3JlYXRlZEF0fX1jbGFzcyBSb2xlcyBleHRlbmRzIE1ldGF7I3JvbGVzPXtPV05FUjpbXSxNSU5UOltdLEJVUk46W119O2NvbnN0cnVjdG9yKHN0YXRlKXtpZihzdXBlcihzdGF0ZSksc3RhdGU/LnJvbGVzKXtpZighKHN0YXRlLnJvbGVzIGluc3RhbmNlb2YgT2JqZWN0KSl0aHJvdyBuZXcgVHlwZUVycm9yKCJleHBlY3RlZCByb2xlcyB0byBiZSBhbiBvYmplY3QiKTt0aGlzLiNyb2xlcz17Li4uc3RhdGUucm9sZXN9fWVsc2UgdGhpcy4jZ3JhbnRSb2xlKG1zZy5zZW5kZXIsIk9XTkVSIil9Z2V0IHN0YXRlKCl7cmV0dXJuey4uLnN1cGVyLnN0YXRlLHJvbGVzOnRoaXMucm9sZXN9fWdldCByb2xlcygpe3JldHVybnsuLi50aGlzLiNyb2xlc319aGFzUm9sZShhZGRyZXNzLHJvbGUpe3JldHVybiEhdGhpcy4jcm9sZXNbcm9sZV0mJnRoaXMuI3JvbGVzW3JvbGVdLmluY2x1ZGVzKGFkZHJlc3MpfSNncmFudFJvbGUoYWRkcmVzcyxyb2xlKXtpZih0aGlzLmhhc1JvbGUoYWRkcmVzcyxyb2xlKSl0aHJvdyBuZXcgRXJyb3IoYCR7cm9sZX0gcm9sZSBhbHJlYWR5IGdyYW50ZWQgZm9yICR7YWRkcmVzc31gKTt0aGlzLiNyb2xlc1tyb2xlXS5wdXNoKGFkZHJlc3MpfSNyZXZva2VSb2xlKGFkZHJlc3Mscm9sZSl7aWYoIXRoaXMuaGFzUm9sZShhZGRyZXNzLHJvbGUpKXRocm93IG5ldyBFcnJvcihgJHtyb2xlfSByb2xlIGFscmVhZHkgcmV2b2tlZCBmb3IgJHthZGRyZXNzfWApO2lmKCJPV05FUiI9PT1yb2xlJiYxPT09dGhpcy4jcm9sZXNbcm9sZV0ubGVuZ3RoKXRocm93IG5ldyBFcnJvcigiYXRsZWFzdCBvbmUgb3duZXIgaXMgbmVlZGVkISIpO3RoaXMuI3JvbGVzW3JvbGVdLnNwbGljZSh0aGlzLiNyb2xlc1tyb2xlXS5pbmRleE9mKGFkZHJlc3MpKX1ncmFudFJvbGUoYWRkcmVzcyxyb2xlKXtpZighdGhpcy5oYXNSb2xlKGFkZHJlc3MsIk9XTkVSIikpdGhyb3cgbmV3IEVycm9yKCJOb3QgYWxsb3dlZCIpO3RoaXMuI2dyYW50Um9sZShhZGRyZXNzLHJvbGUpfXJldm9rZVJvbGUoYWRkcmVzcyxyb2xlKXtpZighdGhpcy5oYXNSb2xlKGFkZHJlc3MsIk9XTkVSIikpdGhyb3cgbmV3IEVycm9yKCJOb3QgYWxsb3dlZCIpO3RoaXMuI3Jldm9rZVJvbGUoYWRkcmVzcyxyb2xlKX19Y2xhc3MgVG9rZW4gZXh0ZW5kcyBSb2xlc3sjbmFtZTsjc3ltYm9sOyNob2xkZXJzPTBuOyNiYWxhbmNlcz17fTsjYXBwcm92YWxzPXt9OyNkZWNpbWFscz0xODsjdG90YWxTdXBwbHk9MG47Y29uc3RydWN0b3IobmFtZSxzeW1ib2wsZGVjaW1hbHM9MTgsc3RhdGUpe2lmKCFuYW1lKXRocm93IG5ldyBFcnJvcigibmFtZSB1bmRlZmluZWQiKTtpZighc3ltYm9sKXRocm93IG5ldyBFcnJvcigic3ltYm9sIHVuZGVmaW5lZCIpO3N1cGVyKHN0YXRlKSx0aGlzLiNuYW1lPW5hbWUsdGhpcy4jc3ltYm9sPXN5bWJvbCx0aGlzLiNkZWNpbWFscz1kZWNpbWFscyxzdGF0ZSYmKHRoaXMuI2JhbGFuY2VzPShiYWxhbmNlcz0+e2NvbnN0IF9iYWxhbmNlcz17fTtmb3IoY29uc3QgYWRkcmVzcyBpbiBiYWxhbmNlcylfYmFsYW5jZXNbYWRkcmVzc109QmlnSW50KGJhbGFuY2VzW2FkZHJlc3NdKTtyZXR1cm4gX2JhbGFuY2VzfSkoc3RhdGUuYmFsYW5jZXMpLHRoaXMuI2FwcHJvdmFscz0oYXBwcm92YWxzPT57Y29uc3QgX2FwcHJvdmFscz17fTtmb3IoY29uc3Qgb3duZXIgaW4gYXBwcm92YWxzKXtfYXBwcm92YWxzW293bmVyXT17fTtmb3IoY29uc3Qgb3BlcmF0b3IgaW4gYXBwcm92YWxzW293bmVyXSlfYXBwcm92YWxzW293bmVyXVtvcGVyYXRvcl09QmlnSW50KGFwcHJvdmFsc1tvd25lcl1bb3BlcmF0b3JdKX1yZXR1cm4gX2FwcHJvdmFsc30pKHN0YXRlLmFwcHJvdmFscyksdGhpcy4jaG9sZGVycz1CaWdJbnQoc3RhdGUuaG9sZGVycyksdGhpcy4jdG90YWxTdXBwbHk9QmlnSW50KHN0YXRlLnRvdGFsU3VwcGx5KSl9Z2V0IHN0YXRlKCl7cmV0dXJuey4uLnN1cGVyLnN0YXRlLGhvbGRlcnM6dGhpcy5ob2xkZXJzLGJhbGFuY2VzOnRoaXMuYmFsYW5jZXMsYXBwcm92YWxzOnsuLi50aGlzLiNhcHByb3ZhbHN9LHRvdGFsU3VwcGx5OnRoaXMudG90YWxTdXBwbHl9fWdldCB0b3RhbFN1cHBseSgpe3JldHVybiB0aGlzLiN0b3RhbFN1cHBseX1nZXQgbmFtZSgpe3JldHVybiB0aGlzLiNuYW1lfWdldCBzeW1ib2woKXtyZXR1cm4gdGhpcy4jc3ltYm9sfWdldCBob2xkZXJzKCl7cmV0dXJuIHRoaXMuI2hvbGRlcnN9Z2V0IGJhbGFuY2VzKCl7cmV0dXJuey4uLnRoaXMuI2JhbGFuY2VzfX1nZXQgYXBwcm92YWxzKCl7cmV0dXJuIE9iamVjdC5mcm9tRW50cmllcyhPYmplY3QuZW50cmllcyh0aGlzLiNhcHByb3ZhbHMpLm1hcCgoW293bmVyLGFwcHJvdmFsc10pPT5bb3duZXIsey4uLmFwcHJvdmFsc31dKSl9Z2V0IGRlY2ltYWxzKCl7cmV0dXJuIHRoaXMuI2RlY2ltYWxzfW1pbnQodG8sYW1vdW50KXtpZighdGhpcy5oYXNSb2xlKG1zZy5zZW5kZXIsIk1JTlQiKSl0aHJvdyBuZXcgRXJyb3IoIm5vdCBhbGxvd2VkIik7aWYoIXRvKXRocm93IG5ldyBFcnJvcigiYWRkcmVzcyB1bmRlZmluZWQiKTtpZigoYW1vdW50PUJpZ0ludChhbW91bnQpKTw9MG4pdGhyb3cgbmV3IEVycm9yKCJhbW91bnQgbXVzdCBiZSBwb3NpdGl2ZSIpO3RoaXMuI3RvdGFsU3VwcGx5PXRoaXMuI3RvdGFsU3VwcGx5K2Ftb3VudCx0aGlzLiNpbmNyZWFzZUJhbGFuY2UodG8sYW1vdW50KX1idXJuKGZyb20sYW1vdW50KXtpZighdGhpcy5oYXNSb2xlKG1zZy5zZW5kZXIsIkJVUk4iKSl0aHJvdyBuZXcgRXJyb3IoIm5vdCBhbGxvd2VkIik7aWYoKGFtb3VudD1CaWdJbnQoYW1vdW50KSk8PTBuKXRocm93IG5ldyBFcnJvcigiYW1vdW50IG11c3QgYmUgcG9zaXRpdmUiKTt0aGlzLiN0b3RhbFN1cHBseT10aGlzLiN0b3RhbFN1cHBseS1hbW91bnQsdGhpcy4jYmVmb3JlVHJhbnNmZXIoZnJvbSxmcm9tLGFtb3VudCksdGhpcy4jZGVjcmVhc2VCYWxhbmNlKGZyb20sYW1vdW50KX0jYmVmb3JlVHJhbnNmZXIoZnJvbSx0byxhbW91bnQpe2lmKCFmcm9tKXRocm93IG5ldyBFcnJvcigiYWRkcmVzcyB1bmRlZmluZWQiKTtpZighdG8pdGhyb3cgbmV3IEVycm9yKCJhZGRyZXNzIHVuZGVmaW5lZCIpO2lmKGFtb3VudDw9MG4pdGhyb3cgbmV3IEVycm9yKCJhbW91bnQgbXVzdCBiZSBwb3NpdGl2ZSIpO2lmKCF0aGlzLiNiYWxhbmNlc1tmcm9tXXx8dGhpcy4jYmFsYW5jZXNbZnJvbV08YW1vdW50KXRocm93IG5ldyBFcnJvcigiYW1vdW50IGV4Y2VlZHMgYmFsYW5jZSIpfSN1cGRhdGVIb2xkZXJzKGFkZHJlc3MscHJldmlvdXNCYWxhbmNlKXswbj09PXRoaXMuI2JhbGFuY2VzW2FkZHJlc3NdP3RoaXMuI2hvbGRlcnMtPTFuOjBuIT09dGhpcy4jYmFsYW5jZXNbYWRkcmVzc10mJjBuPT09cHJldmlvdXNCYWxhbmNlJiYodGhpcy4jaG9sZGVycys9MW4pfSNpbmNyZWFzZUJhbGFuY2UoYWRkcmVzcyxhbW91bnQpe3RoaXMuI2JhbGFuY2VzW2FkZHJlc3NdfHwodGhpcy4jYmFsYW5jZXNbYWRkcmVzc109MG4pO2NvbnN0IHByZXZpb3VzQmFsYW5jZT10aGlzLiNiYWxhbmNlc1thZGRyZXNzXTt0aGlzLiNiYWxhbmNlc1thZGRyZXNzXT10aGlzLiNiYWxhbmNlc1thZGRyZXNzXSthbW91bnQsdGhpcy4jdXBkYXRlSG9sZGVycyhhZGRyZXNzLHByZXZpb3VzQmFsYW5jZSl9I2RlY3JlYXNlQmFsYW5jZShhZGRyZXNzLGFtb3VudCl7Y29uc3QgcHJldmlvdXNCYWxhbmNlPXRoaXMuI2JhbGFuY2VzW2FkZHJlc3NdO3RoaXMuI2JhbGFuY2VzW2FkZHJlc3NdPXRoaXMuI2JhbGFuY2VzW2FkZHJlc3NdLWFtb3VudCx0aGlzLiN1cGRhdGVIb2xkZXJzKGFkZHJlc3MscHJldmlvdXNCYWxhbmNlKX1iYWxhbmNlKCl7cmV0dXJuIHRoaXMuI2JhbGFuY2VzW21zZy5zZW5kZXJdPz8wbn1iYWxhbmNlT2YoYWRkcmVzcyl7cmV0dXJuIHRoaXMuI2JhbGFuY2VzW2FkZHJlc3NdPz8wbn1zZXRBcHByb3ZhbChvcGVyYXRvcixhbW91bnQpe3JldHVybiB0aGlzLmFwcHJvdmUob3BlcmF0b3IsYW1vdW50KX1hcHByb3ZlKG9wZXJhdG9yLGFtb3VudCl7Y29uc3Qgb3duZXI9bXNnLnNlbmRlcjtpZighb3BlcmF0b3IpdGhyb3cgbmV3IEVycm9yKCJvcGVyYXRvciB1bmRlZmluZWQiKTtpZigoYW1vdW50PUJpZ0ludChhbW91bnQpKTwwbil0aHJvdyBuZXcgRXJyb3IoImFwcHJvdmFsIGFtb3VudCBtdXN0IGJlIHBvc2l0aXZlIik7dGhpcy4jYXBwcm92YWxzW293bmVyXXx8KHRoaXMuI2FwcHJvdmFsc1tvd25lcl09e30pLHRoaXMuI2FwcHJvdmFsc1tvd25lcl1bb3BlcmF0b3JdPWFtb3VudH1hcHByb3ZlZChvd25lcixvcGVyYXRvcixhbW91bnQpe3JldHVybih0aGlzLiNhcHByb3ZhbHNbb3duZXJdPy5bb3BlcmF0b3JdPz8wbik9PT1CaWdJbnQoYW1vdW50KX1hbGxvd2FuY2Uob3duZXIsb3BlcmF0b3Ipe3JldHVybiB0aGlzLiNhcHByb3ZhbHNbb3duZXJdPy5bb3BlcmF0b3JdPz8wbn0jdHJhbnNmZXIoZnJvbSx0byxhbW91bnQpe2Ftb3VudD1CaWdJbnQoYW1vdW50KSx0aGlzLiNiZWZvcmVUcmFuc2Zlcihmcm9tLHRvLGFtb3VudCksdGhpcy4jZGVjcmVhc2VCYWxhbmNlKGZyb20sYW1vdW50KSx0aGlzLiNpbmNyZWFzZUJhbGFuY2UodG8sYW1vdW50KX10cmFuc2Zlcih0byxhbW91bnQpe3RoaXMuI3RyYW5zZmVyKG1zZy5zZW5kZXIsdG8sYW1vdW50KX10cmFuc2ZlckZyb20oZnJvbSx0byxhbW91bnQpe2Ftb3VudD1CaWdJbnQoYW1vdW50KTtjb25zdCBvcGVyYXRvcj1tc2cuc2VuZGVyLGFsbG93YW5jZT10aGlzLmFsbG93YW5jZShmcm9tLG9wZXJhdG9yKTtpZihhbGxvd2FuY2U8YW1vdW50KXRocm93IG5ldyBFcnJvcigiYW1vdW50IGV4Y2VlZHMgYWxsb3dhbmNlIik7dGhpcy4jdHJhbnNmZXIoZnJvbSx0byxhbW91bnQpLHRoaXMuI2FwcHJvdmFsc1tmcm9tXVtvcGVyYXRvcl09YWxsb3dhbmNlLWFtb3VudH19Y29uc3QgTU9ORVRBUllfUE9MSUNZX0FVVEhPUklUWT0ibGVvZmNvaW46cHJvdG9jb2w6bW9uZXRhcnktcG9saWN5OnYxIjtjbGFzcyBMZW9mY29pbiBleHRlbmRzIFRva2VueyN0YXJnZXRTdXBwbHk7I2luaXRpYWxTdXBwbHk7Y29uc3RydWN0b3IodGFyZ2V0U3VwcGx5LGluaXRpYWxTdXBwbHlPclN0YXRlLGFsbG9jYXRpb25zPVtdLHJlc3RvcmVkU3RhdGUpe2NvbnN0IGxlZ2FjeVN0YXRlPWluaXRpYWxTdXBwbHlPclN0YXRlJiYib2JqZWN0Ij09dHlwZW9mIGluaXRpYWxTdXBwbHlPclN0YXRlJiYhQXJyYXkuaXNBcnJheShpbml0aWFsU3VwcGx5T3JTdGF0ZSk/aW5pdGlhbFN1cHBseU9yU3RhdGU6dm9pZCAwLHN0YXRlPXJlc3RvcmVkU3RhdGV8fGxlZ2FjeVN0YXRlLGluaXRpYWxTdXBwbHk9c3RhdGU/QmlnSW50KHN0YXRlLmluaXRpYWxTdXBwbHk/P3N0YXRlLnRvdGFsU3VwcGx5KTpCaWdJbnQoaW5pdGlhbFN1cHBseU9yU3RhdGUpO2lmKHN1cGVyKCJMZW9mY29pbiIsIkxGQyIsMTgsc3RhdGV8fCgoaW5pdGlhbFN1cHBseSxhbGxvY2F0aW9ucyk9PntpZigoaW5pdGlhbFN1cHBseT1CaWdJbnQoaW5pdGlhbFN1cHBseSkpPD0wbil0aHJvdyBuZXcgRXJyb3IoImluaXRpYWwgc3VwcGx5IG11c3QgYmUgcG9zaXRpdmUiKTtpZighQXJyYXkuaXNBcnJheShhbGxvY2F0aW9ucyl8fDA9PT1hbGxvY2F0aW9ucy5sZW5ndGgpdGhyb3cgbmV3IEVycm9yKCJnZW5lc2lzIGFsbG9jYXRpb25zIGFyZSByZXF1aXJlZCIpO2NvbnN0IGJhbGFuY2VzPXt9O2xldCBhbGxvY2F0ZWQ9MG47Zm9yKGNvbnN0IGFsbG9jYXRpb24gb2ZbLi4uYWxsb2NhdGlvbnNdLnNvcnQoKGxlZnQscmlnaHQpPT5sZWZ0LmFkZHJlc3MubG9jYWxlQ29tcGFyZShyaWdodC5hZGRyZXNzKSkpe2lmKCFhbGxvY2F0aW9uLmFkZHJlc3N8fHZvaWQgMCE9PWJhbGFuY2VzW2FsbG9jYXRpb24uYWRkcmVzc10pdGhyb3cgbmV3IEVycm9yKCJpbnZhbGlkIG9yIGR1cGxpY2F0ZSBnZW5lc2lzIGFkZHJlc3MiKTtjb25zdCBhbW91bnQ9QmlnSW50KGFsbG9jYXRpb24uYW1vdW50KTtpZihhbW91bnQ8PTBuKXRocm93IG5ldyBFcnJvcigiZ2VuZXNpcyBhbGxvY2F0aW9uIG11c3QgYmUgcG9zaXRpdmUiKTtiYWxhbmNlc1thbGxvY2F0aW9uLmFkZHJlc3NdPWFtb3VudCxhbGxvY2F0ZWQrPWFtb3VudH1pZihhbGxvY2F0ZWQhPT1pbml0aWFsU3VwcGx5KXRocm93IG5ldyBFcnJvcihgZ2VuZXNpcyBhbGxvY2F0aW9ucyBtdXN0IGVxdWFsIGluaXRpYWwgc3VwcGx5OiBleHBlY3RlZCAke2luaXRpYWxTdXBwbHl9LCBnb3QgJHthbGxvY2F0ZWR9YCk7cmV0dXJue2NyZWF0b3I6bXNnLnNlbmRlcixjcmVhdGVkQXQ6QmlnSW50KERhdGUubm93KCkpLHJvbGVzOntPV05FUjpbbXNnLnNlbmRlcl0sTUlOVDpbImxlb2Zjb2luOnByb3RvY29sOm1vbmV0YXJ5LXBvbGljeTp2MSJdLEJVUk46WyJsZW9mY29pbjpwcm90b2NvbDptb25ldGFyeS1wb2xpY3k6djEiXX0saG9sZGVyczpCaWdJbnQoT2JqZWN0LmtleXMoYmFsYW5jZXMpLmxlbmd0aCksYmFsYW5jZXM6YmFsYW5jZXMsYXBwcm92YWxzOnt9LHRvdGFsU3VwcGx5OmluaXRpYWxTdXBwbHl9fSkoaW5pdGlhbFN1cHBseSxhbGxvY2F0aW9ucykpLHRoaXMuI3RhcmdldFN1cHBseT1zdGF0ZT9CaWdJbnQoc3RhdGUudGFyZ2V0U3VwcGx5KTpCaWdJbnQodGFyZ2V0U3VwcGx5KSx0aGlzLiNpbml0aWFsU3VwcGx5PWluaXRpYWxTdXBwbHksdGhpcy4jdGFyZ2V0U3VwcGx5PD0wbil0aHJvdyBuZXcgRXJyb3IoInRhcmdldCBzdXBwbHkgbXVzdCBiZSBwb3NpdGl2ZSIpO2lmKHRoaXMuI2luaXRpYWxTdXBwbHk8PTBufHx0aGlzLiNpbml0aWFsU3VwcGx5PnRoaXMuI3RhcmdldFN1cHBseSl0aHJvdyBuZXcgRXJyb3IoImluaXRpYWwgc3VwcGx5IG11c3QgYmUgcG9zaXRpdmUgYW5kIG5vdCBleGNlZWQgdGFyZ2V0IHN1cHBseSIpfWdldCB0YXJnZXRTdXBwbHkoKXtyZXR1cm4gdGhpcy4jdGFyZ2V0U3VwcGx5fWdldCBpbml0aWFsU3VwcGx5KCl7cmV0dXJuIHRoaXMuI2luaXRpYWxTdXBwbHl9Z2V0IG5hbWUoKXtyZXR1cm4iTGVvZmNvaW4ifWdldCBzeW1ib2woKXtyZXR1cm4iTEZDIn1nZXQgZGVjaW1hbHMoKXtyZXR1cm4gMTh9Z2V0IHN0YXRlKCl7cmV0dXJuey4uLnN1cGVyLnN0YXRlLGluaXRpYWxTdXBwbHk6dGhpcy4jaW5pdGlhbFN1cHBseSx0YXJnZXRTdXBwbHk6dGhpcy4jdGFyZ2V0U3VwcGx5fX1ncmFudFJvbGUoYWRkcmVzcyxyb2xlKXtpZigiTUlOVCI9PT1yb2xlfHwiQlVSTiI9PT1yb2xlKXRocm93IG5ldyBFcnJvcigicHJvdG9jb2wgbW9uZXRhcnkgcm9sZXMgYXJlIGltbXV0YWJsZSIpO3JldHVybiBzdXBlci5ncmFudFJvbGUoYWRkcmVzcyxyb2xlKX1yZXZva2VSb2xlKGFkZHJlc3Mscm9sZSl7aWYoIk1JTlQiPT09cm9sZXx8IkJVUk4iPT09cm9sZSl0aHJvdyBuZXcgRXJyb3IoInByb3RvY29sIG1vbmV0YXJ5IHJvbGVzIGFyZSBpbW11dGFibGUiKTtyZXR1cm4gc3VwZXIucmV2b2tlUm9sZShhZGRyZXNzLHJvbGUpfW1pbnQodG8sYW1vdW50KXtpZigibGVvZmNvaW46cHJvdG9jb2w6bW9uZXRhcnktcG9saWN5OnYxIiE9PW1zZy5zZW5kZXIpdGhyb3cgbmV3IEVycm9yKCJvbmx5IHRoZSBtb25ldGFyeSBwcm90b2NvbCBtYXkgbWludCIpO2lmKChhbW91bnQ9QmlnSW50KGFtb3VudCkpPD0wbil0aHJvdyBuZXcgRXJyb3IoIm1pbnQgYW1vdW50IG11c3QgYmUgcG9zaXRpdmUiKTtpZih0aGlzLnRvdGFsU3VwcGx5K2Ftb3VudD50aGlzLiN0YXJnZXRTdXBwbHkpdGhyb3cgbmV3IEVycm9yKCJtaW50IGV4Y2VlZHMgdGFyZ2V0IHN1cHBseSIpO3JldHVybiBzdXBlci5taW50KHRvLGFtb3VudCl9YnVybihmcm9tLGFtb3VudCl7aWYoImxlb2Zjb2luOnByb3RvY29sOm1vbmV0YXJ5LXBvbGljeTp2MSIhPT1tc2cuc2VuZGVyKXRocm93IG5ldyBFcnJvcigib25seSB0aGUgbW9uZXRhcnkgcHJvdG9jb2wgbWF5IGJ1cm4iKTtpZigoYW1vdW50PUJpZ0ludChhbW91bnQpKTw9MG4pdGhyb3cgbmV3IEVycm9yKCJidXJuIGFtb3VudCBtdXN0IGJlIHBvc2l0aXZlIik7aWYodGhpcy5iYWxhbmNlT2YoZnJvbSk8YW1vdW50KXRocm93IG5ldyBFcnJvcigiYW1vdW50IGV4Y2VlZHMgYmFsYW5jZSIpO3JldHVybiBzdXBlci5idXJuKGZyb20sYW1vdW50KX19CgpyZXR1cm4gTGVvZmNvaW4JAwcHMTAwMDAwMAcHMTAwMDAwMAkFCgIHYWRkcmVzcwdLbGZjMzhBVkRORHJYcXhiSkxwR1VuRHZ4Q3Z0UmlXYnBOQzdNZ2dUSjNiODc0dGI5NGdwUUV0QWdIVzlMc1lINnhyR2RRM1hkTHZHBmFtb3VudAcGOTk2MDAwCgIHYWRkcmVzcwdLbGZjM0czaG9MRDJmcFF0Qko3NlRXRzdocDdHMzZRY0c4M2lKMzhLeGtNNVRxQXRrdGNteldwZTZtYjJ4VzhWZHB6aUxNWnc1enhVBmFtb3VudAcEMTAwMAoCB2FkZHJlc3MHS2xmYzNUTEdXWDRHUExrV1h6UFVIMXVjcUp0WURTWnhFQjZFQjJpQTVaVEpwMVZGNUZvS3Y3SnZyc216ckNaeXVaUTJqUmM4WWJmZwZhbW91bnQHBDEwMDAKAgdhZGRyZXNzB0tsZmMzck5QelA3VUVGS1pKNkROY2lEaHVxYWRVNkFvZXVzdnF4SmtjN1dvMnJYV20xTjJwUVJDQUZIeXo5UHZjeml5clFmVU56Z2kGYW1vdW50BwQxMDAwCgIHYWRkcmVzcwdLbGZjM3lqODdKWUNOcU16dnBBczZEZmUzNlgzZTRadUxqVXhZeWk5ZDg0ZTQyZXl4TmJrWVI2SHlGWGpKU2E4TUJtam9OejNRSmZyBmFtb3VudAcEMTAwMAp2YWxpZGF0b3JzCMkj7caNA0xGQwEJAwdLbGZjM3JOUHpQN1VFRktaSjZETmNpRGh1cWFkVTZBb2V1c3ZxeEprYzdXbzJyWFdtMU4ycFFSQ0FGSHl6OVB2Y3ppeXJRZlVOemdpCM4hY2xhc3MgTWV0YXsjY3JlYXRvcjsjY3JlYXRlZEF0O2NvbnN0cnVjdG9yKHN0YXRlKXtzdGF0ZT8odGhpcy4jY3JlYXRvcj1zdGF0ZS5jcmVhdG9yLHRoaXMuI2NyZWF0ZWRBdD1zdGF0ZS5jcmVhdGVkQXQpOih0aGlzLiNjcmVhdG9yPW1zZy5zZW5kZXIsdGhpcy4jY3JlYXRlZEF0PUJpZ0ludChEYXRlLm5vdygpKSl9Z2V0IHN0YXRlKCl7cmV0dXJue2NyZWF0b3I6dGhpcy4jY3JlYXRvcixjcmVhdGVkQXQ6dGhpcy4jY3JlYXRlZEF0fX1nZXQgY3JlYXRvcigpe3JldHVybiB0aGlzLiNjcmVhdG9yfWdldCBjcmVhdGVkQXQoKXtyZXR1cm4gdGhpcy4jY3JlYXRlZEF0fX1jbGFzcyBSb2xlcyBleHRlbmRzIE1ldGF7I3JvbGVzPXtPV05FUjpbXSxNSU5UOltdLEJVUk46W119O2NvbnN0cnVjdG9yKHN0YXRlKXtpZihzdXBlcihzdGF0ZSksc3RhdGU/LnJvbGVzKXtpZighKHN0YXRlLnJvbGVzIGluc3RhbmNlb2YgT2JqZWN0KSl0aHJvdyBuZXcgVHlwZUVycm9yKCJleHBlY3RlZCByb2xlcyB0byBiZSBhbiBvYmplY3QiKTt0aGlzLiNyb2xlcz17Li4uc3RhdGUucm9sZXN9fWVsc2UgdGhpcy4jZ3JhbnRSb2xlKG1zZy5zZW5kZXIsIk9XTkVSIil9Z2V0IHN0YXRlKCl7cmV0dXJuey4uLnN1cGVyLnN0YXRlLHJvbGVzOnRoaXMucm9sZXN9fWdldCByb2xlcygpe3JldHVybnsuLi50aGlzLiNyb2xlc319aGFzUm9sZShhZGRyZXNzLHJvbGUpe3JldHVybiEhdGhpcy4jcm9sZXNbcm9sZV0mJnRoaXMuI3JvbGVzW3JvbGVdLmluY2x1ZGVzKGFkZHJlc3MpfSNncmFudFJvbGUoYWRkcmVzcyxyb2xlKXtpZih0aGlzLmhhc1JvbGUoYWRkcmVzcyxyb2xlKSl0aHJvdyBuZXcgRXJyb3IoYCR7cm9sZX0gcm9sZSBhbHJlYWR5IGdyYW50ZWQgZm9yICR7YWRkcmVzc31gKTt0aGlzLiNyb2xlc1tyb2xlXS5wdXNoKGFkZHJlc3MpfSNyZXZva2VSb2xlKGFkZHJlc3Mscm9sZSl7aWYoIXRoaXMuaGFzUm9sZShhZGRyZXNzLHJvbGUpKXRocm93IG5ldyBFcnJvcihgJHtyb2xlfSByb2xlIGFscmVhZHkgcmV2b2tlZCBmb3IgJHthZGRyZXNzfWApO2lmKCJPV05FUiI9PT1yb2xlJiYxPT09dGhpcy4jcm9sZXNbcm9sZV0ubGVuZ3RoKXRocm93IG5ldyBFcnJvcigiYXRsZWFzdCBvbmUgb3duZXIgaXMgbmVlZGVkISIpO3RoaXMuI3JvbGVzW3JvbGVdLnNwbGljZSh0aGlzLiNyb2xlc1tyb2xlXS5pbmRleE9mKGFkZHJlc3MpKX1ncmFudFJvbGUoYWRkcmVzcyxyb2xlKXtpZighdGhpcy5oYXNSb2xlKGFkZHJlc3MsIk9XTkVSIikpdGhyb3cgbmV3IEVycm9yKCJOb3QgYWxsb3dlZCIpO3RoaXMuI2dyYW50Um9sZShhZGRyZXNzLHJvbGUpfXJldm9rZVJvbGUoYWRkcmVzcyxyb2xlKXtpZighdGhpcy5oYXNSb2xlKGFkZHJlc3MsIk9XTkVSIikpdGhyb3cgbmV3IEVycm9yKCJOb3QgYWxsb3dlZCIpO3RoaXMuI3Jldm9rZVJvbGUoYWRkcmVzcyxyb2xlKX19Y2xhc3MgVmFsaWRhdG9ycyBleHRlbmRzIFJvbGVzeyNuYW1lPSJMZW9mY29pblZhbGlkYXRvcnMiOyN2YWxpZGF0b3JzPVtdOyNjdXJyZW50VmFsaWRhdG9yOyNjdXJyZW5jeTsjbWluaW11bUJhbGFuY2U9QmlnSW50KDVlNCk7I2JhbGFuY2VzPXt9OyN2YWxpZGF0b3JIaXN0b3J5PXt9O2dldCBzdGF0ZSgpe3JldHVybnsuLi5zdXBlci5zdGF0ZSxiYWxhbmNlczp0aGlzLiNiYWxhbmNlcyxtaW5pbXVtQmFsYW5jZTp0aGlzLiNtaW5pbXVtQmFsYW5jZSxjdXJyZW5jeTp0aGlzLiNjdXJyZW5jeSx2YWxpZGF0b3JzOnRoaXMuI3ZhbGlkYXRvcnMsY3VycmVudFZhbGlkYXRvcjp0aGlzLiNjdXJyZW50VmFsaWRhdG9yLHZhbGlkYXRvckhpc3Rvcnk6dGhpcy4jdmFsaWRhdG9ySGlzdG9yeX19Y29uc3RydWN0b3IodG9rZW5BZGRyZXNzLHN0YXRlKXtzdXBlcihzdGF0ZSksc3RhdGU/KHRoaXMuI21pbmltdW1CYWxhbmNlPUJpZ0ludChzdGF0ZS5taW5pbXVtQmFsYW5jZSksdGhpcy4jY3VycmVuY3k9c3RhdGUuY3VycmVuY3ksdGhpcy4jdmFsaWRhdG9ycz1zdGF0ZS52YWxpZGF0b3JzLHRoaXMuI2JhbGFuY2VzPXN0YXRlLmJhbGFuY2VzLHRoaXMuI2N1cnJlbnRWYWxpZGF0b3I9c3RhdGUuY3VycmVudFZhbGlkYXRvcix0aGlzLiN2YWxpZGF0b3JIaXN0b3J5PXN0YXRlLnZhbGlkYXRvckhpc3Rvcnl8fHt9KToodGhpcy4jY3VycmVuY3k9dG9rZW5BZGRyZXNzLHRoaXMuI3ZhbGlkYXRvcnMucHVzaChtc2cuc2VuZGVyKSx0aGlzLiNjdXJyZW50VmFsaWRhdG9yPW1zZy5zZW5kZXIsdGhpcy4jdmFsaWRhdG9ySGlzdG9yeVswXT1bbXNnLnNlbmRlcl0pfWdldCBjdXJyZW50VmFsaWRhdG9yKCl7cmV0dXJuIHRoaXMuI2N1cnJlbnRWYWxpZGF0b3J9Z2V0IG5hbWUoKXtyZXR1cm4gdGhpcy4jbmFtZX1nZXQgY3VycmVuY3koKXtyZXR1cm4gdGhpcy4jY3VycmVuY3l9Z2V0IHZhbGlkYXRvcnMoKXtyZXR1cm4gdGhpcy4jdmFsaWRhdG9yc31nZXQgdG90YWxWYWxpZGF0b3JzKCl7cmV0dXJuIHRoaXMuI3ZhbGlkYXRvcnMubGVuZ3RofWdldCBtaW5pbXVtQmFsYW5jZSgpe3JldHVybiB0aGlzLiNtaW5pbXVtQmFsYW5jZX1jaGFuZ2VDdXJyZW5jeShjdXJyZW5jeSl7aWYoIXRoaXMuaGFzUm9sZShtc2cuc2VuZGVyLCJPV05FUiIpKXRocm93IG5ldyBFcnJvcigibm90IGFuIG93bmVyIik7dGhpcy4jY3VycmVuY3k9Y3VycmVuY3l9aGFzKHZhbGlkYXRvcil7cmV0dXJuIHRoaXMuI3ZhbGlkYXRvcnMuaW5jbHVkZXModmFsaWRhdG9yKX0jaXNBbGxvd2VkKGFkZHJlc3Mpe2lmKG1zZy5zZW5kZXIhPT1hZGRyZXNzJiYhdGhpcy5oYXNSb2xlKG1zZy5zZW5kZXIsIk9XTkVSIikpdGhyb3cgbmV3IEVycm9yKCJzZW5kZXIgaXMgbm90IHRoZSB2YWxpZGF0b3Igb3Igb3duZXIiKTtyZXR1cm4hMH12YWxpZGF0b3JzQnlIZWlnaHQoaGVpZ2h0KXtyZXR1cm4gdGhpcy4jdmFsaWRhdG9ySGlzdG9yeVtoZWlnaHRdP3RoaXMuI3ZhbGlkYXRvckhpc3RvcnlbaGVpZ2h0XTp0aGlzLiN2YWxpZGF0b3JzfXJlY29yZFZhbGlkYXRvclNuYXBzaG90KGhlaWdodCl7dGhpcy4jdmFsaWRhdG9ySGlzdG9yeVtoZWlnaHRdPVsuLi50aGlzLiN2YWxpZGF0b3JzXX1hc3luYyBhZGRWYWxpZGF0b3IodmFsaWRhdG9yKXtpZih0aGlzLiNpc0FsbG93ZWQodmFsaWRhdG9yKSx0aGlzLmhhcyh2YWxpZGF0b3IpKXRocm93IG5ldyBFcnJvcigidmFsaWRhdG9yIGFscmVhZHkgZXhpc3RzIik7Y29uc3QgYmFsYW5jZT1hd2FpdCBtc2cuc3RhdGljQ2FsbCh0aGlzLmN1cnJlbmN5LCJiYWxhbmNlT2YiLFt2YWxpZGF0b3JdKTtpZih0aGlzLm1pbmltdW1CYWxhbmNlPmJhbGFuY2UpdGhyb3cgbmV3IEVycm9yKGBiYWxhbmNlIHRvIGxvdyEgZ290OiAke2JhbGFuY2V9IG5lZWQ6ICR7dGhpcy4jbWluaW11bUJhbGFuY2V9YCk7YXdhaXQgbXNnLmNhbGwodGhpcy5jdXJyZW5jeSwidHJhbnNmZXJGcm9tIixbdmFsaWRhdG9yLG1zZy5jb250cmFjdCx0aGlzLiNtaW5pbXVtQmFsYW5jZV0pLHRoaXMuI2JhbGFuY2VzW3ZhbGlkYXRvcl09dGhpcy4jbWluaW11bUJhbGFuY2UsdGhpcy4jdmFsaWRhdG9ycy5wdXNoKHZhbGlkYXRvcil9YXN5bmMgcmVtb3ZlVmFsaWRhdG9yKHZhbGlkYXRvcil7aWYodGhpcy4jaXNBbGxvd2VkKHZhbGlkYXRvciksIXRoaXMuaGFzKHZhbGlkYXRvcikpdGhyb3cgbmV3IEVycm9yKCJ2YWxpZGF0b3Igbm90IGZvdW5kIik7YXdhaXQgbXNnLmNhbGwodGhpcy5jdXJyZW5jeSwidHJhbnNmZXIiLFt2YWxpZGF0b3IsdGhpcy4jbWluaW11bUJhbGFuY2VdKSxkZWxldGUgdGhpcy4jYmFsYW5jZXNbdmFsaWRhdG9yXSx0aGlzLiN2YWxpZGF0b3JzLnNwbGljZSh0aGlzLiN2YWxpZGF0b3JzLmluZGV4T2YodmFsaWRhdG9yKSwxKX1zaHVmZmxlVmFsaWRhdG9yKCl7Y29uc3QgdmFsaWRhdG9ycz1bLi4ubmV3IFNldCh0aGlzLiN2YWxpZGF0b3JzKV0uc29ydCgpO2lmKDA9PT12YWxpZGF0b3JzLmxlbmd0aClyZXR1cm47Y29uc3Qgc2VlZD1gJHtzdGF0ZS5sYXN0QmxvY2s/Lmhhc2g/PyIweDAifToke3N0YXRlLmxhc3RCbG9jaz8uaW5kZXg/Py0xfWA7bGV0IHZhbHVlPTBuO2Zvcihjb25zdCBjaGFyYWN0ZXIgb2Ygc2VlZCl2YWx1ZT0oMzFuKnZhbHVlK0JpZ0ludChjaGFyYWN0ZXIuY2hhckNvZGVBdCgwKSkpJTQyOTQ5NjcyOTFuO2xldCBpbmRleD1OdW1iZXIodmFsdWUlQmlnSW50KHZhbGlkYXRvcnMubGVuZ3RoKSk7dmFsaWRhdG9ycy5sZW5ndGg+MSYmdmFsaWRhdG9yc1tpbmRleF09PT10aGlzLiNjdXJyZW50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LB+NDekVogyId3HpIm3rd1MaGF3Vrc6LPZZXOlB5S0tlASP3PmBfuGMtNNtrMmPfqeAl+V09ZFCVYULEcCbt/u8btpIXaZjmRcVBzR56T3vL4mBurLP9Uv/JFUUo6KtlgJKTAMv2YmSqoUbocd/AWSZ5Dq8tmczkd5BboQvIkgl7OmgUCwkRTbMXQtoQveoW6k8jQdXS/JXypIXwjHI1L2MC496ZSjFysfY8ZhqLoF3n/0B+6NuhQ1biDoCYaqLgp7mMKZmjLFGJpk7lC8+ztgokWksvKzY3B48Ayq83ktif+jBuWBGoFmMg76iNH5Oa+RHwiek3b6D5bfHWoBw1fyP/BeXdjo3nQ5EsNuZdWgrfJioBMVTStLDsqqXCl01b3zrtnCSsVSfbBqnGCS5KYpf1Uh7UGvuLRM35Il9xR8HzHYtpIVq58ZP/sPMXnIU+jDJ27Raln5VzKR8WN90lyHHe9I1GVO2J/YjRtuFg38mudYva4s1ZL9bmymsa9RKH2Kt0EdUhGAtedNSaup5QZAMSDUY38eshy3LEgQsSCk9Pe5C5X3aJg9FmX+UInEzpJOaszlfXS3Vpq914Hpe0Z9q/Dz54z0mhub9zj/ynnsxmbgrOrIwnPCfaMmEEiv2oEFLTDiwYdqpncj6Uy/v3lJ+O2OteC6cjetswO7L6McS3KH/uZfml4RL32Msv/7zE6eCgrJ5tYOuMOyqTy6BXTviXbWdLwMUskwdJFR6wuU3YA5tVMjc0LL+S8m423EkdL1DxKwF9tSLw0gNRuUoqSPwRQGOaQOoqLHeevlsqAmMYe6xmIh4xN63yhWfK4m1XEDu9UtoR6lO560BZQKBldkzl56EcafRb02OaJfjELZmcNTnlM2bkzUpvrtJvgNtIRxJlRMwYYLdIwlaKJQIZI9+Wo8X8PoisYV4A3veCkpeeDXgpo519TPJ280sp3aIDi0snlJuP6HLlVZdQVihNpuPE+eLBJ2mDlmVClvJH6eCKI9LgCXh2lBefjufqNp02qCFqMF7YK1OC6nI/tVl/76DiIkUZkSognBI4ImNWB68HIxWVVgYcGHUsbk4BljdYHMqz7D2ja5P2TMCP+bYtJUYO+w+bkWgeMoBTZB25Eeq7eYdr2vrXiu5r+wZTjbpmWo6veTTtBCsx7xQW2ZnK59Alodv3D8MDoazS3X/CXX7kqZZIkHXCdHbLirIrXXfQbGpx7H0khxYekYDpeAduZXR3b3JrBxdsZW9mY29pbjpwcS1yZXNlYXJjaC1oMwdwcm9maWxlB0JsZW9mY29pbjpyZXNlYXJjaDpwcS1oMzpzaGEzLTUxMjphY2NvdW50LXNoYTMtMzg0Om1sLWRzYTg3LXB1cmU6djEHdmVyc2lvbgcQcmVzZWFyY2gtcHFoMy12MQ==";

const $=id=>document.getElementById(id);
let replica,link,busy=false;
const report=message=>{$('status').textContent=message;};
const controls=()=>{const connected=!!link;$('connect').disabled=busy||connected;$('sync').disabled=busy||!connected;$('disconnect').disabled=busy||!connected;$('send').disabled=busy||!connected;$('peer').disabled=busy||!connected;};
const refresh=()=>{
 const select=$('peer'),current=select.value,peers=link?.peers??[];
 const options=peers.map(id=>{const option=document.createElement('option');option.value=id;option.textContent=id.slice(0,22)+'…'+id.slice(-10);return option});
 select.replaceChildren(...options);if(peers.includes(current))select.value=current;
 $('peer-count').textContent=String(peers.length);$('own-peer').textContent=link?.peerId??'Not connected';$('balance').disabled=busy||!replica?.tip;
 $('tip').textContent=replica?.tip?String(replica.tip.index)+' · '+replica.tip.id:'No independently verified block yet';
 controls();
};
const run=async action=>{if(busy)return;busy=true;controls();try{await action();}catch(e){report(String(e.message??e));}finally{busy=false;refresh();}};
$('connect').onclick=()=>run(async()=>{
 if(!globalThis.isSecureContext||window.top!==window)throw Error('Use a trusted top-level secure origin')
 const file=$('genesis').files[0],expectedChainId=$('chain').value.trim(),star=$('star').value.trim();
 if(file&&(file.size<1||file.size>4*1024*1024))throw Error('Select the bounded canonical H3 genesis binary')
 if(!file&&expectedChainId!==publicChainId)throw Error('Custom chains require their own canonical genesis file')
 const raw=file?new Uint8Array(await file.arrayBuffer()):Uint8Array.from(atob(publicGenesisBase64),c=>c.charCodeAt(0));
 const r=await H3PeerReplica.open({genesisBytes:raw,expectedChainId,workerURL:new URL('./workers/machine-worker.js',import.meta.url)});
 try{
  const next=await openH3PeerLink({replica:r,genesisBytes:raw,expectedChainId,stars:[star],allowLoopback:star.startsWith('ws://127.0.0.1:')&&(location.hostname==='127.0.0.1'||location.hostname==='localhost')});
  replica=r;link=next;
  report('H3 peer started. Only authenticated PQ peers are visible. Sync certified records from any available peer.');
 }catch(e){r.close();throw e}
});
$('sync').onclick=()=>run(async()=>{if(!$('peer').value)throw Error('Wait for an authenticated peer');const result=await link.syncFrom($('peer').value);if(!result)throw Error('Peer has not verified genesis yet');report('Independently executed certified H3 prefix. Tip '+result.index);});
$('send').onclick=()=>run(async()=>{const f=$('transfer').files[0];if(!f||f.size<1||f.size>16384)throw Error('Select an exact signed H3 binary transfer, never a wallet profile');const result=await link.submitTo($('peer').value,new Uint8Array(await f.arrayBuffer()));report('Peer queued '+result.id+'; not durable or finalized. Verify against the certified chain.');$('transfer').value='';});
$('balance').onclick=()=>run(async()=>{const address=$('account-query').value.trim(),amount=await replica.balance(address);$('balance-result').textContent=String(amount)+' base units in independently executed state.';});
$('disconnect').onclick=()=>run(async()=>{const old=link;link=undefined;replica?.close();replica=undefined;await old?.close();report('Disconnected. Session keys and temporary replica closed.');});
const timer=setInterval(()=>{if(!busy&&link)refresh();},1000);
addEventListener('pagehide',()=>{clearInterval(timer);replica?.close();void link?.close();});
$('chain').value=publicChainId;
refresh();
report('H3 peer-to-peer research browsernode ready. This is a separate, experimental network profile; no classical fallback.');

var _polyfillNode_child_process = /*#__PURE__*/Object.freeze({
    __proto__: null
});
