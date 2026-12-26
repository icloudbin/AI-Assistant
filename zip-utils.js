// zip-utils.js
// Shared, dependency-free ZIP reading/writing and bounded Deflate helpers used
// by both options/options.js (history backup/restore) and sidepanel/sidepanel.js
// (ZIP attachment extraction). DOM-free and chrome-free so it is unit-testable
// in Node.

function u16le(value) {
  return new Uint8Array([value & 0xff, (value >>> 8) & 0xff]);
}

function u32le(value) {
  return new Uint8Array([
    value & 0xff,
    (value >>> 8) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 24) & 0xff,
  ]);
}

function concatBytes(...arrays) {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

let crcTable = null;
function makeCrcTable() {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
}

export function crc32(bytes) {
  if (!crcTable) crcTable = makeCrcTable();
  let crc = 0xffffffff;
  for (const b of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ b) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}

export function readU16LE(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

export function readU32LE(bytes, offset) {
  return (bytes[offset]
    | (bytes[offset + 1] << 8)
    | (bytes[offset + 2] << 16)
    | (bytes[offset + 3] << 24)) >>> 0;
}

// Scans backward from the tail for the End of Central Directory signature
// (0x06054b50), bounded by the max 64 KiB ZIP comment window. Returns -1 when absent.
export function findEocdOffset(bytes) {
  const min = Math.max(0, bytes.length - 0xffff - 22);
  for (let i = bytes.length - 22; i >= min; i--) {
    if (readU32LE(bytes, i) === 0x06054b50) return i;
  }
  return -1;
}

// Inflates a raw Deflate stream chunk by chunk and aborts as soon as output
// exceeds `maxBytes` (preventing zip-bomb memory exhaustion). Returns `null` when
// the cap is exceeded; throws if `DecompressionStream` is unavailable or the
// compressed bytes are invalid.
export async function inflateRawLimited(bytes, maxBytes, unsupportedMessage = "Deflate decompression is not supported.") {
  if (typeof DecompressionStream === "undefined") {
    throw new Error(unsupportedMessage);
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  return out;
}

// Compresses raw bytes with Deflate (deflate-raw). Used for history backups
// so large histories fit comfortably under restore size limits.
export async function deflateRaw(bytes) {
  if (typeof CompressionStream === "undefined") return null;
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  return out;
}

function buildZipBytes(preparedEntries) {
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;

  for (const { nameBytes, rawLength, payload, method, crc } of preparedEntries) {
    const localHeader = concatBytes(
      new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
      u16le(20),           // version needed to extract
      u16le(0x0800),       // UTF-8 filenames
      u16le(method),
      u16le(0),            // time
      u16le(0x0021),       // date: 1980-01-01 (0 is an invalid DOS date)
      u32le(crc),
      u32le(payload.length),
      u32le(rawLength),
      u16le(nameBytes.length),
      u16le(0),
      nameBytes,
      payload
    );
    localParts.push(localHeader);

    const centralHeader = concatBytes(
      new Uint8Array([0x50, 0x4b, 0x01, 0x02]),
      u16le(20),             // version made by
      u16le(20),             // version needed
      u16le(0x0800),         // UTF-8 filenames
      u16le(method),
      u16le(0),              // time
      u16le(0x0021),         // date: 1980-01-01
      u32le(crc),
      u32le(payload.length),
      u32le(rawLength),
      u16le(nameBytes.length),
      u16le(0),
      u16le(0),
      u16le(0),
      u16le(0),
      u32le(0),
      u32le(localOffset),
      nameBytes
    );
    centralParts.push(centralHeader);
    localOffset += localHeader.length;
  }

  const localData = concatBytes(...localParts);
  const centralData = concatBytes(...centralParts);
  const end = concatBytes(
    new Uint8Array([0x50, 0x4b, 0x05, 0x06]),
    u16le(0),
    u16le(0),
    u16le(preparedEntries.length),
    u16le(preparedEntries.length),
    u32le(centralData.length),
    u32le(localData.length),
    u16le(0)
  );

  return concatBytes(localData, centralData, end);
}

// Creates a standards-compliant ZIP archive using the "stored" method (no compression).
export function createZip(entries) {
  const encoder = new TextEncoder();
  const prepared = entries.map((entry) => {
    const nameBytes = encoder.encode(entry.name);
    const data = typeof entry.data === "string" ? encoder.encode(entry.data) : entry.data;
    return { nameBytes, rawLength: data.length, payload: data, method: 0, crc: crc32(data) };
  });
  return buildZipBytes(prepared);
}

// Creates a standards-compliant ZIP archive using Deflate (method 8) when
// CompressionStream is available and shrinks the entry, otherwise method 0.
export async function createCompressedZip(entries) {
  const encoder = new TextEncoder();
  const prepared = [];
  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const data = typeof entry.data === "string" ? encoder.encode(entry.data) : entry.data;
    const crc = crc32(data);
    let method = 0;
    let payload = data;
    const compressed = await deflateRaw(data).catch(() => null);
    if (compressed && compressed.length < data.length) {
      method = 8;
      payload = compressed;
    }
    prepared.push({ nameBytes, rawLength: data.length, payload, method, crc });
  }
  return buildZipBytes(prepared);
}
