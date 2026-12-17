// Test-only: crafts ZIP files with deliberately wrong or hostile fields. Never imported by app code.
import { crc32, deflateRaw } from './zip';

export interface RawEntry {
  name: string;
  data?: Uint8Array;
  /** 0 = stored, 8 = deflate. Default 8. */
  method?: 0 | 8;
  crc?: number;
  /** Written to both headers instead of the real size (to test lying headers). */
  declaredUncompressed?: number;
  flags?: number;
  versionMadeBy?: number;
  externalAttr?: number;
  /** Use these bytes as the compressed data instead of compressing `data`. */
  precompressed?: Uint8Array;
  /** Name written in the local header when it should differ from the central directory. */
  localName?: string;
}

export interface RawOptions {
  /** Overrides the "total entries" field of the end record (0xffff signals ZIP64). */
  totalEntriesField?: number;
}

const enc = new TextEncoder();

export async function buildRawZip(entries: RawEntry[], opts: RawOptions = {}): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const e of entries) {
    const data = e.data ?? new Uint8Array(0);
    const method = e.method ?? 8;
    const comp = e.precompressed ?? (method === 8 && data.byteLength > 0 ? await deflateRaw(data) : data);
    const crc = e.crc ?? crc32(data);
    const uncomp = e.declaredUncompressed ?? data.byteLength;
    const flags = e.flags ?? 0x0800;
    const name = enc.encode(e.name);
    const lname = enc.encode(e.localName ?? e.name);

    const lh = new Uint8Array(30 + lname.byteLength);
    const l = new DataView(lh.buffer);
    l.setUint32(0, 0x04034b50, true);
    l.setUint16(4, 20, true);
    l.setUint16(6, flags, true);
    l.setUint16(8, method, true);
    l.setUint32(14, crc, true);
    l.setUint32(18, comp.byteLength, true);
    l.setUint32(22, uncomp, true);
    l.setUint16(26, lname.byteLength, true);
    lh.set(lname, 30);

    const ch = new Uint8Array(46 + name.byteLength);
    const c = new DataView(ch.buffer);
    c.setUint32(0, 0x02014b50, true);
    c.setUint16(4, e.versionMadeBy ?? (3 << 8) | 20, true);
    c.setUint16(6, 20, true);
    c.setUint16(8, flags, true);
    c.setUint16(10, method, true);
    c.setUint32(16, crc, true);
    c.setUint32(20, comp.byteLength, true);
    c.setUint32(24, uncomp, true);
    c.setUint16(28, name.byteLength, true);
    c.setUint32(38, e.externalAttr ?? (0o100644 << 16) >>> 0, true);
    c.setUint32(42, offset, true);
    ch.set(name, 46);

    parts.push(lh, comp);
    central.push(ch);
    offset += lh.byteLength + comp.byteLength;
  }
  const cdSize = central.reduce((n, c) => n + c.byteLength, 0);
  const end = new Uint8Array(22);
  const v = new DataView(end.buffer);
  v.setUint32(0, 0x06054b50, true);
  v.setUint16(8, opts.totalEntriesField ?? entries.length, true);
  v.setUint16(10, opts.totalEntriesField ?? entries.length, true);
  v.setUint32(12, cdSize, true);
  v.setUint32(16, offset, true);
  const all = [...parts, ...central, end];
  const out = new Uint8Array(all.reduce((n, p) => n + p.byteLength, 0));
  let o = 0;
  for (const p of all) {
    out.set(p, o);
    o += p.byteLength;
  }
  return out;
}
