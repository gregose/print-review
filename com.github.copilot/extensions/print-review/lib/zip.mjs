// SPDX-License-Identifier: AGPL-3.0-or-later
// Minimal read-only ZIP reader (stored and deflate entries) for 3MF files. Zero dependencies.

import { inflateRawSync } from "node:zlib";

const EOCD = 0x06054b50;
const CDH = 0x02014b50;
const LFH = 0x04034b50;

function findEocd(buf) {
    const min = Math.max(0, buf.length - 0xffff - 22);
    for (let i = buf.length - 22; i >= min; i--) {
        if (buf.readUInt32LE(i) === EOCD) return i;
    }
    throw new Error("zip: end of central directory not found");
}

/**
 * Returns Map<name, () => Buffer>. Entries are inflated lazily, and never past their declared size or
 * maxEntryBytes, so a hostile archive can't inflate without bound.
 */
export function readZip(input, { maxEntryBytes = 1024 * 1024 * 1024 } = {}) {
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
    const eocd = findEocd(buf);
    let count = buf.readUInt16LE(eocd + 10);
    let offset = buf.readUInt32LE(eocd + 16);
    if (count === 0xffff || offset === 0xffffffff) throw new Error("zip: ZIP64 archives are not supported");
    const entries = new Map();
    while (count-- > 0) {
        if (offset + 46 > eocd) throw new Error("zip: central directory runs past its end");
        if (buf.readUInt32LE(offset) !== CDH) throw new Error("zip: bad central directory header");
        const method = buf.readUInt16LE(offset + 10);
        const compressed = buf.readUInt32LE(offset + 20);
        const size = buf.readUInt32LE(offset + 24);
        const nameLen = buf.readUInt16LE(offset + 28);
        const extraLen = buf.readUInt16LE(offset + 30);
        const commentLen = buf.readUInt16LE(offset + 32);
        const local = buf.readUInt32LE(offset + 42);
        const name = buf.toString("utf8", offset + 46, offset + 46 + nameLen);
        offset += 46 + nameLen + extraLen + commentLen;
        if (compressed === 0xffffffff || local === 0xffffffff) throw new Error("zip: ZIP64 entries are not supported");
        entries.set(name, () => {
            if (local + 30 > buf.length || buf.readUInt32LE(local) !== LFH) throw new Error(`zip: bad local header for ${name}`);
            const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
            if (size > maxEntryBytes) throw new Error(`zip: ${name} is ${size} bytes, over the ${maxEntryBytes}-byte limit`);
            if (start + compressed > buf.length) throw new Error(`zip: ${name} runs past the end of the archive`);
            const data = buf.subarray(start, start + compressed);
            if (method === 0) {
                if (compressed !== size) throw new Error(`zip: stored entry ${name} has inconsistent sizes`);
                return Buffer.from(data);
            }
            if (method === 8) {
                let out;
                try {
                    out = inflateRawSync(data, { maxOutputLength: Math.max(1, size) });
                } catch (error) {
                    throw new Error(`zip: ${name} does not inflate to its declared ${size} bytes (${error.code ?? error.message})`);
                }
                if (out.length !== size) throw new Error(`zip: ${name} inflated to ${out.length} bytes, expected ${size}`);
                return out;
            }
            throw new Error(`zip: ${name} uses unsupported method ${method}`);
        });
    }
    return entries;
}
