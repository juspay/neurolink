/* global queueMicrotask, atob, btoa, performance, TextEncoder, TextDecoder */
// Injected by build-browser.mjs in place of every free `process` and `Buffer`
// reference. The bundle reads `process.env` and builds `Buffer` constants while
// its modules initialise, and a browser has neither: those inits threw, the
// build's resilience patch skipped them, and what they set up (the logger, the
// built-in tool table) was left undefined. A host that has them (Node, a
// bundler's define) keeps its own.
const noop = () => undefined;

// A monotonic clock, as Node's: elapsed time read through it is not zero.
const hrtime = (previous) => {
  const now = performance.now();
  const seconds = Math.floor(now / 1000);
  const nanos = Math.floor((now % 1000) * 1e6);
  if (!previous) {
    return [seconds, nanos];
  }
  const behind = nanos < previous[1];
  return [
    seconds - previous[0] - (behind ? 1 : 0),
    nanos - previous[1] + (behind ? 1e9 : 0),
  ];
};
hrtime.bigint = () => BigInt(Math.floor(performance.now() * 1e6));

export const process =
  globalThis.process ??
  {
    env: {},
    platform: "browser",
    version: "",
    versions: {},
    argv: [],
    pid: 0,
    cwd: () => "/",
    nextTick: (fn, ...args) => queueMicrotask(() => fn(...args)),
    on: noop,
    once: noop,
    off: noop,
    emit: noop,
    removeListener: noop,
    removeAllListeners: noop,
    addListener: noop,
    prependListener: noop,
    prependOnceListener: noop,
    setMaxListeners: noop,
    getMaxListeners: () => 0,
    listeners: () => [],
    listenerCount: () => 0,
    emitWarning: noop,
    cpuUsage: () => ({ user: 0, system: 0 }),
    kill: noop,
    getuid: () => 0,
    ppid: 0,
    arch: "",
    execArgv: [],
    execPath: "",
    umask: () => 0,
    exitCode: undefined,
    exit: noop,
    uptime: () => performance.now() / 1000,
    hrtime,
    memoryUsage: () => ({ rss: 0, heapUsed: 0, heapTotal: 0 }),
    stdout: { isTTY: false, write: noop },
    stderr: { isTTY: false, write: noop },
  };

// Buffer as the bundle uses it: the constructors, encodings, statics and
// numeric accessors its source calls. One class for the whole page: it is
// installed as the global where there is none, so the entry's own fallback
// (which would be a second class, failing this one's isBuffer) stays unused.
const bytesOf = (binary) =>
  Uint8Array.from(binary, (char) => char.charCodeAt(0) & 0xff);

// Bounded chunks: spreading a large buffer into one call overflows the stack.
const binaryOf = (bytes, mask = 0xff) => {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) {
    const chunk = Array.from(bytes.subarray(at, at + 0x8000), (byte) => byte & mask);
    binary += String.fromCharCode.apply(null, chunk);
  }
  return binary;
};

// base64url spells + and / as - and _, and may drop the padding.
const base64Bytes = (text) =>
  bytesOf(atob(text.replace(/-/g, "+").replace(/_/g, "/").replace(/[^A-Za-z0-9+/]/g, "")));

// Where a byte sequence starts in another, scanning forward or backward.
const findBytes = (haystack, needle, from, backward) => {
  const last = haystack.length - needle.length;
  if (last < 0) {
    return -1;
  }
  const step = backward ? -1 : 1;
  for (let at = Math.min(Math.max(from, 0), last); at >= 0 && at <= last; at += step) {
    let matches = true;
    for (let k = 0; k < needle.length && matches; k++) {
      matches = haystack[at + k] === needle[k];
    }
    if (matches) {
      return at;
    }
  }
  return -1;
};

const dataView = (buffer) =>
  new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);

class BrowserBuffer extends Uint8Array {
  static from(value, encodingOrOffset, length) {
    if (typeof value === "string") {
      switch ((encodingOrOffset ?? "utf8").toLowerCase()) {
        case "utf8":
        case "utf-8":
          return new BrowserBuffer(new TextEncoder().encode(value));
        case "base64":
        case "base64url":
          return new BrowserBuffer(base64Bytes(value));
        case "hex":
          return new BrowserBuffer(
            (value.match(/../g) ?? []).map((pair) => parseInt(pair, 16)),
          );
        case "ascii":
        case "latin1":
        case "binary":
          return new BrowserBuffer(bytesOf(value));
        default:
          throw new TypeError(`Unknown encoding: ${encodingOrOffset}`);
      }
    }
    // A view over the given range of an ArrayBuffer, as Node gives.
    if (
      value instanceof ArrayBuffer ||
      (typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer)
    ) {
      const offset = encodingOrOffset ?? 0;
      return new BrowserBuffer(value, offset, length ?? value.byteLength - offset);
    }
    // What JSON.stringify makes of a Buffer.
    if (value !== null && value?.type === "Buffer" && Array.isArray(value.data)) {
      return new BrowserBuffer(value.data);
    }
    return new BrowserBuffer(value);
  }

  static alloc(size, fill) {
    const buffer = new BrowserBuffer(size);
    return typeof fill === "number" ? buffer.fill(fill) : buffer;
  }

  static allocUnsafe(size) {
    return new BrowserBuffer(size);
  }

  // Only this stand-in's own buffers: a plain Uint8Array has no encoding
  // `toString`, and callers that see a Buffer call it.
  static isBuffer(value) {
    return value instanceof BrowserBuffer;
  }

  static isView(value) {
    return ArrayBuffer.isView(value);
  }

  static byteLength(value) {
    return typeof value === "string"
      ? new TextEncoder().encode(value).length
      : value.byteLength;
  }

  static concat(list, totalLength) {
    const out = new BrowserBuffer(
      totalLength ?? list.reduce((sum, part) => sum + part.length, 0),
    );
    let offset = 0;
    for (const part of list) {
      if (offset >= out.length) {
        break;
      }
      const room = out.length - offset;
      out.set(part.length > room ? part.subarray(0, room) : part, offset);
      offset += part.length;
    }
    return out;
  }

  toString(encoding, start = 0, end = this.length) {
    const bytes = start === 0 && end === this.length ? this : this.subarray(start, end);
    switch ((encoding ?? "utf8").toLowerCase()) {
      case "utf8":
      case "utf-8":
        return new TextDecoder().decode(bytes);
      case "base64":
        return btoa(binaryOf(bytes));
      case "base64url":
        return btoa(binaryOf(bytes))
          .replace(/\+/g, "-")
          .replace(/\//g, "_")
          .replace(/=+$/, "");
      case "hex":
        return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
      case "latin1":
      case "binary":
        return binaryOf(bytes);
      case "ascii":
        return binaryOf(bytes, 0x7f);
      default:
        throw new TypeError(`Unknown encoding: ${encoding}`);
    }
  }

  // A string or a byte sequence is searched for as bytes (the typed array's
  // own search takes a number only).
  indexOf(value, byteOffset, encoding) {
    if (typeof value === "number") {
      return super.indexOf(value, byteOffset ?? 0);
    }
    const offset = typeof byteOffset === "number" ? byteOffset : 0;
    return findBytes(
      this,
      BrowserBuffer.from(value, typeof byteOffset === "string" ? byteOffset : encoding),
      offset < 0 ? this.length + offset : offset,
      false,
    );
  }

  lastIndexOf(value, byteOffset, encoding) {
    const offset = typeof byteOffset === "number" ? byteOffset : this.length;
    if (typeof value === "number") {
      return super.lastIndexOf(value, offset);
    }
    return findBytes(
      this,
      BrowserBuffer.from(value, typeof byteOffset === "string" ? byteOffset : encoding),
      offset < 0 ? this.length + offset : offset,
      true,
    );
  }

  includes(value, byteOffset, encoding) {
    return this.indexOf(value, byteOffset, encoding) !== -1;
  }

  // Integers of 1 to 6 bytes, as readUIntLE(offset, byteLength).
  readUIntLE(offset, byteLength) {
    let value = 0;
    for (let k = byteLength - 1; k >= 0; k--) {
      value = value * 256 + this[offset + k];
    }
    return value;
  }

  readUIntBE(offset, byteLength) {
    let value = 0;
    for (let k = 0; k < byteLength; k++) {
      value = value * 256 + this[offset + k];
    }
    return value;
  }

  readIntLE(offset, byteLength) {
    const value = this.readUIntLE(offset, byteLength);
    const half = 2 ** (8 * byteLength - 1);
    return value >= half ? value - 2 * half : value;
  }

  readIntBE(offset, byteLength) {
    const value = this.readUIntBE(offset, byteLength);
    const half = 2 ** (8 * byteLength - 1);
    return value >= half ? value - 2 * half : value;
  }

  equals(other) {
    return (
      this.length === other.length && this.every((byte, at) => byte === other[at])
    );
  }

  toJSON() {
    return { type: "Buffer", data: Array.from(this) };
  }
}

// readUInt32LE, writeInt16BE and the rest, over a DataView.
for (const [name, accessor, size] of [
  ["UInt8", "Uint8", 1],
  ["Int8", "Int8", 1],
  ["UInt16", "Uint16", 2],
  ["Int16", "Int16", 2],
  ["UInt32", "Uint32", 4],
  ["Int32", "Int32", 4],
  ["Float", "Float32", 4],
  ["Double", "Float64", 8],
  ["BigInt64", "BigInt64", 8],
  ["BigUInt64", "BigUint64", 8],
]) {
  for (const [suffix, littleEndian] of size === 1
    ? [["", true]]
    : [
        ["LE", true],
        ["BE", false],
      ]) {
    BrowserBuffer.prototype[`read${name}${suffix}`] = function (offset = 0) {
      return dataView(this)[`get${accessor}`](offset, littleEndian);
    };
    BrowserBuffer.prototype[`write${name}${suffix}`] = function (value, offset = 0) {
      dataView(this)[`set${accessor}`](offset, value, littleEndian);
      return offset + size;
    };
  }
}

if (globalThis.Buffer === undefined) {
  globalThis.Buffer = BrowserBuffer;
}

export const Buffer = globalThis.Buffer;
