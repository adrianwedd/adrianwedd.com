/**
 * The production record stores UTC (6 December 2026). Readers get Hobart time: AEDT, UTC+11, no date change
 * within the session (00:25–04:36 UTC is 11:25 am–3:36 pm).
 */
export function aedt(utc: string, seconds = true): string {
  const [h, m, s] = utc.split(':').map(Number);
  const H = (h + 11) % 24;
  const h12 = H % 12 === 0 ? 12 : H % 12;
  const mm = String(m).padStart(2, '0');
  const ss = String(s ?? 0).padStart(2, '0');
  return `${h12}:${mm}${seconds ? `:${ss}` : ''} ${H < 12 ? 'am' : 'pm'}`;
}
