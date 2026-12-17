import { imageSize } from 'image-size';
import type { Workspace } from '../vfs/workspace';
import { resolvePreviewPath } from './preview-path';

export type PreviewDiagnostic = (message: string) => void;

const imageFormats = new Map([['png', 'image/png'], ['jpg', 'image/jpeg'], ['webp', 'image/webp'], ['gif', 'image/gif']]);
const textDecoder = new TextDecoder('utf-8', { fatal: true });

function dataImage(bytes: Uint8Array, mime: string): string {
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    parts.push(String.fromCharCode(...bytes.subarray(offset, offset + 8192)));
  }
  return `data:${mime};base64,${btoa(parts.join(''))}`;
}

export function previewAssets(workspace: Workspace, allowsPath: (path: string) => boolean, report: PreviewDiagnostic, signal: AbortSignal) {
  const files = new Map<string, Uint8Array | undefined>();
  const images = new Map<string, string | undefined>();
  let totalBytes = 0;
  let stylesheetUnits = 0;
  let scriptUnits = 0;
  let embeddedUnits = 0;
  let pixels = 0;

  async function read(path: string, maxBytes: number): Promise<Uint8Array | undefined> {
    signal.throwIfAborted();
    if (files.has(path)) return files.get(path);
    const entry = workspace.stat(path);
    if (entry?.type !== 'file') {
      report(`Missing file: ${path}`);
    } else if (entry.size > maxBytes || totalBytes + entry.size > 6 * 1024 * 1024 || files.size >= 48) {
      report(`Preview resource limit reached: ${path}`);
    } else {
      totalBytes += entry.size;
      const { bytes } = await workspace.readBytes(path);
      if (bytes.length !== entry.size) throw new Error(`Size changed while reading ${path}`);
      files.set(path, bytes);
      return bytes;
    }
    if (files.size < 48) files.set(path, undefined);
  }

  function allow(from: string, reference: string, type: RegExp, where: string): string | undefined {
    const path = resolvePreviewPath(from, reference);
    if (path && type.test(path) && allowsPath(path)) return path;
    report(`${where}: blocked or unsupported resource`);
  }

  async function text(path: string, size: number): Promise<string | undefined> {
    const bytes = await read(path, size);
    if (!bytes) return;
    try {
      return textDecoder.decode(bytes);
    } catch {
      report(`Expected UTF-8 text: ${path}`);
    }
  }

  return {
    entry: (path: string) => text(path, 512_000),
    async stylesheet(from: string, href: string, where: string) {
      const path = allow(from, href, /\.css$/i, where);
      if (!path) return;
      const source = await text(path, 256_000);
      if (source === undefined) return;
      if (stylesheetUnits + source.length > 512_000) {
        report(`${where}: stylesheet limit reached`);
        return;
      }
      stylesheetUnits += source.length;
      return { path, source };
    },
    /** Local classic script text. Inline scripts are counted with `addScript` so both share one budget. */
    async script(from: string, src: string, where: string) {
      const path = allow(from, src, /\.(m?js)$/i, where);
      if (!path) return;
      const source = await text(path, 256_000);
      return source === undefined ? undefined : this.addScript(source, where);
    },
    addScript(source: string, where: string) {
      if (scriptUnits + source.length > 512_000) {
        report(`${where}: script limit reached`);
        return;
      }
      scriptUnits += source.length;
      return source;
    },
    async image(from: string, href: string, where: string) {
      const path = allow(from, href, /\.(png|jpe?g|webp|gif)$/i, where);
      if (!path) return;
      if (!images.has(path)) {
        const bytes = await read(path, 1_500_000);
        if (!bytes) return;
        try {
          const { width, height, type } = imageSize(bytes);
          const mime = imageFormats.get(type ?? '');
          if (mime && width > 0 && height > 0 && width <= 4096 && height <= 4096 && pixels + width * height <= 20_000_000) {
            pixels += width * height;
            images.set(path, dataImage(bytes, mime));
          }
        } catch {
          // The file extension does not establish the bitmap format.
        }
        if (!images.has(path)) {
          report(`Invalid or oversized raster image: ${path}`);
          images.set(path, undefined);
        }
      }
      const data = images.get(path);
      if (!data) return;
      if (embeddedUnits + data.length > 8_000_000) {
        report('Preview image output limit reached');
        return;
      }
      embeddedUnits += data.length;
      return data;
    },
  };
}
