// Browser capability probes with no app state: compression support, persistence, and quota thresholds.
export type QuotaState = 'ok' | 'warning' | 'critical';

export interface StorageEstimate {
  usage: number;
  quota: number;
}

const QUOTA_WARNING = 0.8;
const QUOTA_CRITICAL = 0.92;

export function quotaState(usage: number, quota: number): QuotaState {
  if (!Number.isFinite(usage) || !Number.isFinite(quota) || quota <= 0) return 'ok';
  const ratio = usage / quota;
  if (ratio >= QUOTA_CRITICAL) return 'critical';
  if (ratio >= QUOTA_WARNING) return 'warning';
  return 'ok';
}

let deflateProbe: Promise<boolean> | undefined;

/** Test CompressionStream('deflate-raw') and DecompressionStream('deflate-raw') with a real round trip. */
export function deflateRawSupported(): Promise<boolean> {
  deflateProbe ??= (async () => {
    if (typeof CompressionStream === 'undefined' || typeof DecompressionStream === 'undefined') return false;
    try {
      const input = new Uint8Array([0, 1, 2, 3, 4, 250, 251, 252, 253, 254, 255]);
      const compressed = new Uint8Array(await new Response(
        new Blob([input]).stream().pipeThrough(new CompressionStream('deflate-raw')),
      ).arrayBuffer());
      const output = new Uint8Array(await new Response(
        new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate-raw')),
      ).arrayBuffer());
      return output.length === input.length && output.every((byte, index) => byte === input[index]);
    } catch {
      return false;
    }
  })();
  return deflateProbe;
}

/** Ask the browser to keep this origin's storage; false/undefined means the request was not granted. */
export async function requestPersistence(): Promise<boolean | undefined> {
  try {
    if (!navigator.storage?.persist) return undefined;
    if (await navigator.storage.persisted()) return true;
    return await navigator.storage.persist();
  } catch {
    return undefined;
  }
}

export async function storageEstimate(): Promise<StorageEstimate | undefined> {
  try {
    const estimate = await navigator.storage?.estimate?.();
    if (!estimate || typeof estimate.usage !== 'number' || typeof estimate.quota !== 'number') return undefined;
    return { usage: estimate.usage, quota: estimate.quota };
  } catch {
    return undefined;
  }
}
