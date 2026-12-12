/**
 * Catálogo de monedas gestionable por el usuario: alta (con verificación
 * del par en Binance), edición, activación, orden y borrado.
 *
 * Todos los importes de la app están en USD, por eso el par de Binance
 * debe cotizar contra USDT.
 */
import { q, q1, run, valor } from '../db/sqlite';
import { binancePrecioPar } from './binance';
import { ErrorValidacion } from './estado';
import { ahoraLocal } from './fechas';
import { FIFO_EPSILON, obtenerPosicion } from './fifo';
import { redondear } from './formato';
import { nombreCadena } from './importadores';

export const CADENAS_IMPORTABLES = ['btc', 'eth', 'bnb', 'sol', 'trx', 'ada'] as const;

export interface Moneda {
  id: number;
  symbol: string;
  name: string;
  binance_pair: string;
  chain: string | null;
  active: number;
  last_price: number | null;
  sort_order: number;
  n_ops: number;
  n_dirs: number;
}

export interface DatosMoneda {
  symbol: string;
  name: string;
  binance_pair?: string;
  chain?: string | null;
  sort_order?: number;
}

export function listarMonedas(): Moneda[] {
  return q<Moneda>(
    `SELECT c.*,
            (SELECT COUNT(*) FROM operations o WHERE o.coin_id = c.id) AS n_ops,
            (SELECT COUNT(*) FROM direcciones d WHERE d.coin_id = c.id) AS n_dirs
     FROM coins c ORDER BY c.active DESC, c.sort_order, c.symbol`,
  );
}

/** Ticker normalizado: mayúsculas, letras y números (1–15 caracteres). */
export function normalizarTicker(s: string): string {
  return String(s ?? '').trim().toUpperCase();
}

export function parPorDefecto(ticker: string): string {
  return normalizarTicker(ticker) + 'USDT';
}

function validar(d: DatosMoneda, idExcluir: number | null): Required<DatosMoneda> {
  const symbol = normalizarTicker(d.symbol);
  const name = String(d.name ?? '').trim() || symbol;
  const par = normalizarTicker(d.binance_pair || parPorDefecto(symbol));
  const chain = d.chain ? String(d.chain) : null;

  if (!/^[A-Z0-9]{1,15}$/.test(symbol)) {
    throw new ErrorValidacion('El ticker solo puede tener letras y números (máx. 15), p. ej. PEPE.');
  }
  if (name.length > 50) throw new ErrorValidacion('El nombre admite como máximo 50 caracteres.');
  if (!/^[A-Z0-9]{2,15}USDT$/.test(par)) {
    throw new ErrorValidacion('El par de Binance debe cotizar en USDT, p. ej. ' + parPorDefecto(symbol || 'PEPE') + '.');
  }
  if (chain !== null && !(CADENAS_IMPORTABLES as readonly string[]).includes(chain)) {
    throw new ErrorValidacion('Red de importación no válida.');
  }
  if (q1('SELECT id FROM coins WHERE symbol = ? AND id <> ?', [symbol, idExcluir ?? 0])) {
    throw new ErrorValidacion('Ya existe una moneda con el ticker ' + symbol + '.');
  }
  if (chain !== null) {
    const otra = q1<{ symbol: string }>('SELECT symbol FROM coins WHERE chain = ? AND id <> ?', [chain, idExcluir ?? 0]);
    if (otra) {
      throw new ErrorValidacion('La red ' + nombreCadena(chain) + ' ya está asignada a ' + otra.symbol + '.');
    }
  }
  const orden = Number.isFinite(Number(d.sort_order)) && d.sort_order !== undefined
    ? Math.trunc(Number(d.sort_order))
    : Number(valor('SELECT COALESCE(MAX(sort_order), 0) + 1 FROM coins'));
  return { symbol, name, binance_pair: par, chain, sort_order: orden };
}

/** Comprueba en Binance que el par existe y devuelve su precio actual (USDT). */
export async function verificarPar(par: string): Promise<number> {
  let precio: number | null;
  try {
    precio = await binancePrecioPar(par);
  } catch {
    throw new ErrorValidacion('No se pudo contactar con Binance para comprobar el par ' + par + '. Revisa la conexión.');
  }
  if (precio === null || !(precio > 0)) {
    throw new ErrorValidacion('El par ' + par + ' no existe en Binance (o no cotiza). Revisa el ticker o indica el par exacto.');
  }
  return precio;
}

/** Alta de una moneda nueva (verifica el par en Binance). Devuelve id y precio. */
export async function crearMoneda(d: DatosMoneda): Promise<{ id: number; precio: number }> {
  const v = validar(d, null);
  const precio = await verificarPar(v.binance_pair);
  const id = run(
    `INSERT INTO coins (symbol, name, binance_pair, chain, active, last_price, price_updated_at, sort_order)
     VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
    [v.symbol, v.name, v.binance_pair, v.chain, redondear(precio, 12), ahoraLocal(), v.sort_order],
  ).id;
  return { id, precio };
}

/** Edición. Si cambia el par, se verifica en Binance. */
export async function actualizarMoneda(id: number, d: DatosMoneda): Promise<void> {
  const actual = q1<{ binance_pair: string }>('SELECT binance_pair FROM coins WHERE id = ?', [id]);
  if (!actual) throw new ErrorValidacion('La moneda no existe.');
  const v = validar(d, id);
  let precio: number | null = null;
  if (v.binance_pair !== actual.binance_pair) {
    precio = await verificarPar(v.binance_pair);
  }
  run(
    `UPDATE coins SET symbol = ?, name = ?, binance_pair = ?, chain = ?, sort_order = ?
       ${precio !== null ? ', last_price = ?, price_updated_at = ?' : ''}
     WHERE id = ?`,
    precio !== null
      ? [v.symbol, v.name, v.binance_pair, v.chain, v.sort_order, redondear(precio, 12), ahoraLocal(), id]
      : [v.symbol, v.name, v.binance_pair, v.chain, v.sort_order, id],
  );
}

/** Carteras en las que la moneda tiene posición abierta. */
function carterasConPosicion(coinId: number): string[] {
  return q<{ id: number; nombre: string }>('SELECT id, nombre FROM carteras ORDER BY nombre')
    .filter(c => obtenerPosicion(Number(c.id), coinId).cantidad > FIFO_EPSILON)
    .map(c => c.nombre);
}

/**
 * Activa o desactiva una moneda. Las inactivas no aparecen en el dashboard,
 * el mercado ni los precios; por eso no se puede desactivar con posición abierta.
 */
export function cambiarActiva(id: number, activa: boolean): void {
  if (!activa) {
    const con = carterasConPosicion(id);
    if (con.length > 0) {
      throw new ErrorValidacion('No se puede desactivar: tiene posición abierta en ' + con.join(', ') + '.');
    }
  }
  run('UPDATE coins SET active = ? WHERE id = ?', [activa ? 1 : 0, id]);
}

/**
 * Elimina una moneda. Solo si no tiene operaciones ni wallets: el borrado
 * en cascada se llevaría por delante su historial.
 */
export function eliminarMoneda(id: number): void {
  const m = q1<Moneda>(
    `SELECT c.*, (SELECT COUNT(*) FROM operations o WHERE o.coin_id = c.id) AS n_ops,
            (SELECT COUNT(*) FROM direcciones d WHERE d.coin_id = c.id) AS n_dirs
     FROM coins c WHERE c.id = ?`,
    [id],
  );
  if (!m) throw new ErrorValidacion('La moneda no existe.');
  if (Number(m.n_ops) > 0 || Number(m.n_dirs) > 0) {
    throw new ErrorValidacion('No se puede eliminar ' + m.symbol + ': tiene ' + m.n_ops + ' operación(es) y '
      + m.n_dirs + ' wallet(s). Puedes desactivarla en su lugar.');
  }
  run('DELETE FROM coins WHERE id = ?', [id]);
}

/** Sube o baja una moneda en el orden del catálogo (intercambia con la vecina). */
export function moverMoneda(id: number, direccion: -1 | 1): void {
  const lista = q<{ id: number; sort_order: number }>('SELECT id, sort_order FROM coins ORDER BY sort_order, symbol');
  // Normaliza el orden a 1..n para que el intercambio sea siempre posible
  lista.forEach((c, i) => {
    if (c.sort_order !== i + 1) run('UPDATE coins SET sort_order = ? WHERE id = ?', [i + 1, c.id]);
  });
  const i = lista.findIndex(c => Number(c.id) === id);
  const j = i + direccion;
  if (i < 0 || j < 0 || j >= lista.length) return;
  run('UPDATE coins SET sort_order = ? WHERE id = ?', [j + 1, lista[i].id]);
  run('UPDATE coins SET sort_order = ? WHERE id = ?', [i + 1, lista[j].id]);
}
