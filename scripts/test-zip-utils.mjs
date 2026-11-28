#!/usr/bin/env node
// Unit tests for zip-utils.js (shared ZIP reader/writer & bounded Deflate).
// Run:  node scripts/test-zip-utils.mjs
import assert from "node:assert/strict";
import zlib from "node:zlib";
import {
  crc32,
  readU16LE,
  readU32LE,
  findEocdOffset,
  inflateRawLimited,
  createZip,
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

console.log("OK: zip-utils.js — CRC-32, little-endian readers, EOCD scan, createZip, bounded deflate.");
process.exit(0);
