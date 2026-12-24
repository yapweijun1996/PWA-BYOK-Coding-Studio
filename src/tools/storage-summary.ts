// Plain-language browser storage figures for the status bar.
import { intlLocale, t } from '../i18n';

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];
const exact = new Intl.NumberFormat(intlLocale);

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
    text: t(persisted ? 'storage.used' : 'storage.unprotected', { usage: formatStorageSize(usage), quota: formatStorageSize(quota) }),
    title: t(persisted ? 'storage.titlePersisted' : 'storage.titleTemporary', { usage: exact.format(usage), quota: exact.format(quota), percent }),
  };
}
