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

/** Returns Map<name, () => Buffer>. Entries are inflated lazily. */
export function readZip(input) {
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
    const eocd = findEocd(buf);
    let count = buf.readUInt16LE(eocd + 10);
    let offset = buf.readUInt32LE(eocd + 16);
    if (count === 0xffff || offset === 0xffffffff) throw new Error("zip: ZIP64 archives are not supported");
    const entries = new Map();
    while (count-- > 0) {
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
            if (buf.readUInt32LE(local) !== LFH) throw new Error(`zip: bad local header for ${name}`);
            const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
            const data = buf.subarray(start, start + compressed);
            if (method === 0) return Buffer.from(data);
            if (method === 8) {
                const out = inflateRawSync(data);
                if (out.length !== size) throw new Error(`zip: ${name} inflated to ${out.length} bytes, expected ${size}`);
                return out;
            }
            throw new Error(`zip: ${name} uses unsupported method ${method}`);
        });
    }
    return entries;
}
