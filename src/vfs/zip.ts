// ZIP import/export for workspaces (PRD FS-05, FS-07), built on the browser's native (De)CompressionStream.
// Import is strict and all-or-nothing: any unsafe entry rejects the whole archive before the workspace is touched.

import { localized, type Localized } from '../i18n';
import { VfsError } from './errors';
import { sha256Hex } from './hash';
import { collisionKey, normalizePath } from './path';
import type { CommitResult, Op, Workspace } from './workspace';

export const MANIFEST_NAME = '.byok-manifest.json';

export interface ImportLimits {
  maxArchiveBytes: number;
  maxEntries: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  /**
   * Largest allowed uncompressed/compressed ratio, applied only to entries bigger than 1 MiB.
   * Hard byte caps and bounded inflation are the real defence; small entries cannot hurt, and
   * legitimate repetitive text (logs, generated data) compresses far beyond 100:1.
   */
  maxRatio: number;
}
export const DEFAULT_IMPORT_LIMITS: ImportLimits = {
  maxArchiveBytes: 64 * 1024 * 1024,
  maxEntries: 5000,
  maxFileBytes: 10 * 1024 * 1024,
  maxTotalBytes: 100 * 1024 * 1024,
  maxRatio: 100,
};

const bad = (msg: Localized) => new VfsError('INVALID_ARCHIVE', msg);
const exceedsRatio = (raw: number, compressed: number, maxRatio: number) =>
  raw > 1024 * 1024 && compressed > 0 && raw / compressed > maxRatio;

// ---------- CRC-32 ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = (CRC_TABLE[(c ^ bytes[i]!) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------- capability ----------
let deflateRawProbe: Promise<boolean> | null = null;
/** Does this browser support the raw deflate format of the Compression Streams API? Cached after the first check. */
export function supportsDeflateRaw(): Promise<boolean> {
  deflateRawProbe ??= (async () => {
    try {
      if (typeof CompressionStream === 'undefined' || typeof DecompressionStream === 'undefined') return false;
      const sample = new TextEncoder().encode('probe probe probe probe');
      const packed = await readAll(new Blob([sample as BlobPart]).stream().pipeThrough(new CompressionStream('deflate-raw')) as ReadableStream<Uint8Array>, 1024, () => new Error('x'));
      const back = await readAll(new Blob([packed as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw')) as ReadableStream<Uint8Array>, 1024, () => new Error('x'));
      return back.byteLength === sample.byteLength;
    } catch {
      return false;
    }
  })();
  return deflateRawProbe;
}
async function requireDeflateRaw(): Promise<void> {
  if (!(await supportsDeflateRaw())) throw new VfsError('IO', localized('zip.noCompression'));
}

// ---------- deflate helpers ----------
async function readAll(stream: ReadableStream<Uint8Array>, maxBytes: number, onExceed: () => Error): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw onExceed();
    }
    chunks.push(value);
  }
  return concat(chunks, total);
}

function concat(parts: Uint8Array[], total?: number): Uint8Array {
  const n = total ?? parts.reduce((a, p) => a + p.byteLength, 0);
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.byteLength;
  }
  return out;
}

export async function deflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const s = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return readAll(s as ReadableStream<Uint8Array>, Number.MAX_SAFE_INTEGER, () => bad(localized('zip.unreachable')));
}

/** Inflate with a hard output cap, so a lying header or a zip bomb is stopped while inflating, not after. */
async function inflateRawBounded(data: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  const s = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  try {
    return await readAll(s as ReadableStream<Uint8Array>, maxBytes, () => bad(localized('zip.bomb')));
  } catch (e) {
    if (e instanceof VfsError) throw e;
    throw bad(localized('zip.corruptData'));
  }
}

// ---------- reader ----------
interface CentralEntry {
  rawName: Uint8Array;
  path: string;
  isDir: boolean;
  method: number;
  crc: number;
  compSize: number;
  uncompSize: number;
  localOffset: number;
}

const SIG_EOCD = 0x06054b50;
const SIG_CEN = 0x02014b50;
const SIG_LOC = 0x04034b50;

/** An EOCD candidate is only usable if its comment reaches the end of the file and its central directory parses exactly. */
function validCentralDirectory(dv: DataView, total: number, cdSize: number, cdOffset: number, eocd: number): boolean {
  if (cdOffset + cdSize > eocd) return false;
  if (total === 0) return eocd === 0 && cdOffset === 0 && cdSize === 0;
  if (cdSize < 46) return false;
  let pos = cdOffset;
  const end = cdOffset + cdSize;
  for (let n = 0; n < total; n++) {
    if (pos + 46 > end || dv.getUint32(pos, true) !== SIG_CEN) return false;
    const nameLen = dv.getUint16(pos + 28, true);
    const extraLen = dv.getUint16(pos + 30, true);
    const commentLen = dv.getUint16(pos + 32, true);
    pos += 46 + nameLen + extraLen + commentLen;
    if (pos > end) return false;
  }
  return pos === end;
}

export async function readZip(bytes: Uint8Array, limits: ImportLimits = DEFAULT_IMPORT_LIMITS): Promise<{ path: string; bytes: Uint8Array }[]> {
  await requireDeflateRaw();
  if (bytes.byteLength > limits.maxArchiveBytes) throw new VfsError('LIMIT_EXCEEDED', localized('zip.archiveTooLarge', { size: bytes.byteLength, limit: limits.maxArchiveBytes }));
  if (bytes.byteLength < 22) throw bad(localized('zip.notZip'));
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Search every signature whose comment ends at EOF until a structurally valid EOCD is found.
  // A signature in a comment or trailing bytes is skipped instead of being mistaken for the real record.
  let eocd = -1;
  let fallback = -1;
  for (let i = bytes.byteLength - 22; i >= Math.max(0, bytes.byteLength - 22 - 65535); i--) {
    if (dv.getUint32(i, true) !== SIG_EOCD) continue;
    if (i + 22 + dv.getUint16(i + 20, true) !== bytes.byteLength) continue;
    const disk = dv.getUint16(i + 4, true);
    const cdDisk = dv.getUint16(i + 6, true);
    const total = dv.getUint16(i + 10, true);
    const cdSize = dv.getUint32(i + 12, true);
    const cdOffset = dv.getUint32(i + 16, true);
    if (disk !== 0 || cdDisk !== 0 || total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      // Keep the newest unsupported-format candidate as a fallback so it still gets its specific error.
      if (fallback < 0) fallback = i;
      continue;
    }
    if (validCentralDirectory(dv, total, cdSize, cdOffset, i)) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) eocd = fallback;
  if (eocd < 0) throw bad(localized('zip.noDirectoryEnd'));
  const disk = dv.getUint16(eocd + 4, true);
  const cdDisk = dv.getUint16(eocd + 6, true);
  const total = dv.getUint16(eocd + 10, true);
  const cdSize = dv.getUint32(eocd + 12, true);
  const cdOffset = dv.getUint32(eocd + 16, true);
  if (disk !== 0 || cdDisk !== 0) throw bad(localized('zip.multiDisk'));
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw bad(localized('zip.zip64'));
  if (total > limits.maxEntries) throw new VfsError('LIMIT_EXCEEDED', localized('zip.tooManyEntries', { total, limit: limits.maxEntries }));
  if (cdOffset + cdSize > eocd) throw bad(localized('zip.directoryBounds'));

  const dec = new TextDecoder('utf-8', { fatal: true });
  const entries: CentralEntry[] = [];
  const seen = new Map<string, string>();
  let declaredTotal = 0;
  let pos = cdOffset;
  for (let i = 0; i < total; i++) {
    if (pos + 46 > cdOffset + cdSize || dv.getUint32(pos, true) !== SIG_CEN) throw bad(localized('zip.directoryCorrupt'));
    const madeBy = dv.getUint16(pos + 4, true);
    const flags = dv.getUint16(pos + 8, true);
    const method = dv.getUint16(pos + 10, true);
    const crc = dv.getUint32(pos + 16, true);
    const compSize = dv.getUint32(pos + 20, true);
    const uncompSize = dv.getUint32(pos + 24, true);
    const nameLen = dv.getUint16(pos + 28, true);
    const extraLen = dv.getUint16(pos + 30, true);
    const commentLen = dv.getUint16(pos + 32, true);
    const extAttr = dv.getUint32(pos + 38, true);
    const localOffset = dv.getUint32(pos + 42, true);
    const next = pos + 46 + nameLen + extraLen + commentLen;
    if (next > cdOffset + cdSize) throw bad(localized('zip.directoryEntry'));
    const rawName = bytes.subarray(pos + 46, pos + 46 + nameLen);
    pos = next;

    if (flags & 0x1 || flags & 0x40) throw bad(localized('zip.encrypted'));
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) throw bad(localized('zip.zip64Entry'));
    if (method !== 0 && method !== 8) throw bad(localized('zip.method', { method }));

    let name: string;
    try {
      name = dec.decode(rawName);
    } catch {
      throw bad(localized('zip.badName'));
    }
    // Unix file type lives in the top bits of the external attributes when the archive was made on Unix.
    if (madeBy >> 8 === 3) {
      const type = (extAttr >>> 16) & 0o170000;
      if (type !== 0 && type !== 0o100000 && type !== 0o040000) throw bad(localized('zip.special', { name }));
    }
    const isDir = name.endsWith('/');
    const path = normalizePath(name, { allowRoot: false });
    if (isDir) {
      if (uncompSize !== 0) throw bad(localized('zip.directoryData', { name }));
      entries.push({ rawName, path, isDir, method, crc, compSize, uncompSize, localOffset });
      continue;
    }
    const key = collisionKey(path);
    if (seen.has(key)) throw new VfsError(seen.get(key) === path ? 'CONFLICT' : 'CASE_COLLISION', localized('zip.duplicate', { path, other: seen.get(key)! }));
    seen.set(key, path);

    if (uncompSize > limits.maxFileBytes) throw new VfsError('LIMIT_EXCEEDED', localized('zip.entryTooLarge', { path, size: uncompSize, limit: limits.maxFileBytes }));
    declaredTotal += uncompSize;
    if (declaredTotal > limits.maxTotalBytes) throw new VfsError('LIMIT_EXCEEDED', localized('zip.expandsTooLarge', { limit: limits.maxTotalBytes }));
    if (exceedsRatio(uncompSize, compSize, limits.maxRatio)) {
      throw bad(localized('zip.ratio', { path, limit: limits.maxRatio }));
    }
    if (method === 0 && compSize !== uncompSize) throw bad(localized('zip.storedSizes', { path }));
    entries.push({ rawName, path, isDir, method, crc, compSize, uncompSize, localOffset });
  }

  const out: { path: string; bytes: Uint8Array }[] = [];
  for (const e of entries) {
    if (e.isDir) continue;
    if (e.localOffset + 30 > bytes.byteLength || dv.getUint32(e.localOffset, true) !== SIG_LOC) throw bad(localized('zip.localHeader', { path: e.path }));
    const lnLen = dv.getUint16(e.localOffset + 26, true);
    const leLen = dv.getUint16(e.localOffset + 28, true);
    const localName = bytes.subarray(e.localOffset + 30, e.localOffset + 30 + lnLen);
    if (localName.byteLength !== e.rawName.byteLength || !localName.every((b, i) => b === e.rawName[i])) {
      throw bad(localized('zip.namesDiffer', { path: e.path }));
    }
    const start = e.localOffset + 30 + lnLen + leLen;
    if (start + e.compSize > bytes.byteLength) throw bad(localized('zip.dataBounds', { path: e.path }));
    const raw = bytes.subarray(start, start + e.compSize);
    const data = e.method === 0 ? raw.slice() : await inflateRawBounded(raw, e.uncompSize);
    if (data.byteLength !== e.uncompSize) throw bad(localized('zip.sizeMismatch', { path: e.path }));
    if (crc32(data) !== e.crc) throw bad(localized('zip.crc', { path: e.path }));
    out.push({ path: e.path, bytes: data });
  }
  return out;
}

// ---------- writer ----------
export async function writeZip(files: { path: string; bytes: Uint8Array }[]): Promise<Uint8Array> {
  await requireDeflateRaw();
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.path);
    const crc = crc32(f.bytes);
    const deflated = f.bytes.byteLength > 0 ? await deflateRaw(f.bytes) : f.bytes;
    const useDeflate = deflated.byteLength < f.bytes.byteLength
      && !exceedsRatio(f.bytes.byteLength, deflated.byteLength, DEFAULT_IMPORT_LIMITS.maxRatio);
    const data = useDeflate ? deflated : f.bytes;
    const method = useDeflate ? 8 : 0;

    const lh = new Uint8Array(30 + name.byteLength);
    const l = new DataView(lh.buffer);
    l.setUint32(0, SIG_LOC, true);
    l.setUint16(4, 20, true);
    l.setUint16(6, 0x0800, true); // UTF-8 names
    l.setUint16(8, method, true);
    l.setUint16(12, 0x0021, true); // fixed date 1980-01-01 keeps archives reproducible
    l.setUint32(14, crc, true);
    l.setUint32(18, data.byteLength, true);
    l.setUint32(22, f.bytes.byteLength, true);
    l.setUint16(26, name.byteLength, true);
    lh.set(name, 30);

    const ch = new Uint8Array(46 + name.byteLength);
    const c = new DataView(ch.buffer);
    c.setUint32(0, SIG_CEN, true);
    c.setUint16(4, (3 << 8) | 20, true);
    c.setUint16(6, 20, true);
    c.setUint16(8, 0x0800, true);
    c.setUint16(10, method, true);
    c.setUint16(14, 0x0021, true);
    c.setUint32(16, crc, true);
    c.setUint32(20, data.byteLength, true);
    c.setUint32(24, f.bytes.byteLength, true);
    c.setUint16(28, name.byteLength, true);
    c.setUint32(38, (0o100644 << 16) >>> 0, true);
    c.setUint32(42, offset, true);
    ch.set(name, 46);

    parts.push(lh, data);
    central.push(ch);
    offset += lh.byteLength + data.byteLength;
  }
  const cdSize = central.reduce((n, c) => n + c.byteLength, 0);
  const end = new Uint8Array(22);
  const e = new DataView(end.buffer);
  e.setUint32(0, SIG_EOCD, true);
  e.setUint16(8, files.length, true);
  e.setUint16(10, files.length, true);
  e.setUint32(12, cdSize, true);
  e.setUint32(16, offset, true);
  return concat([...parts, ...central, end]);
}

// ---------- workspace import / export ----------
interface ExportManifest {
  schema: 1;
  app: 'byok-coding-studio';
  workspaceId: string;
  revision: number;
  exportedAt: string;
  files: { path: string; size: number; sha256: string }[];
  excluded: string[];
}

export async function exportZip(ws: Workspace, opts: { exclude?: string[] } = {}): Promise<Uint8Array> {
  const exclude = (opts.exclude ?? []).map((e) => normalizePath(e));
  const isExcluded = (p: string) => exclude.some((e) => p === e || p.startsWith(e.endsWith('/') ? e : e + '/'));
  const files: { path: string; bytes: Uint8Array }[] = [];
  const listed: ExportManifest['files'] = [];
  const excluded: string[] = [];
  for (const path of ws.allPaths()) {
    if (isExcluded(path)) {
      excluded.push(path);
      continue;
    }
    if (collisionKey(path) === MANIFEST_NAME) throw bad(localized('zip.reservedName', { path }));
    const { bytes, hash } = await ws.readBytes(path); // verifies the stored hash
    files.push({ path, bytes });
    listed.push({ path, size: bytes.byteLength, sha256: hash });
  }
  const manifest: ExportManifest = { schema: 1, app: 'byok-coding-studio', workspaceId: ws.id, revision: ws.revision, exportedAt: new Date().toISOString(), files: listed, excluded };
  files.push({ path: MANIFEST_NAME, bytes: new TextEncoder().encode(JSON.stringify(manifest, null, 2)) });
  const limits = DEFAULT_IMPORT_LIMITS;
  if (files.length > limits.maxEntries) throw new VfsError('LIMIT_EXCEEDED', localized('zip.restoreEntries', { limit: limits.maxEntries }));
  if (files.some((file) => file.bytes.byteLength > limits.maxFileBytes)) {
    throw new VfsError('LIMIT_EXCEEDED', localized('zip.restoreEntrySize'));
  }
  if (files.reduce((total, file) => total + file.bytes.byteLength, 0) > limits.maxTotalBytes) {
    throw new VfsError('LIMIT_EXCEEDED', localized('zip.restoreTotal'));
  }
  const zip = await writeZip(files);
  if (zip.byteLength > limits.maxArchiveBytes) throw new VfsError('LIMIT_EXCEEDED', localized('zip.restoreArchive'));
  return zip;
}

export interface ImportPlan {
  files: { path: string; bytes: Uint8Array }[];
  /** True when the archive carried a manifest and every file matched its recorded size and SHA-256. */
  verified: boolean;
  /** Paths declared excluded by the archive. Null means no usable exclusion list was supplied. */
  excluded: string[] | null;
}

function readExclusions(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > DEFAULT_IMPORT_LIMITS.maxEntries) return null;
  const paths = new Set<string>();
  for (const path of value) {
    if (typeof path !== 'string') return null;
    try {
      paths.add(normalizePath(path));
    } catch (error) {
      if (error instanceof VfsError) return null;
      throw error;
    }
  }
  return [...paths].sort();
}

/** Validate everything up front. Throws on the first problem; touches no workspace. */
export async function planImport(zip: Uint8Array, limits: ImportLimits = DEFAULT_IMPORT_LIMITS): Promise<ImportPlan> {
  const entries = await readZip(zip, limits);
  const manifestEntry = entries.find((e) => e.path === MANIFEST_NAME);
  const files = entries.filter((e) => e.path !== MANIFEST_NAME);
  for (const file of files) {
    if (collisionKey(file.path) === collisionKey(MANIFEST_NAME)) {
      throw bad(localized('zip.reservedName', { path: file.path }));
    }
  }
  if (!manifestEntry) return { files, verified: false, excluded: null };

  let m: ExportManifest;
  try {
    m = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestEntry.bytes)) as ExportManifest;
  } catch {
    throw bad(localized('zip.manifestJson'));
  }
  if (!m || m.schema !== 1 || m.app !== 'byok-coding-studio' || !Array.isArray(m.files)) throw bad(localized('zip.manifestFormat'));
  const byPath = new Map(files.map((f) => [f.path, f]));
  if (m.files.length !== files.length) throw bad(localized('zip.manifestList'));
  for (const rec of m.files) {
    if (!rec || typeof rec.path !== 'string') throw bad(localized('zip.manifestRecord'));
    const f = byPath.get(rec.path);
    if (!f) throw bad(localized('zip.manifestMissing', { path: rec.path }));
    if (f.bytes.byteLength !== rec.size || (await sha256Hex(f.bytes)) !== rec.sha256) throw bad(localized('zip.manifestModified', { path: rec.path }));
    byPath.delete(rec.path);
  }
  return { files, verified: true, excluded: readExclusions(m.excluded) };
}

/**
 * Import as ONE atomic commit. If anything is wrong (unsafe archive, limit, collision) the workspace is untouched.
 * replace=true also deletes workspace files that are not in the archive.
 */
export async function importZip(
  ws: Workspace,
  zip: Uint8Array,
  opts: { replace?: boolean; limits?: ImportLimits } = {},
): Promise<CommitResult & { verified: boolean; imported: number }> {
  const plan = await planImport(zip, opts.limits ?? DEFAULT_IMPORT_LIMITS);
  const ops: Op[] = plan.files.map((f) => ({ type: 'put', path: f.path, bytes: f.bytes }));
  const keep = new Set(plan.files.map((f) => f.path));
  // Prune inside the commit lock so case-only replacements and paths deleted by another tab are handled atomically.
  const result = await ws.commit(ops, opts.replace ? { pruneTo: keep } : {});
  return { ...result, verified: plan.verified, imported: plan.files.length };
}
