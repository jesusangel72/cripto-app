/**
 * Casos de uso de operaciones (port de api/operaciones.php, api/recalcular.php
 * y api/precio_fecha.php).
 *
 * Los importes que introduce el usuario están en la moneda de visualización
 * y se convierten a USD MULTIPLICANDO por el EURUSDT de la fecha de la
 * operación; al mostrarlos se divide por el mismo factor, así que el
 * recorrido introducido ↔ guardado ↔ mostrado es exacto.
 */
import { q1, valor } from '../db/sqlite';
import { binancePrecioEn } from './binance';
import { ErrorValidacion, type Moneda } from './estado';
import { epochLocal, normalizaFecha } from './fechas';
import {
  actualizarOperacion, eliminarOperacion, recalcularFifo, registrarCompra, registrarEntradaExterna, registrarTransferencia,
  registrarTransferenciaCartera, registrarVenta, type TipoOp,
} from './fifo';
import { numero, redondear } from './formato';
import { carteraActual, factorEurFecha, monedaDisplay, prepararCambios } from './preferencias';

export interface DatosOperacion {
  id?: number;
  coin_id?: number;
  type: string;
  quantity: unknown;
  unit_price: unknown;
  fees: unknown;
  operation_date: string;
  notes?: string;
  /** Solo compras: `fees` son unidades de la propia moneda, descontadas de lo recibido. */
  fee_en_moneda?: boolean;
}

function tipoValido(t: string): TipoOp {
  const tipo = String(t ?? '').trim().toUpperCase();
  if (tipo !== 'BUY' && tipo !== 'SELL' && tipo !== 'TRANSFER') {
    throw new ErrorValidacion('Tipo de operación no válido.');
  }
  return tipo;
}

function validarMonedaActiva(coinId: number): void {
  const coin = q1<{ symbol: string; active: number }>('SELECT symbol, active FROM coins WHERE id = ?', [coinId]);
  if (!coin) throw new ErrorValidacion('La moneda no existe.');
  if (!coin.active) throw new ErrorValidacion(coin.symbol + ' está desactivada. Actívala en Monedas para registrar operaciones.');
}

/**
 * Traspasa saldo de la cartera activa a otra conservando las fechas de compra de cada lote (FIFO).
 * Con `cartera_destino_id` null es una salida externa: descuenta los lotes sin crear nada en destino.
 */
export async function crearTransferenciaCartera(d: {
  coin_id: number; cartera_destino_id: number | null; operation_date: string; quantity: unknown; fees: unknown; notes?: string;
  /** `fees` son unidades de la propia moneda que se pierden en el traspaso (solo con cartera destino). */
  fee_en_moneda?: boolean;
}): Promise<{ id: number }> {
  const coinId = Number(d.coin_id ?? 0);
  const destinoId = d.cartera_destino_id === null ? null : Number(d.cartera_destino_id);
  const fecha = normalizaFecha(String(d.operation_date ?? ''));
  if (coinId <= 0) throw new ErrorValidacion('Moneda no válida.');
  if (destinoId !== null && !(destinoId > 0)) throw new ErrorValidacion('Cartera destino no válida.');
  if (fecha === null) throw new ErrorValidacion('Fecha no válida.');
  validarMonedaActiva(coinId);

  const carteraId = carteraActual().id;
  if (carteraId === 0) {
    throw new ErrorValidacion('Estás viendo todas las carteras: elige una cartera concreta en el selector para añadir operaciones.');
  }
  await prepararCambios([fecha]);
  const enMoneda = d.fee_en_moneda === true;
  const comision = enMoneda ? 0 : Math.max(0, numero(d.fees) * factorEurFecha(fecha));
  const r = registrarTransferenciaCartera(
    carteraId, destinoId, coinId, numero(d.quantity), fecha, comision, String(d.notes ?? '').trim() || null,
    enMoneda ? Math.max(0, numero(d.fees)) : 0,
  );
  // Las compras que llegan a destino traen fechas antiguas: pueden reordenar sus ventas
  if (destinoId !== null) recalcularFifo(coinId);
  return { id: r.id };
}

/** Entrada externa: saldo que llega de fuera con los lotes de origen (fecha, cantidad, precio) indicados. */
export async function crearEntradaExterna(d: {
  coin_id: number; operation_date: string; notes?: string;
  lotes: { fecha: string; quantity: unknown; unit_price: unknown; fees: unknown }[];
}): Promise<{ id: number }> {
  const carteraId = carteraActual().id;
  if (carteraId === 0) {
    throw new ErrorValidacion('Estás viendo todas las carteras: elige una cartera concreta en el selector para añadir operaciones.');
  }
  const coinId = Number(d.coin_id ?? 0);
  const fecha = normalizaFecha(String(d.operation_date ?? ''));
  if (coinId <= 0) throw new ErrorValidacion('Moneda no válida.');
  if (fecha === null) throw new ErrorValidacion('Fecha no válida.');
  validarMonedaActiva(coinId);
  const fechas = d.lotes.map(l => normalizaFecha(String(l.fecha ?? '')));
  if (fechas.some(f => f === null)) throw new ErrorValidacion('La fecha de compra de cada lote no es válida.');

  await prepararCambios([fecha, ...(fechas as string[])]);
  const lotes = d.lotes.map((l, i) => {
    const f = factorEurFecha(fechas[i] as string);
    return { fecha: fechas[i] as string, cantidad: numero(l.quantity), precio: numero(l.unit_price) * f, comision: Math.max(0, numero(l.fees) * f) };
  });
  const id = registrarEntradaExterna(carteraId, coinId, lotes, fecha, String(d.notes ?? '').trim() || null);
  recalcularFifo(coinId);
  return { id };
}

/** Alta de compra/venta/transferencia en la cartera activa. */
export async function crearOperacion(d: DatosOperacion): Promise<{ id: number; tipo: TipoOp; beneficio?: number }> {
  const carteraId = carteraActual().id;
  if (carteraId === 0) {
    throw new ErrorValidacion('Estás viendo todas las carteras: elige una cartera concreta en el selector para añadir operaciones.');
  }
  const coinId = Number(d.coin_id ?? 0);
  const tipo = tipoValido(d.type);
  const cantidad = numero(d.quantity);
  const fecha = normalizaFecha(String(d.operation_date ?? ''));
  const notas = String(d.notes ?? '').trim() || null;

  if (coinId <= 0) throw new ErrorValidacion('Moneda no válida.');
  if (fecha === null) throw new ErrorValidacion('Fecha no válida.');

  await prepararCambios([fecha]);
  const factor = factorEurFecha(fecha);
  const precio = numero(d.unit_price) * factor;
  const comision = Math.max(0, numero(d.fees) * factor);
  if (tipo === 'TRANSFER') {
    // Entrada (positiva) o salida (negativa); lo único prohibido es el cero.
    if (Math.abs(cantidad) <= 1e-8) throw new ErrorValidacion('La cantidad no puede ser cero.');
  } else if (cantidad <= 0) {
    throw new ErrorValidacion('La cantidad debe ser mayor que cero.');
  }
  // Coste 0 solo en compras (fork, airdrop…)
  if (precio < 0 || (precio === 0 && tipo !== 'BUY')) throw new ErrorValidacion('El precio debe ser mayor que cero (solo una compra puede tener coste 0: fork, airdrop…).');
  validarMonedaActiva(coinId);

  if (tipo === 'TRANSFER') {
    // Fuera del FIFO: no hace falta recalcular nada.
    const id = registrarTransferencia(carteraId, coinId, cantidad, precio, comision, fecha, notas);
    return { id, tipo };
  }
  if (d.fee_en_moneda && tipo !== 'BUY') throw new ErrorValidacion('La comisión en la misma moneda solo se admite en compras.');
  if (tipo === 'BUY') {
    // Comisión en la misma moneda: llegan menos unidades y la comisión pasa a valer eso al precio de la compra,
    // así el coste total (cantidad × precio) no cambia.
    const unidadesComision = d.fee_en_moneda ? Math.max(0, numero(d.fees)) : 0;
    if (unidadesComision >= cantidad) throw new ErrorValidacion('La comisión en la misma moneda debe ser menor que la cantidad.');
    const id = d.fee_en_moneda
      ? registrarCompra(carteraId, coinId, cantidad - unidadesComision, precio, unidadesComision * precio, fecha, notas)
      : registrarCompra(carteraId, coinId, cantidad, precio, comision, fecha, notas);
    // Una compra retrodatada puede reasignar los lotes de ventas posteriores
    recalcularFifo(coinId);
    return { id, tipo };
  }
  const r = registrarVenta(carteraId, coinId, cantidad, precio, comision, fecha, notas);
  recalcularFifo(coinId);
  return { id: r.id, tipo, beneficio: Number(valor('SELECT realized_profit FROM operations WHERE id = ?', [r.id])) };
}

/** Edición de una operación de la cartera activa. */
export async function editarOperacion(d: DatosOperacion): Promise<{ id: number; beneficio: number | null; avisos: string[] }> {
  const id = Number(d.id ?? 0);
  if (id <= 0) throw new ErrorValidacion('Identificador no válido.');
  const tipo = tipoValido(d.type);
  const cantidad = numero(d.quantity);
  const fecha = normalizaFecha(String(d.operation_date ?? ''));
  const notas = String(d.notes ?? '').trim() || null;
  if (fecha === null) throw new ErrorValidacion('Fecha no válida.');

  await prepararCambios([fecha]);
  const factor = factorEurFecha(fecha);
  const precio = numero(d.unit_price) * factor;
  const comision = numero(d.fees) * factor;

  const coinIdOp = Number(valor('SELECT coin_id FROM operations WHERE id = ?', [id]) ?? 0);
  if (coinIdOp <= 0) throw new ErrorValidacion('La operación no existe.');

  const c0 = carteraActual().id;
  const carteraId = c0 === 0 ? null : c0; // en la vista agregada se editan operaciones de cualquier cartera
  actualizarOperacion(id, cantidad, precio, comision, fecha, notas, tipo, carteraId);
  // La edición puede alterar el FIFO de toda la moneda: recálculo completo
  const res = recalcularFifo(coinIdOp);
  const b = valor('SELECT realized_profit FROM operations WHERE id = ?', [id]);
  return { id, beneficio: b !== null ? Number(b) : null, avisos: res.avisos };
}

/**
 * Borrado de una operación de la cartera activa (y recálculo FIFO). También admite un traspaso
 * recibido de otra cartera (la fila «TRANSFERENCIA ←» del destino): se borra en origen y en destino.
 */
export function borrarOperacion(id: number): void {
  if (!(id > 0)) throw new ErrorValidacion('Identificador no válido.');
  const c0 = carteraActual().id;
  const carteraId = c0 === 0 ? null : c0; // en la vista agregada se pueden borrar operaciones de cualquier cartera
  const op = q1<{ cartera_id: number; coin_id: number; type: string; cartera_destino_id: number | null }>(
    'SELECT cartera_id, coin_id, type, cartera_destino_id FROM operations WHERE id = ?', [id],
  );
  const coinIdOp = Number(op?.coin_id ?? 0);
  const recibida = carteraId !== null && op !== null && op.type === 'TRANSFER' && Number(op.cartera_id) !== carteraId
    && op.cartera_destino_id !== null && Number(op.cartera_destino_id) === carteraId;
  eliminarOperacion(id, recibida ? null : carteraId);
  if (coinIdOp > 0) {
    recalcularFifo(coinIdOp);
  }
}

/** Recalcula el FIFO de una moneda en la cartera activa. */
export function recalcularMoneda(coinId: number): { ventas: number; avisos: string[] } {
  if (!(coinId > 0)) throw new ErrorValidacion('Moneda no válida.');
  if (!q1('SELECT id FROM coins WHERE id = ? AND active = 1', [coinId])) throw new ErrorValidacion('La moneda no existe.');
  return recalcularFifo(coinId);
}

/**
 * Precio de la moneda en una fecha y hora (cierre horario de Binance),
 * en la moneda de visualización con el cambio de esa misma fecha.
 */
export async function precioEnFecha(coinId: number, fechaInput: string): Promise<{ precio: number; moneda: Moneda }> {
  if (!(coinId > 0)) throw new ErrorValidacion('Moneda no válida.');
  const fecha = normalizaFecha(fechaInput);
  const ts = fecha ? epochLocal(fecha) : null;
  if (fecha === null || ts === null) throw new ErrorValidacion('Fecha y hora no válidas.');

  const coin = q1<{ binance_pair: string; symbol: string }>('SELECT binance_pair, symbol FROM coins WHERE id = ? AND active = 1', [coinId]);
  if (!coin) throw new ErrorValidacion('La moneda no existe.');

  const usdt = await binancePrecioEn(coin.binance_pair, ts);
  if (usdt === null || usdt <= 0) {
    throw new ErrorValidacion('Sin precio de ' + coin.symbol + ' para esa fecha en Binance (¿demasiado antigua o futura?).');
  }
  await prepararCambios([fecha]);
  return { precio: redondear(usdt / factorEurFecha(fecha), 12), moneda: monedaDisplay() };
}
