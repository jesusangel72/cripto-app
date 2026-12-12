/**
 * Fechas en hora LOCAL del dispositivo, con el mismo formato que la
 * versión PHP/MySQL: 'YYYY-MM-DD HH:MM:SS'.
 */

const dos = (n: number) => String(n).padStart(2, '0');

/** Date → 'YYYY-MM-DD HH:MM:SS' (hora local). */
export function fechaLocal(d: Date): string {
  return d.getFullYear() + '-' + dos(d.getMonth() + 1) + '-' + dos(d.getDate())
    + ' ' + dos(d.getHours()) + ':' + dos(d.getMinutes()) + ':' + dos(d.getSeconds());
}

export function ahoraLocal(): string {
  return fechaLocal(new Date());
}

/** 'YYYY-MM-DD' de hoy (hora local). */
export function hoyYmd(): string {
  return ahoraLocal().slice(0, 10);
}

/** Epoch en segundos → 'YYYY-MM-DD HH:MM:SS' local (como date() de PHP). */
export function fechaDesdeEpoch(seg: number): string {
  return fechaLocal(new Date(seg * 1000));
}

/**
 * Interpreta 'YYYY-MM-DD', 'YYYY-MM-DD HH:MM[:SS]' o 'YYYY-MM-DDTHH:MM[:SS]'
 * como hora local. null si no es válida.
 */
export function parseLocal(s: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(String(s ?? '').trim());
  if (!m) {
    return null;
  }
  const d = new Date(+m[1], +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0));
  return Number.isNaN(d.getTime()) || d.getMonth() !== +m[2] - 1 ? null : d;
}

/** Valor de un <input type="datetime-local"> → 'YYYY-MM-DD HH:MM:SS' o null. */
export function normalizaFecha(s: string): string | null {
  const d = parseLocal(s);
  return d ? fechaLocal(d) : null;
}

/** Fecha corta para tablas: 18/09/2026 12:30 (o 18/09/2026 si no trae hora). */
export function fechaCorta(s: string): string {
  const d = parseLocal(s);
  if (!d) {
    return s;
  }
  const fecha = dos(d.getDate()) + '/' + dos(d.getMonth() + 1) + '/' + d.getFullYear();
  return String(s).trim().length <= 10 ? fecha : fecha + ' ' + dos(d.getHours()) + ':' + dos(d.getMinutes());
}

/** 'YYYY-MM-DD HH:MM:SS' → valor para <input type="datetime-local">. */
export function aInputFecha(s: string): string {
  const d = parseLocal(s) ?? new Date();
  return fechaLocal(d).slice(0, 16).replace(' ', 'T');
}

/** Epoch (segundos) de una fecha local. */
export function epochLocal(s: string): number | null {
  const d = parseLocal(s);
  return d ? Math.floor(d.getTime() / 1000) : null;
}

/** Milisegundos de 'YYYY-MM-DD' a las 00:00 UTC (criterio de las velas diarias de Binance). */
export function msUtcDia(ymd: string): number {
  const [y, m, d] = ymd.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

/** Milisegundos UTC → 'YYYY-MM-DD' (día UTC). */
export function ymdUtc(ms: number): string {
  const d = new Date(ms);
  return d.getUTCFullYear() + '-' + dos(d.getUTCMonth() + 1) + '-' + dos(d.getUTCDate());
}

/** Milisegundos → 'YYYY-MM-DD' en hora local. */
export function ymdLocal(ms: number): string {
  return fechaLocal(new Date(ms)).slice(0, 10);
}

/** Suma (o resta) días a 'YYYY-MM-DD'. */
export function sumarDias(ymd: string, dias: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  return ymdUtc(Date.UTC(y, m - 1, d + dias));
}
