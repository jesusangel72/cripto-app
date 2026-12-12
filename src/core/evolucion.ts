/**
 * Evolución de precios y rentabilidades por moneda (port de api/evolucion.php).
 * Series día (1h ×24), semana (4h ×42), mes (1d ×30) y año (1d ×365
 * muestreado a 92 puntos), en la moneda de visualización.
 */
import { q1 } from '../db/sqlite';
import { binanceKlines } from './binance';
import { estado } from './estado';
import { sumarDias, ymdLocal } from './fechas';
import { redondear } from './formato';

export type Periodo = 'dia' | 'semana' | 'mes' | 'anio';

export interface Evolucion {
  ok: boolean;
  simbolo?: string;
  actual?: number | null;
  rentas?: Record<Periodo, number | null>;
  series?: Record<Periodo, [number, number][]>;
  error?: string;
}

const TTL_MS = 180 * 1000;
const cache = new Map<string, { t: number; datos: Evolucion }>();
let tasasEur: { t: number; tasas: Map<string, number> } | null = null;

async function tasasEurDiarias(): Promise<Map<string, number>> {
  if (tasasEur && Date.now() - tasasEur.t < TTL_MS) {
    return tasasEur.tasas;
  }
  const tasas = new Map<string, number>();
  for (const k of await binanceKlines('EURUSDT', '1d', 420)) {
    tasas.set(ymdLocal(k.t), k.p);
  }
  tasasEur = { t: Date.now(), tasas };
  return tasas;
}

export async function evolucionMoneda(coinId: number): Promise<Evolucion> {
  const coin = q1<{ symbol: string; binance_pair: string }>('SELECT symbol, binance_pair FROM coins WHERE id = ? AND active = 1', [coinId]);
  if (!coin || String(coin.binance_pair).trim() === '') {
    return { ok: false, error: 'La moneda no existe o no tiene par en Binance.' };
  }
  const par = coin.binance_pair;
  const moneda = estado.moneda;
  const clave = par + '|' + moneda;
  const enCache = cache.get(clave);
  if (enCache && Date.now() - enCache.t < TTL_MS) {
    return enCache.datos;
  }

  const tasas = moneda === 'EUR' ? await tasasEurDiarias() : new Map<string, number>();
  const masReciente = [...tasas.values()].pop() ?? 1;

  /** Tasa aplicable a un instante: su día o el más cercano anterior (hasta 21 días). */
  const tasa = (ms: number): number => {
    if (tasas.size === 0) return 1;
    const d = ymdLocal(ms);
    if (tasas.has(d)) return tasas.get(d)!;
    for (let i = 1; i <= 21; i++) {
      const ant = sumarDias(d, -i);
      if (tasas.has(ant)) return tasas.get(ant)!;
    }
    return masReciente;
  };

  const serie = async (intervalo: string, limite: number, muestra: number): Promise<[number, number][]> => {
    let ks = await binanceKlines(par, intervalo, limite);
    if (ks.length === 0) return [];
    if (ks.length > muestra) {
      const paso = Math.ceil(ks.length / muestra);
      const red = [];
      for (let i = 0; i < ks.length; i += paso) red.push(ks[i]);
      const ultima = ks[ks.length - 1];
      if (red[red.length - 1].t !== ultima.t) red.push(ultima);
      ks = red;
    }
    return ks.map(k => [Math.floor(k.t / 1000), redondear(k.p / tasa(k.t), 8)] as [number, number]);
  };

  const [dia, semana, mes, anio] = await Promise.all([
    serie('1h', 24, 24),
    serie('4h', 42, 42),
    serie('1d', 30, 30),
    serie('1d', 365, 92),
  ]);
  const series: Record<Periodo, [number, number][]> = { dia, semana, mes, anio };
  const rentas = {} as Record<Periodo, number | null>;
  for (const p of Object.keys(series) as Periodo[]) {
    const pts = series[p];
    rentas[p] = pts.length >= 2 && pts[0][1] > 0 ? redondear((pts[pts.length - 1][1] / pts[0][1] - 1) * 100, 2) : null;
  }

  const datos: Evolucion = {
    ok: true,
    simbolo: coin.symbol,
    actual: dia.length > 0 ? dia[dia.length - 1][1] : null,
    rentas,
    series,
  };
  cache.set(clave, { t: Date.now(), datos });
  return datos;
}
