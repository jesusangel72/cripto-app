/**
 * Sincronización de direcciones de wallet (port de src/importar.php):
 * descarga los movimientos, los valora con el cierre diario de Binance y
 * los inserta en la cartera; después recalcula el FIFO de la moneda.
 */
import { leerAjuste } from '../db/ajustes';
import { q, q1, run } from '../db/sqlite';
import { asegurarCierres, obtenerCierreDiario } from './binance';
import { ErrorValidacion } from './estado';
import { ahoraLocal } from './fechas';
import { recalcularFifo, registrarCompra, registrarVenta } from './fifo';
import { importadorDe, nombreCadena } from './importadores';

export interface ResultadoSync {
  importadas: number;
  duplicadas: number;
  errores: number;
  mensajes: string[];
  recalculadas?: number;
}

export async function sincronizarDireccion(dirId: number): Promise<ResultadoSync> {
  const d = q1<{ id: number; cartera_id: number; coin_id: number; address: string; symbol: string; binance_pair: string; chain: string }>(
    `SELECT d.*, c.symbol, c.binance_pair, c.chain
     FROM direcciones d JOIN coins c ON c.id = d.coin_id
     WHERE d.id = ?`,
    [dirId],
  );
  if (!d) {
    throw new ErrorValidacion('La dirección no existe.');
  }
  const importador = importadorDe(String(d.chain));
  if (!importador) {
    throw new ErrorValidacion('Cadena no soportada: ' + d.chain);
  }

  const limite = Math.max(1, parseInt(leerAjuste('limite_sync'), 10) || 50);
  const movimientos = await importador.movimientos(String(d.address), limite);

  // Orden cronológico: imprescindible para que el FIFO se construya bien
  movimientos.sort((a, b) => (a.fecha < b.fecha ? -1 : a.fecha > b.fecha ? 1 : 0));

  const carteraId = Number(d.cartera_id);
  const coinId = Number(d.coin_id);
  const vistos = new Set<string>();
  const nuevos = movimientos.filter(m => {
    if (vistos.has(m.ref)) return false; // páginas solapadas de la API
    vistos.add(m.ref);
    return !q1('SELECT id FROM operations WHERE cartera_id = ? AND external_ref = ?', [carteraId, m.ref]);
  });
  const stats: ResultadoSync = { importadas: 0, duplicadas: movimientos.length - nuevos.length, errores: 0, mensajes: [] };

  // Precarga de precios con el mínimo de peticiones (un rango de velas por par)
  if (nuevos.length > 0) {
    await asegurarCierres(String(d.binance_pair), nuevos.map(m => m.fecha));
  }

  try {
    for (const m of nuevos) {
      const fechaYmd = m.fecha.slice(0, 10);
      const precio = await obtenerCierreDiario(String(d.binance_pair), fechaYmd);
      if (!precio || precio.usdt <= 0) {
        stats.errores++;
        if (stats.mensajes.length < 5) {
          stats.mensajes.push('Sin precio de ' + d.symbol + ' para ' + fechaYmd + ' (transacción omitida).');
        }
        continue;
      }

      const hashCorto = m.ref.replace(/^[a-z]+:/, '').slice(0, 12);
      const notas = 'Importado de ' + nombreCadena(String(d.chain)) + ' · tx ' + hashCorto + '…';
      try {
        if (m.tipo === 'BUY') {
          registrarCompra(carteraId, coinId, m.cantidad, precio.usdt, 0, m.fecha, notas, m.ref);
        } else {
          registrarVenta(carteraId, coinId, m.cantidad, precio.usdt, 0, m.fecha, notas, m.ref);
        }
        stats.importadas++;
      } catch (e) {
        if (!(e instanceof ErrorValidacion)) throw e;
        stats.errores++;
        if (stats.mensajes.length < 5) stats.mensajes.push(m.fecha + ': ' + e.message);
      }
    }
  } finally {
    // El FIFO es de la CARTERA: reasignar los lotes de todas las ventas de esta moneda,
    // también si la red falla a mitad y solo se importó una parte
    if (stats.importadas > 0) {
      const rec = recalcularFifo(coinId);
      stats.recalculadas = rec.ventas;
      for (const a of rec.avisos) {
        if (stats.mensajes.length < 8) stats.mensajes.push(a);
      }
    }
  }

  const resumen = stats.importadas + ' nuevas · ' + stats.duplicadas + ' duplicadas · ' + stats.errores + ' errores';
  run('UPDATE direcciones SET ultima_sincronizacion = ?, resultado_ultima = ? WHERE id = ?', [ahoraLocal(), resumen, dirId]);
  return stats;
}

export async function sincronizarTodas(carteraId: number): Promise<ResultadoSync & { direcciones: number }> {
  const res = { direcciones: 0, importadas: 0, duplicadas: 0, errores: 0, mensajes: [] as string[] };
  for (const fila of q<{ id: number }>('SELECT id FROM direcciones WHERE cartera_id = ? ORDER BY id', [carteraId])) {
    try {
      const r = await sincronizarDireccion(Number(fila.id));
      res.direcciones++;
      res.importadas += r.importadas;
      res.duplicadas += r.duplicadas;
      res.errores += r.errores;
      if (r.mensajes.length > 0 && res.mensajes.length < 10) res.mensajes.push(...r.mensajes);
    } catch (e) {
      res.errores++;
      if (res.mensajes.length < 10) res.mensajes.push('Dirección #' + fila.id + ': ' + (e as Error).message);
    }
  }
  return res;
}
