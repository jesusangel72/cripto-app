/**
 * Resumen fiscal anual (cálculos de fiscal.php): ganancias y pérdidas
 * patrimoniales por moneda, con cada operación convertida con el cambio
 * USD/EUR de su propia fecha. Las TRANSFERENCIAS no cuentan en los cálculos,
 * pero sí se listan (con signo) para que las cantidades cuadren con el saldo. Antes de llamar: prepararCambios().
 */
import { q, run } from '../db/sqlite';
import { obtenerCierreDiario } from './binance';
import { fechaCorta } from './fechas';
import { beneficioFiscalVenta, FIFO_EPSILON, lotesDeVentas, type LoteVenta, type Operacion } from './fifo';
import { decimalesPrecio, fmtCantidadExacta, numberFormat } from './formato';
import { factorEurFecha, monedaDisplay } from './preferencias';

export interface OpFiscal extends Operacion {
  symbol: string;
  name: string;
  cartera: string;
}

export interface ResumenMoneda {
  coinId: number;
  symbol: string;
  name: string;
  n_compras: number;
  qty_comprada: number;
  importe_compras: number;
  n_ventas: number;
  importe_ventas: number;
  ganancia: number;
  perdida: number;
  resultado: number;
  /** Valor de transmisión: importe de venta − comisión de venta. */
  valor_transmision: number;
  /** Valor de adquisición de los lotes vendidos (con sus comisiones), cada uno al cambio de su fecha. */
  valor_adquisicion: number;
}

export interface ResumenFiscal {
  anio: number;
  anios: number[];
  ops: OpFiscal[];
  lotes: Map<number, LoteVenta[]>;
  monedas: ResumenMoneda[];
  sumCompras: number;
  sumVentas: number;
  sumPl: number;
  totales: Omit<ResumenMoneda, 'coinId' | 'symbol' | 'name' | 'qty_comprada'>;
  /** Ventas sin compras suficientes para cubrir el FIFO. */
  avisos: string[];
}

/** Valor de adquisición (moneda de visualización) de los lotes consumidos por una venta. */
export function valorAdquisicion(lotes: LoteVenta[]): number {
  let total = 0;
  for (const l of lotes) {
    const fLote = factorEurFecha(String(l.operation_date));
    const qn = Number(l.quantity);
    const fee = Number(l.buy_qty) > 0 ? Number(l.buy_fees) * (qn / Number(l.buy_qty)) : 0;
    total += (qn * Number(l.buy_price) + fee) / fLote;
  }
  return total;
}

export function aniosConActividad(): number[] {
  return q<{ a: string }>("SELECT DISTINCT substr(operation_date, 1, 4) AS a FROM operations WHERE type IN ('BUY','SELL') OR quantity <> 0 ORDER BY a DESC")
    .map(r => parseInt(r.a, 10))
    .filter(a => a > 0);
}

/** Cantidad con signo para el listado: las ventas restan (los traspasos ya lo guardan). */
export const cantidadConSigno = (o: Pick<Operacion, 'type' | 'quantity'>): number =>
  (o.type === 'SELL' ? -1 : 1) * Number(o.quantity);

/**
 * Movimientos del año. Un traspaso entre carteras guarda en destino una copia de
 * cada compra (con su fecha original, para el FIFO): esas copias no son compras,
 * así que se sustituyen por UNA entrada en la fecha del traspaso, frente a la salida.
 */
function operacionesDelAnio(anio: number): OpFiscal[] {
  return q<OpFiscal>(
    `SELECT * FROM (
       SELECT o.id, o.cartera_id, o.coin_id, o.type, o.quantity, o.unit_price, o.fees, o.operation_date, o.external_ref,
              CASE WHEN o.type <> 'TRANSFER' THEN o.notes
                   WHEN d.nombre IS NOT NULL THEN 'Traspaso a «' || d.nombre || '»' || COALESCE(' · ' || o.notes, '')
                   ELSE o.notes END AS notes,
              c.symbol, c.name, car.nombre AS cartera
       FROM operations o
       JOIN coins c ON c.id = o.coin_id
       JOIN carteras car ON car.id = o.cartera_id
       LEFT JOIN carteras d ON d.id = o.cartera_destino_id
       LEFT JOIN operations t ON t.id = o.transfer_id
       WHERE (o.type IN ('BUY','SELL') AND t.cartera_destino_id IS NULL)
          OR (o.type = 'TRANSFER' AND o.transfer_id IS NULL AND o.quantity <> 0)
       UNION ALL
       SELECT MIN(o.id), o.cartera_id, o.coin_id, 'TRANSFER', SUM(o.quantity), t.unit_price, 0, t.operation_date, NULL,
              'Recibido por traspaso desde «' || orig.nombre || '»',
              c.symbol, c.name, car.nombre
       FROM operations o
       JOIN operations t ON t.id = o.transfer_id AND t.cartera_destino_id IS NOT NULL
       JOIN coins c ON c.id = o.coin_id
       JOIN carteras car ON car.id = o.cartera_id
       JOIN carteras orig ON orig.id = t.cartera_id
       GROUP BY t.id
     ) WHERE substr(operation_date, 1, 4) = ?
     ORDER BY operation_date, id`,
    [String(anio)],
  );
}

export function resumenFiscal(anio: number): ResumenFiscal {
  const ops = operacionesDelAnio(anio);
  const ventas = ops.filter(o => o.type === 'SELL');
  const lotes = lotesDeVentas(ventas.map(o => Number(o.id)));
  // Ventas sin lotes suficientes para cubrir la cantidad vendida
  const avisos = ventas
    .filter(o => (lotes.get(Number(o.id)) ?? []).reduce((s, l) => s + Number(l.quantity), 0) < Number(o.quantity) - FIFO_EPSILON)
    .map(o => 'Venta #' + o.id + ' de ' + o.symbol + ' (' + fechaCorta(o.operation_date) + '): no hay compras anteriores suficientes para cubrirla por FIFO.');

  let sumCompras = 0;
  let sumVentas = 0;
  let sumPl = 0;
  const porMoneda = new Map<number, ResumenMoneda>();
  for (const o of ops) {
    if (o.type === 'TRANSFER') continue; // no son hecho imponible
    const fOp = factorEurFecha(o.operation_date);
    const importe = (Number(o.quantity) * Number(o.unit_price)) / fOp;
    const cid = Number(o.coin_id);
    if (!porMoneda.has(cid)) {
      porMoneda.set(cid, {
        coinId: cid, symbol: o.symbol, name: o.name,
        n_compras: 0, qty_comprada: 0, importe_compras: 0,
        n_ventas: 0, importe_ventas: 0, ganancia: 0, perdida: 0, resultado: 0,
        valor_transmision: 0, valor_adquisicion: 0,
      });
    }
    const g = porMoneda.get(cid)!;
    if (o.type === 'BUY') {
      const conComision = importe + Number(o.fees) / fOp;
      sumCompras += conComision;
      g.n_compras++;
      g.qty_comprada += Number(o.quantity);
      g.importe_compras += conComision;
    } else {
      sumVentas += importe;
      const lotesVenta = lotes.get(Number(o.id)) ?? [];
      const pl = beneficioFiscalVenta(o, lotesVenta);
      sumPl += pl;
      g.n_ventas++;
      g.importe_ventas += importe;
      g.valor_transmision += importe - Number(o.fees) / fOp;
      g.valor_adquisicion += valorAdquisicion(lotesVenta);
      g.ganancia += Math.max(pl, 0);
      g.perdida += Math.min(pl, 0);
      g.resultado += pl;
    }
  }
  const monedas = [...porMoneda.values()].sort((a, b) => b.resultado - a.resultado);
  const totales = {
    n_ventas: 0, n_compras: 0, importe_ventas: 0, importe_compras: 0, ganancia: 0, perdida: 0, resultado: 0,
    valor_transmision: 0, valor_adquisicion: 0,
  };
  for (const g of monedas) {
    totales.valor_transmision += g.valor_transmision;
    totales.valor_adquisicion += g.valor_adquisicion;
    totales.n_ventas += g.n_ventas;
    totales.importe_ventas += g.importe_ventas;
    totales.ganancia += g.ganancia;
    totales.perdida += g.perdida;
    totales.resultado += g.resultado;
    totales.n_compras += g.n_compras;
    totales.importe_compras += g.importe_compras;
  }
  return { anio, anios: aniosConActividad(), ops, lotes, monedas, sumCompras, sumVentas, sumPl, totales, avisos };
}

/** Créditos fiscales por compensar guardados por el usuario (clave: ejercicio). */
export function creditosFiscales(): Map<number, number> {
  const m = new Map<number, number>();
  for (const r of q<{ anio: number; credito: number }>('SELECT anio, credito FROM creditos_fiscales')) {
    m.set(Number(r.anio), Number(r.credito));
  }
  return m;
}

/** Guarda el crédito fiscal pendiente de un ejercicio (0 es un valor válido: ya no queda nada por compensar). */
export function guardarCreditoFiscal(anio: number, credito: number): void {
  run(
    `INSERT INTO creditos_fiscales (anio, credito, actualizado) VALUES (?, ?, datetime('now','localtime'))
     ON CONFLICT (anio) DO UPDATE SET credito = excluded.credito, actualizado = excluded.actualizado`,
    [anio, Math.max(0, credito)],
  );
}

/** Resultado neto (ganancias, pérdidas y nº de ventas) de los 4 ejercicios anteriores a `anio`. */
export function resultadosAnteriores(anio: number): { anio: number; n_ventas: number; ganancia: number; perdida: number; resultado: number }[] {
  const res: { anio: number; n_ventas: number; ganancia: number; perdida: number; resultado: number }[] = [];
  for (let a = anio - 4; a < anio; a++) {
    const t = resumenFiscal(a).totales;
    res.push({ anio: a, n_ventas: t.n_ventas, ganancia: t.ganancia, perdida: t.perdida, resultado: t.resultado });
  }
  return res;
}

export interface Saldo721 {
  totalEur: number;
  /** Monedas sin precio a 31/12 (no computadas en el total). */
  sinPrecio: string[];
  monedas: { symbol: string; cantidad: number; valorEur: number }[];
}

/**
 * Saldo de todas las carteras a 31 de diciembre valorado en EUR (cierre
 * diario de Binance), para el aviso del Modelo 721 (umbral 50.000 €).
 * Cuenta compras (+), ventas (−) y transferencias con su signo.
 */
export async function saldoFinAnio(anio: number): Promise<Saldo721> {
  const fin = anio + '-12-31';
  const filas = q<{ symbol: string; binance_pair: string; cantidad: number }>(
    `SELECT c.symbol, c.binance_pair,
            SUM(CASE o.type WHEN 'SELL' THEN -o.quantity ELSE o.quantity END) AS cantidad
     FROM operations o JOIN coins c ON c.id = o.coin_id
     LEFT JOIN operations t ON t.id = o.transfer_id AND t.cartera_destino_id IS NOT NULL
     WHERE COALESCE(t.operation_date, o.operation_date) <= ? -- las copias de un traspaso cuentan desde que llegan
     GROUP BY c.id
     HAVING cantidad > ?`,
    [fin + ' 23:59:59', FIFO_EPSILON],
  );
  const res: Saldo721 = { totalEur: 0, sinPrecio: [], monedas: [] };
  for (const f of filas) {
    let cierre = null;
    try {
      cierre = await obtenerCierreDiario(f.binance_pair, fin);
    } catch {
      cierre = null;
    }
    if (!cierre || cierre.eur === null || !(cierre.eur > 0)) {
      res.sinPrecio.push(f.symbol);
      continue;
    }
    const valorEur = Number(f.cantidad) * cierre.eur;
    res.totalEur += valorEur;
    res.monedas.push({ symbol: f.symbol, cantidad: Number(f.cantidad), valorEur });
  }
  res.monedas.sort((a, b) => b.valorEur - a.valorEur);
  return res;
}

/** Campo CSV con el mismo criterio de comillas que fputcsv() de PHP. */
function campoCsv(v: string): string {
  return /[;"\\\n\r\t ]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
}

const lineaCsv = (campos: string[]) => campos.map(campoCsv).join(';') + '\n';

/** CSV del detalle del ejercicio (presentación ante Hacienda), con BOM para Excel. */
export function csvFiscal(r: ResumenFiscal): string {
  const dec = (v: number) => numberFormat(v, 2, ',', '');
  let csv = '﻿';
  csv += lineaCsv(['Resumen fiscal ' + r.anio,
    'Ambito: Todas las carteras',
    'Importes en ' + monedaDisplay() + ' (cambio en la fecha de cada operacion)']);
  csv += lineaCsv(['Fecha', 'Cartera', 'Moneda', 'Tipo', 'Cantidad', 'Precio unitario',
    'Importe', 'Comision', 'P/L FIFO', 'Origen', 'Ref. transaccion', 'Notas']);
  for (const o of r.ops) {
    const esVenta = o.type === 'SELL';
    const fOp = factorEurFecha(o.operation_date);
    csv += lineaCsv([
      fechaCorta(o.operation_date),
      o.cartera,
      o.symbol,
      esVenta ? 'VENTA' : o.type === 'TRANSFER' ? 'TRANSFERENCIA' : 'COMPRA',
      fmtCantidadExacta(cantidadConSigno(o)),
      // un traspaso no tiene precio ni importe: no se ha comprado ni vendido nada
      o.type === 'TRANSFER' ? '' : numberFormat(Number(o.unit_price) / fOp, decimalesPrecio(Number(o.unit_price) / fOp), ',', ''),
      o.type === 'TRANSFER' ? '' : dec((Number(o.quantity) * Number(o.unit_price)) / fOp),
      dec(Number(o.fees) / fOp),
      esVenta ? dec(beneficioFiscalVenta(o, r.lotes.get(Number(o.id)) ?? [])) : '',
      o.external_ref !== null ? 'Importado de wallet' : 'Manual',
      String(o.external_ref ?? ''),
      String(o.notes ?? ''),
    ]);
  }
  csv += lineaCsv(['TOTALES', '', '', '', '', '', dec(r.sumVentas), '', dec(r.sumPl), '', '', '']);

  // Resumen por moneda con las cifras que pide la declaración (monedas virtuales)
  csv += '\n';
  csv += lineaCsv(['Datos para la declaracion (monedas virtuales)', 'Criterio FIFO: global (todas las carteras)']);
  csv += lineaCsv(['Moneda', 'Denominacion', 'Valor de transmision', 'Valor de adquisicion', 'Ganancia o perdida']);
  for (const m of r.monedas.filter(x => x.n_ventas > 0)) {
    csv += lineaCsv([m.symbol, m.name, dec(m.valor_transmision), dec(m.valor_adquisicion), dec(m.resultado)]);
  }
  csv += lineaCsv(['TOTAL', '', dec(r.totales.valor_transmision), dec(r.totales.valor_adquisicion), dec(r.totales.resultado)]);
  return csv;
}
