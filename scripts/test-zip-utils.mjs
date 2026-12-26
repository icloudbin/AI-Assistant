#!/usr/bin/env node
// Unit tests for zip-utils.js (shared ZIP reader/writer & bounded Deflate).
// Run:  node scripts/test-zip-utils.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import zlib from "node:zlib";
import {
  crc32,
  readU16LE,
  readU32LE,
  findEocdOffset,
  inflateRawLimited,
  createZip,
  createCompressedZip,
} from "../zip-utils.js";

// 1. CRC-32 standard check vector ("123456789" -> 0xCBF43926).
{
  const bytes = new TextEncoder().encode("123456789");
  assert.equal(crc32(bytes), 0xcbf43926, "CRC-32 matches IEEE check vector");
}

// 2. createZip -> findEocdOffset -> central directory / local header round trip.
{
  const text = "Hello, 世界! 🎉";
  const zip = createZip([
    { name: "dir/hello.txt", data: text },
    { name: "raw.bin", data: new Uint8Array([1, 2, 3, 4]) },
  ]);
  const eocd = findEocdOffset(zip);
  assert.ok(eocd > 0, "EOCD located");
  assert.equal(readU16LE(zip, eocd + 10), 2, "entry count is 2");
  const cdOffset = readU32LE(zip, eocd + 16);
  assert.equal(readU32LE(zip, cdOffset), 0x02014b50, "central directory signature");
  const nameLen = readU16LE(zip, cdOffset + 28);
  const localOffset = readU32LE(zip, cdOffset + 42);
  assert.equal(new TextDecoder().decode(zip.slice(cdOffset + 46, cdOffset + 46 + nameLen)), "dir/hello.txt");
  assert.equal(readU32LE(zip, localOffset), 0x04034b50, "local header signature");
  const localNameLen = readU16LE(zip, localOffset + 26);
  const localExtraLen = readU16LE(zip, localOffset + 28);
  const dataSize = readU32LE(zip, cdOffset + 20);
  const dataStart = localOffset + 30 + localNameLen + localExtraLen;
  assert.equal(new TextDecoder().decode(zip.subarray(dataStart, dataStart + dataSize)), text);
  assert.equal(findEocdOffset(new Uint8Array([1, 2, 3])), -1, "non-ZIP returns -1");
}

// 3. inflateRawLimited: round trip and hard byte cap (zip-bomb guard).
{
  const payload = Buffer.from("Repeated line for deflate compression test.\n".repeat(200), "utf8");
  const compressed = new Uint8Array(zlib.deflateRawSync(payload));
  const inflated = await inflateRawLimited(compressed, payload.length);
  assert.ok(inflated instanceof Uint8Array, "within-limit deflate succeeds");
  assert.equal(Buffer.from(inflated).toString("utf8"), payload.toString("utf8"));

  const capped = await inflateRawLimited(compressed, 64);
  assert.equal(capped, null, "exceeding maxBytes returns null and cancels stream");
}

// 4. createCompressedZip compresses compressible entries (method 8) and verifies CRC-32 / size.
{
  const bigText = "Repeated history conversation line for compression test.\n".repeat(400);
  const tiny = new Uint8Array([1, 2, 3, 4]);
  const storedZip = createZip([{ name: "conversation-history.json", data: bigText }]);
  const compressedZip = await createCompressedZip([
    { name: "conversation-history.json", data: bigText },
    { name: "tiny.bin", data: tiny },
  ]);
  assert.ok(compressedZip.length < storedZip.length / 2, `compressed zip (${compressedZip.length}) should be much smaller than stored (${storedZip.length})`);
  const eocd = findEocdOffset(compressedZip);
  assert.equal(readU16LE(compressedZip, eocd + 10), 2);
  let pos = readU32LE(compressedZip, eocd + 16);
  const seen = new Map();
  for (let i = 0; i < 2; i++) {
    const method = readU16LE(compressedZip, pos + 10);
    const crc = readU32LE(compressedZip, pos + 16);
    const cSize = readU32LE(compressedZip, pos + 20);
    const uSize = readU32LE(compressedZip, pos + 24);
    const nLen = readU16LE(compressedZip, pos + 28);
    const eLen = readU16LE(compressedZip, pos + 30);
    const cmLen = readU16LE(compressedZip, pos + 32);
    const localOffset = readU32LE(compressedZip, pos + 42);
    const name = new TextDecoder().decode(compressedZip.subarray(pos + 46, pos + 46 + nLen));
    const localNameLen = readU16LE(compressedZip, localOffset + 26);
    const localExtraLen = readU16LE(compressedZip, localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const raw = compressedZip.subarray(dataStart, dataStart + cSize);
    const out = method === 8 ? await inflateRawLimited(raw, uSize) : raw;
    assert.equal(out.length, uSize);
    assert.equal(crc32(out), crc);
    seen.set(name, { method, bytes: out });
    pos += 46 + nLen + eLen + cmLen;
  }
  assert.equal(seen.get("conversation-history.json").method, 8);
  assert.equal(new TextDecoder().decode(seen.get("conversation-history.json").bytes), bigText);
  assert.equal(seen.get("tiny.bin").method, 0);
  assert.deepEqual([...seen.get("tiny.bin").bytes], [...tiny]);
}

// 5. options.js backup uses createCompressedZip and validates CRC-32 + local/central metadata.
{
  const optionsSrc = fs.readFileSync(new URL("../options/options.js", import.meta.url), "utf8");
  assert.match(optionsSrc, /createCompressedZip\(entries\)/, "options.js uses Deflate compression for backups");
  assert.match(optionsSrc, /crc32\(data\)\s*!==\s*expectedCrc/, "options.js verifies decompressed CRC-32");
  assert.match(optionsSrc, /localMetadataMismatch/, "options.js verifies local/central ZIP header consistency");
  assert.match(optionsSrc, /centralEnd\s*>\s*eocd/, "options.js bounds Central Directory before EOCD");
}

console.log("OK: zip-utils.js — CRC-32, little-endian readers, EOCD scan, createZip, createCompressedZip, bounded deflate.");
process.exit(0);
