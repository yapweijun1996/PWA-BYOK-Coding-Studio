// Plain-language browser storage figures for the status bar.
const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];
const exact = new Intl.NumberFormat('en-US');

/** Decimal units with three significant figures, so a value never reads as "1000 KB". */
export function formatStorageSize(bytes: number): string {
  let value = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  let unit = 0;
  while (unit < UNITS.length - 1 && Number(value.toPrecision(3)) >= 1000) {
    value /= 1000;
    unit++;
  }
  return `${Number(value.toPrecision(3))} ${UNITS[unit]}`;
}

export function storageSummary(usage: number, quota: number, persisted: boolean) {
  const percent = quota > 0 ? Math.round((usage / quota) * 100) : 0;
  return {
    percent,
    text: `${formatStorageSize(usage)} of ${formatStorageSize(quota)} used · ${persisted ? 'Storage protected' : 'Browser may clear storage'}`,
    title: `${exact.format(usage)} of ${exact.format(quota)} bytes used (${percent}%). ${persisted
      ? 'Persisted: the browser will not remove this data automatically.'
      : 'Not persisted: the browser may remove this data when the device runs low on space. Export a ZIP to keep a copy.'}`,
  };
}
