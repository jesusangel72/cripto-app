/**
 * API pública de Binance: precios spot, velas y cierres diarios con caché
 * en la tabla `precio_historico`.
 */
import { q, q1, run } from '../db/sqlite';
import { ahoraLocal, fechaDesdeEpoch, msUtcDia, parseLocal, ymdUtc } from './fechas';
import { redondear } from './formato';
import { ErrorHttp, httpGetJson } from './http';

export const BINANCE_API_URL = 'https://api.binance.com';
export const PRECIO_CACHE_SEG = 30;
const DIA_MS = 86400 * 1000;

export interface Cierre {
  usdt: number;
  eur: number | null;
}

export interface InfoPrecios {
  preciosUsdt: Record<number, number | null>;
  actualizado: string | null;
  stale: boolean;
}

/** Precios de varios pares en una sola petición: { BTCUSDT: 65000.5, ... } (USDT). */
export async function binancePreciosPares(pares: string[]): Promise<Record<string, number>> {
  const unicos = [...new Set(pares)];
  if (unicos.length === 0) {
    return {};
  }
  const url = BINANCE_API_URL + '/api/v3/ticker/price?symbols=' + encodeURIComponent(JSON.stringify(unicos));
  let filas;
  try {
    filas = await httpGetJson(url);
  } catch (e) {
    // Un solo par inexistente o retirado invalida la petición entera (HTTP 400).
    // En navegador/escritorio (WebView) ese 400 llega sin cabeceras CORS y parece
    // un fallo de red, así que ante cualquier error se piden todos los precios y se
    // filtran; si eso también falla, no hay conexión.
    try {
      filas = await todosLosPrecios();
    } catch {
      throw e;
    }
  }
  const buscados = new Set(unicos);
  const precios: Record<string, number> = {};
  for (const f of Array.isArray(filas) ? filas : []) {
    if (f && buscados.has(f.symbol) && f.price !== undefined) {
      precios[f.symbol] = parseFloat(f.price);
    }
  }
  return precios;
}

/** Precios de todos los pares de Binance (una petición, ~3000 filas). */
function todosLosPrecios(): Promise<{ symbol: string; price: string }[]> {
  return httpGetJson(BINANCE_API_URL + '/api/v3/ticker/price', {}, 20);
}

/**
 * Precio actual de un par, o null si el par no existe en Binance.
 * Lanza ErrorHttp si no hay conexión.
 */
export async function binancePrecioPar(par: string): Promise<number | null> {
  try {
    const r = await httpGetJson(BINANCE_API_URL + '/api/v3/ticker/price?symbol=' + encodeURIComponent(par));
    const p = parseFloat(r?.price);
    return Number.isFinite(p) ? p : null;
  } catch (e) {
    if (e instanceof ErrorHttp && e.codigo === 400) return null; // "Invalid symbol" (Android: sin CORS de por medio)
    // Navegador/escritorio: el 400 llega como error de red. Se distingue con la lista completa.
    let lista;
    try {
      lista = await todosLosPrecios();
    } catch {
      throw e; // realmente no hay conexión
    }
    const fila = Array.isArray(lista) ? lista.find(f => f?.symbol === par) : undefined;
    const p = fila ? parseFloat(fila.price) : NaN;
    return Number.isFinite(p) ? p : null;
  }
}

/**
 * Refresca (si la caché ha caducado) el precio USDT de las monedas activas
 * y lo guarda en coins.last_price. Si Binance falla, sirve los guardados.
 */
export async function refrescarPrecios(): Promise<InfoPrecios> {
  const monedas = q<{ id: number; binance_pair: string; price_updated_at: string | null }>(
    "SELECT id, binance_pair, price_updated_at FROM coins WHERE active = 1 AND binance_pair <> ''",
  );

  const ahora = Date.now();
  const caducadas = monedas.filter(m => {
    const d = m.price_updated_at ? parseLocal(m.price_updated_at) : null;
    return !d || (ahora - d.getTime()) / 1000 >= PRECIO_CACHE_SEG;
  }).length;

  let stale = false;
  if (caducadas > 0) {
    try {
      const crudos = await binancePreciosPares(monedas.map(m => m.binance_pair));
      const marca = ahoraLocal();
      for (const m of monedas) {
        const usdt = crudos[m.binance_pair] ?? 0;
        if (usdt > 0) {
          run('UPDATE coins SET last_price = ?, price_updated_at = ? WHERE id = ?', [redondear(usdt, 12), marca, m.id]);
        }
      }
    } catch {
      stale = true; // se sirven los últimos precios guardados
    }
  }

  const precios: Record<number, number | null> = {};
  let masNuevo: string | null = null;
  for (const f of q<{ id: number; last_price: number | null; price_updated_at: string | null }>(
    'SELECT id, last_price, price_updated_at FROM coins WHERE active = 1',
  )) {
    precios[f.id] = f.last_price !== null ? Number(f.last_price) : null;
    if (f.price_updated_at !== null && (masNuevo === null || f.price_updated_at > masNuevo)) {
      masNuevo = f.price_updated_at;
    }
  }
  return { preciosUsdt: precios, actualizado: masNuevo, stale };
}

/**
 * Cierre diario (USDT) de un par. Si no hay vela ese día devuelve la primera
 * posterior (así se comporta startTime+limit=1 en Binance); si no hay
 * ninguna posterior, la más cercana anterior (ventana de ~400 días).
 */
export async function binanceCierreDiario(par: string, ymd: string): Promise<number | null> {
  const inicioMs = msUtcDia(ymd);
  if (!Number.isFinite(inicioMs) || inicioMs <= 0) {
    return null;
  }
  const base = BINANCE_API_URL + '/api/v3/klines?symbol=' + encodeURIComponent(par) + '&interval=1d';

  let velas = await httpGetJson(base + '&startTime=' + inicioMs + '&limit=1');
  if (Array.isArray(velas) && velas[0]?.[4] !== undefined) {
    return parseFloat(velas[0][4]);
  }

  velas = await httpGetJson(base + '&startTime=' + (inicioMs - 400 * DIA_MS) + '&endTime=' + inicioMs + '&limit=500');
  if (Array.isArray(velas) && velas.length > 0 && velas[velas.length - 1]?.[4] !== undefined) {
    return parseFloat(velas[velas.length - 1][4]);
  }
  return null;
}

/** Serie de cierres en una sola petición: [{ t: ms, p: precio }, ...] ascendente. */
export async function binanceKlines(par: string, intervalo: string, limite: number): Promise<{ t: number; p: number }[]> {
  const url = BINANCE_API_URL + '/api/v3/klines?symbol=' + encodeURIComponent(par)
    + '&interval=' + encodeURIComponent(intervalo)
    + '&limit=' + Math.max(1, Math.min(1000, limite));
  const velas = await httpGetJson(url);
  if (!Array.isArray(velas)) {
    return [];
  }
  return velas
    .filter(v => Array.isArray(v) && v[0] !== undefined && v[4] !== undefined)
    .map(v => ({ t: Number(v[0]), p: parseFloat(v[4]) }));
}

/**
 * Precio de un par en un instante (epoch en segundos): cierre de la vela
 * horaria que lo contiene; si no existe, cierre diario más próximo.
 */
export async function binancePrecioEn(par: string, epochSeg: number): Promise<number | null> {
  if (epochSeg <= 0) {
    return null;
  }
  const inicioMs = Math.floor(epochSeg / 3600) * 3600 * 1000;
  const velas = await httpGetJson(
    BINANCE_API_URL + '/api/v3/klines?symbol=' + encodeURIComponent(par) + '&interval=1h&startTime=' + inicioMs + '&limit=1',
  );
  if (Array.isArray(velas) && velas[0]?.[4] !== undefined) {
    return parseFloat(velas[0][4]);
  }
  return binanceCierreDiario(par, fechaDesdeEpoch(epochSeg).slice(0, 10));
}

/* ---------------- Caché de cierres diarios ---------------- */

/** Cierre en caché (sin red). */
export function cierreEnCache(par: string, ymd: string): Cierre | null {
  const f = q1<{ price_usdt: number | null; price_eur: number | null }>(
    'SELECT price_usdt, price_eur FROM precio_historico WHERE par = ? AND fecha = ?',
    [par, ymd],
  );
  if (f && f.price_usdt !== null) {
    return { usdt: Number(f.price_usdt), eur: f.price_eur !== null ? Number(f.price_eur) : null };
  }
  return null;
}

function guardarCierre(par: string, ymd: string, usdt: number, eur: number | null): void {
  run(
    `INSERT INTO precio_historico (par, fecha, price_usdt, price_eur, actualizado) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (par, fecha) DO UPDATE SET price_usdt = excluded.price_usdt, price_eur = excluded.price_eur,
       actualizado = excluded.actualizado`,
    [par, ymd, redondear(usdt, 12), eur, ahoraLocal()],
  );
}

function eurDe(par: string, ymd: string, usdt: number): number | null {
  if (par === 'EURUSDT') {
    return null;
  }
  const eurUsd = cierreEnCache('EURUSDT', ymd);
  return eurUsd && eurUsd.usdt > 0 ? redondear(usdt / eurUsd.usdt, 12) : null;
}

/**
 * Cierre diario (USDT y EUR) con caché. null si no hay datos.
 * El precio EUR usa el EURUSDT del mismo día.
 */
export async function obtenerCierreDiario(par: string, ymd: string): Promise<Cierre | null> {
  const cache = cierreEnCache(par, ymd);
  if (cache) {
    return cache;
  }
  const usdt = await binanceCierreDiario(par, ymd);
  if (usdt === null || usdt <= 0) {
    return null;
  }
  if (par !== 'EURUSDT') {
    await obtenerCierreDiario('EURUSDT', ymd);
  }
  const eur = eurDe(par, ymd, usdt);
  guardarCierre(par, ymd, usdt, eur);
  return { usdt, eur };
}

/**
 * Precarga en caché los cierres de muchas fechas con el mínimo de
 * peticiones (velas diarias por rangos de hasta 1000 días), con el mismo
 * resultado que llamar a obtenerCierreDiario() fecha a fecha. Las fechas
 * que no se resuelvan aquí quedan para obtenerCierreDiario().
 */
export async function asegurarCierres(par: string, fechas: string[]): Promise<void> {
  const pendientes = [...new Set(fechas.map(f => String(f).slice(0, 10)))]
    .filter(f => /^\d{4}-\d{2}-\d{2}$/.test(f) && !cierreEnCache(par, f))
    .sort();
  if (pendientes.length === 0) {
    return;
  }
  if (par !== 'EURUSDT') {
    await asegurarCierres('EURUSDT', pendientes);
  }

  const velas = new Map<string, number>();
  let inicio = msUtcDia(pendientes[0]);
  const fin = msUtcDia(pendientes[pendientes.length - 1]) + DIA_MS - 1;
  while (inicio <= fin) {
    const ks = await httpGetJson(
      BINANCE_API_URL + '/api/v3/klines?symbol=' + encodeURIComponent(par)
      + '&interval=1d&startTime=' + inicio + '&endTime=' + fin + '&limit=1000',
    );
    if (!Array.isArray(ks) || ks.length === 0) {
      break;
    }
    for (const k of ks) {
      velas.set(ymdUtc(Number(k[0])), parseFloat(k[4]));
    }
    if (ks.length < 1000) {
      break;
    }
    inicio = Number(ks[ks.length - 1][0]) + DIA_MS;
  }

  const dias = [...velas.keys()].sort();
  for (const f of pendientes) {
    let usdt = velas.get(f);
    if (usdt === undefined) {
      // Sin vela ese día: la primera posterior (criterio de binanceCierreDiario)
      const siguiente = dias.find(d => d > f);
      usdt = siguiente !== undefined ? velas.get(siguiente) : undefined;
    }
    if (usdt !== undefined && usdt > 0) {
      guardarCierre(par, f, usdt, eurDe(par, f, usdt));
    }
  }
}
