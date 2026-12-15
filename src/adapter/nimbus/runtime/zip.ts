// A stored ZIP (no compression) written as a stream (R17-125): each entry's size and CRC-32 are known before its
// header, so the archive needs no data descriptor and no ZIP64 (every entry and the whole below 4 GiB).

/** One entry: its name in the archive, its size and CRC-32, and its bytes, read once when the archive is written. */
export interface ZipEntry {
    name: string;
    size: number;
    crc: number;
    bytes(): AsyncIterable<Uint8Array>;
}

const TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c >>> 0;
    }
    return table;
})();

/** CRC-32 (ISO 3309, the ZIP polynomial) of more bytes, continuing `crc`; start with 0. */
export const crc32 = (bytes: Uint8Array, crc = 0): number => {
    let c = ~crc >>> 0;
    for (let i = 0; i < bytes.length; i++) c = TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return ~c >>> 0;
};

/** An entry of bytes held in memory. */
export const bytesEntry = (name: string, bytes: Uint8Array): ZipEntry => ({
    name,
    size: bytes.byteLength,
    crc: crc32(bytes),
    bytes: async function* () {
        yield bytes;
    },
});

const LIMIT = 0xffffffff;
/** Bit 11: the name is UTF-8; set only for a name beyond ASCII, as common writers do. */
const UTF8_NAMES = 0x0800;
/** ZIP 2.0, the version of the stored method readers expect, made on Unix (mode bits in the external attributes). */
const VERSION = 20;
const MADE_BY_UNIX = 0x0300;
const encoder = new TextEncoder();

/** The MS-DOS time and date of a moment in UTC (two-second steps; 1980 is the earliest year). */
export const dosTime = (at: number): { time: number; date: number } => {
    const d = new Date(Math.max(at, Date.UTC(1980, 0, 1)));
    return {
        time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1),
        date: ((d.getUTCFullYear() - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
    };
};

const header = (size: number): [Uint8Array, DataView] => {
    const bytes = new Uint8Array(size);
    return [bytes, new DataView(bytes.buffer)];
};

/** The archive, piece by piece: local header and bytes per entry, then the central directory and its end. */
export async function* zipPieces(entries: readonly ZipEntry[], at: number): AsyncGenerator<Uint8Array> {
    const { time, date } = dosTime(at);
    const central: Uint8Array[] = [];
    let offset = 0;
    for (const entry of entries) {
        const name = encoder.encode(entry.name);
        const flags = name.every((byte) => byte < 0x80) ? 0 : UTF8_NAMES;
        if (entry.size > LIMIT || offset > LIMIT) throw new Error('the archive is larger than a ZIP without ZIP64');
        const [local, l] = header(30 + name.byteLength);
        l.setUint32(0, 0x04034b50, true);
        l.setUint16(4, VERSION, true);
        l.setUint16(6, flags, true);
        l.setUint16(8, 0, true);
        l.setUint16(10, time, true);
        l.setUint16(12, date, true);
        l.setUint32(14, entry.crc, true);
        l.setUint32(18, entry.size, true);
        l.setUint32(22, entry.size, true);
        l.setUint16(26, name.byteLength, true);
        l.setUint16(28, 0, true);
        local.set(name, 30);
        yield local;
        let written = 0;
        for await (const piece of entry.bytes()) {
            written += piece.byteLength;
            yield piece;
        }
        if (written !== entry.size) throw new Error(`the entry ${entry.name} changed while it was written`);
        const [record, c] = header(46 + name.byteLength);
        c.setUint32(0, 0x02014b50, true);
        c.setUint16(4, MADE_BY_UNIX | VERSION, true);
        c.setUint16(6, VERSION, true);
        c.setUint16(8, flags, true);
        c.setUint16(10, 0, true);
        c.setUint16(12, time, true);
        c.setUint16(14, date, true);
        c.setUint32(16, entry.crc, true);
        c.setUint32(20, entry.size, true);
        c.setUint32(24, entry.size, true);
        c.setUint16(28, name.byteLength, true);
        c.setUint32(38, 0o100644 * 0x10000, true);
        c.setUint32(42, offset, true);
        record.set(name, 46);
        central.push(record);
        offset += local.byteLength + entry.size;
    }
    let size = 0;
    for (const record of central) {
        size += record.byteLength;
        yield record;
    }
    const [end, e] = header(22);
    e.setUint32(0, 0x06054b50, true);
    e.setUint16(8, central.length, true);
    e.setUint16(10, central.length, true);
    e.setUint32(12, size, true);
    e.setUint32(16, offset, true);
    yield end;
}
