/**
 * Motor FIFO de la cartera (port fiel de src/fifo.php).
 *
 * Cada compra es un "lote". Al vender se consumen primero los lotes más
 * antiguos (orden fecha, id). El consumo queda registrado en `sale_lots`.
 *
 * Todos los importes (precios, comisiones, beneficios) se guardan en USD.
 * La aritmética usa dobles IEEE redondeados al guardar: cantidades, comisiones
 * y beneficios a 8 decimales (igual que PHP + MySQL DECIMAL(24,8)); precios
 * unitarios a 12, para no perder precisión en monedas de céntimos.
 */
import { guardarAjuste, leerAjuste } from '../db/ajustes';
import { q, q1, run, tx, valor } from '../db/sqlite';
import { ErrorValidacion } from './estado';
import { fmtCantidad, fmtCantidadExacta, redondear } from './formato';
import { factorEurFecha } from './preferencias';

export const FIFO_EPSILON = 0.00000001;

/**
 * Tipos de movimiento. TRANSFER = traslado entre wallets de la MISMA cartera:
 * no es compra ni venta, no genera lotes FIFO ni los consume. Su cantidad
 * lleva signo: positiva = entrada a la cartera, negativa = salida (resta
 * posición); y queda fuera del cálculo fiscal.
 *
 * Dos usos más de TRANSFER, ambos con lotes reales (cada uno con SU fecha y precio
 * de compra originales, para que el FIFO posterior conserve la fecha fiscal):
 *  - Traspaso entre carteras (`cartera_destino_id` no nulo): consume los lotes de
 *    origen (`transfer_lots`) y crea en destino una compra por lote (`transfer_id`).
 *    Su cantidad negativa es solo informativa: la posición ya baja por los lotes.
 *  - Salida externa (destino nulo, con `transfer_lots`): igual, sin crear nada en destino.
 *  - Entrada externa: fila marcador con cantidad 0 cuyas compras hijas (`transfer_id`)
 *    son los lotes de origen que introdujo el usuario.
 */
export type TipoOp = 'BUY' | 'SELL' | 'TRANSFER';

export interface Operacion {
  id: number;
  cartera_id: number;
  coin_id: number;
  type: TipoOp;
  quantity: number;
  unit_price: number;
  fees: number;
  operation_date: string;
  notes: string | null;
  realized_profit: number | null;
  external_ref: string | null;
  created_at: string;
  cartera_destino_id: number | null;
  transfer_id: number | null;
}

export interface Lote {
  id: number;
  fecha: string;
  cantidad: number;
  precio: number;
  comision: number;
  restante: number;
  cartera: number;
}

/** Lote consumido por una venta, con los datos de su compra. */
export interface LoteVenta {
  sale_id: number;
  quantity: number;
  buy_id: number;
  operation_date: string;
  buy_price: number;
  buy_fees: number;
  buy_qty: number;
  /** Cartera de la compra (en modo global puede ser otra que la de la venta). */
  buy_cartera?: number;
  buy_cartera_nombre?: string;
}

export interface Posicion {
  cantidad: number;
  costeBase: number;
  precioMedio: number;
  /** Coste base en la moneda de visualización con el cambio de la fecha de cada compra (en USD = costeBase). */
  costeDisplay: number;
}

/** Lote de la vista de UNA cartera (su propio coste, no el fiscal). */
export interface LotePropio {
  cantidad: number;
  restante: number;
  precio: number;
  comision: number;
  /** Cambio EUR/USD del día de la compra: coste histórico en euros del lote (gráfico de evolución). */
  factorEur?: number;
}

/** FIFO dentro de una cartera: gasta `cantidad` de sus lotes más antiguos. */
export function consumirPropios(lotes: LotePropio[], cantidad: number): void {
  let pendiente = cantidad;
  for (const l of lotes) {
    if (pendiente <= FIFO_EPSILON) break;
    const c = Math.min(l.restante, pendiente);
    l.restante -= c;
    pendiente -= c;
  }
}

/**
 * Cantidad y coste (comisiones prorrateadas) de lo que queda en los lotes.
 * Con `factorDe` el coste de cada lote se divide entre su factor (coste
 * histórico en otra moneda, p. ej. euros al cambio de SU fecha de compra);
 * la cantidad no se divide.
 */
export function resumenPropios(lotes: LotePropio[], factorDe?: (l: LotePropio) => number): { qty: number; coste: number } {
  let qty = 0;
  let coste = 0;
  for (const l of lotes) {
    if (l.restante <= FIFO_EPSILON) continue;
    qty += l.restante;
    const f = factorDe ? factorDe(l) || 1 : 1;
    coste += (l.restante * l.precio + (l.cantidad > 0 ? l.comision * (l.restante / l.cantidad) : 0)) / f;
  }
  return { qty, coste };
}

const r8 = (n: number) => redondear(n, 8);
/** Precios unitarios: 12 decimales, para monedas de céntimos (PEPE, SHIB…). */
const rPrecio = (n: number) => redondear(n, 12);

/**
 * FIFO global (criterio de Hacienda, una sola persona): las ventas de CUALQUIER cartera consumen las
 * compras más antiguas de TODAS las carteras. Los lotes (sale_lots) y el beneficio realizado se guardan
 * así, y solo sirven a lo fiscal. La posición de cada cartera (cantidad y precio medio) es otra vista:
 * sus propias compras (las recibidas por traspaso traen el precio de su lote), gastadas por sus propias
 * ventas y salidas, así que cada cartera tiene su precio medio.
 */

/** Lotes de compra con cantidad restante, en orden FIFO (carteraId null = todas las carteras). */
export function lotesDisponibles(carteraId: number | null, coinId: number): Lote[] {
  return q<{ id: number; cartera_id: number; quantity: number; unit_price: number; fees: number; operation_date: string; restante: number }>(
    `SELECT * FROM (
       SELECT o.id, o.cartera_id, o.quantity, o.unit_price, o.fees, o.operation_date,
              o.quantity - COALESCE((SELECT SUM(quantity) FROM sale_lots WHERE buy_id = o.id), 0)
                         - COALESCE((SELECT SUM(quantity) FROM transfer_lots WHERE buy_id = o.id), 0) AS restante
       FROM operations o
       WHERE o.coin_id = ? AND o.type = 'BUY'${carteraId !== null ? ' AND o.cartera_id = ?' : ''}
     ) WHERE restante > ?
     ORDER BY operation_date, id`,
    carteraId !== null ? [coinId, carteraId, FIFO_EPSILON] : [coinId, FIFO_EPSILON],
  ).map(f => ({
    id: Number(f.id),
    fecha: f.operation_date,
    cantidad: Number(f.quantity),
    precio: Number(f.unit_price),
    comision: Number(f.fees),
    restante: Number(f.restante),
    cartera: Number(f.cartera_id),
  }));
}

/**
 * Lo que se puede traspasar a otra cartera: todo su saldo, aunque parte de sus lotes ya se haya asignado
 * a ventas de otras carteras (esa parte viaja sin lote).
 */
export function cantidadTraspasable(carteraId: number, coinId: number): number {
  return obtenerPosicion(carteraId, coinId).cantidad;
}

/**
 * Unidades que salieron de la cartera en traspasos sin lote propio que las respaldara (sus lotes ya estaban
 * asignados a ventas de otras carteras). Se deduce de `cantidad − lotes traspasados`.
 */
function excesoSalidas(carteraId: number, coinId: number): number {
  let exceso = 0;
  for (const t of q<{ quantity: number; lotes: number }>(
    `SELECT t.quantity, COALESCE((SELECT SUM(quantity) FROM transfer_lots WHERE transfer_id = t.id), 0) AS lotes
     FROM operations t
     WHERE t.cartera_id = ? AND t.coin_id = ? AND t.type = 'TRANSFER'
       AND (t.cartera_destino_id IS NOT NULL OR EXISTS (SELECT 1 FROM transfer_lots WHERE transfer_id = t.id))`,
    [carteraId, coinId],
  )) {
    const x = -Number(t.quantity) - Number(t.lotes);
    if (x > 1e-7) exceso += x;
  }
  return exceso;
}

/** Saldo real de una cartera: compras − ventas ± traspasos entre carteras (sin las transferencias con signo). */
function saldoCompraVenta(carteraId: number, coinId: number): number {
  const base = Number(valor(
    `SELECT COALESCE(SUM(CASE type WHEN 'BUY' THEN quantity ELSE -quantity END), 0)
            - COALESCE((SELECT SUM(tl.quantity) FROM transfer_lots tl JOIN operations t ON t.id = tl.transfer_id
                        WHERE t.cartera_id = ? AND t.coin_id = ?), 0)
     FROM operations WHERE cartera_id = ? AND coin_id = ? AND type IN ('BUY','SELL')`,
    [carteraId, coinId, carteraId, coinId],
  ));
  // Unidades recibidas por traspaso sin lote (hijas TRANSFER de un traspaso) y enviadas sin lote propio
  const llegadasSinLote = Number(valor(
    "SELECT COALESCE(SUM(quantity), 0) FROM operations WHERE cartera_id = ? AND coin_id = ? AND type = 'TRANSFER' AND transfer_id IS NOT NULL",
    [carteraId, coinId],
  ));
  return base + llegadasSinLote - excesoSalidas(carteraId, coinId);
}

/**
 * Cantidad disponible para vender en la cartera: su saldo compras − ventas (nunca más de lo que queda en
 * los lotes de todas las carteras).
 */
export function cantidadDisponible(carteraId: number, coinId: number): number {
  const global = lotesDisponibles(null, coinId).reduce((s, l) => s + l.restante, 0);
  return Math.max(0, Math.min(saldoCompraVenta(carteraId, coinId), global));
}

/** Registra una compra (nuevo lote). Devuelve el id creado. */
export function registrarCompra(
  carteraId: number, coinId: number, cantidad: number, precio: number, comision: number,
  fecha: string, notas: string | null = null, refExterna: string | null = null,
): number {
  return run(
    `INSERT INTO operations (cartera_id, coin_id, type, quantity, unit_price, fees, operation_date, notes, external_ref)
     VALUES (?, ?, 'BUY', ?, ?, ?, ?, ?, ?)`,
    [carteraId, coinId, r8(cantidad), rPrecio(precio), r8(comision), fecha, notas, refExterna],
  ).id;
}

/**
 * Registra una transferencia entre wallets de la misma cartera. La cantidad
 * lleva signo: positiva = entrada, negativa = salida. Queda fuera del FIFO
 * (no crea lote ni consume), pero mueve la posición y el coste base.
 */
export function registrarTransferencia(
  carteraId: number, coinId: number, cantidad: number, precio: number, comision: number,
  fecha: string, notas: string | null = null, refExterna: string | null = null,
): number {
  return run(
    `INSERT INTO operations (cartera_id, coin_id, type, quantity, unit_price, fees, operation_date, notes, external_ref)
     VALUES (?, ?, 'TRANSFER', ?, ?, ?, ?, ?, ?)`,
    [carteraId, coinId, r8(cantidad), rPrecio(precio), r8(Math.max(0, comision)), fecha, notas, refExterna],
  ).id;
}

/** Compra creada por un traspaso o una entrada externa, ligada a su fila TRANSFER. */
function insertarCompraTransferida(
  carteraId: number, coinId: number, cantidad: number, precio: number, comision: number,
  fecha: string, notas: string | null, transferId: number,
): void {
  run(
    `INSERT INTO operations (cartera_id, coin_id, type, quantity, unit_price, fees, operation_date, notes, transfer_id)
     VALUES (?, ?, 'BUY', ?, ?, ?, ?, ?, ?)`,
    [carteraId, coinId, r8(cantidad), rPrecio(precio), r8(comision), fecha, notas, transferId],
  );
}

/**
 * Traspasa `cantidad` a otra cartera conservando el FIFO: consume los lotes de
 * origen (más antiguos primero, registrados en `transfer_lots`) y crea en destino
 * una compra POR LOTE con la fecha y el precio originales de ese lote. Así, una
 * cantidad que sale de varias compras llega como varias compras con sus fechas.
 * `fecha` (y la comisión de red) solo describen el movimiento: no son fiscales.
 * Con `destinoId` null es una SALIDA externa (a una cartera fuera de la app):
 * consume los mismos lotes pero no crea nada en ningún sitio.
 * `comisionMoneda` (unidades de la propia moneda, solo con destino): la comisión se
 * pagó en la misma moneda. `cantidad` es lo que sale de la cartera; las primeras
 * `comisionMoneda` unidades (lotes más antiguos) se pierden y a destino llega el resto.
 */
export function registrarTransferenciaCartera(
  origenId: number, destinoId: number | null, coinId: number, cantidad: number,
  fecha: string, comisionRed: number, notas: string | null = null, comisionMoneda = 0,
): { id: number; lotes: { buy_id: number; fecha: string; precio: number; cantidad: number }[] } {
  if (cantidad <= FIFO_EPSILON) {
    throw new ErrorValidacion('La cantidad debe ser mayor que cero.');
  }
  if (comisionMoneda < 0 || (comisionMoneda > 0 && (destinoId === null || comisionMoneda >= cantidad - FIFO_EPSILON))) {
    throw new ErrorValidacion('La comisión en la misma moneda debe ser menor que la cantidad enviada.');
  }
  if (comisionMoneda > 0) {
    notas = [notas, 'Comisión pagada en la misma moneda: ' + fmtCantidadExacta(comisionMoneda) + ' (llegan ' + fmtCantidadExacta(cantidad - comisionMoneda) + ')']
      .filter(Boolean).join(' · ');
  }
  if (destinoId !== null) {
    if (destinoId === origenId) {
      throw new ErrorValidacion('La cartera destino debe ser distinta de la de origen.');
    }
    if (!q1('SELECT id FROM carteras WHERE id = ?', [destinoId])) {
      throw new ErrorValidacion('La cartera destino no existe.');
    }
  }

  return tx(() => {
    // Siempre los lotes libres propios de la cartera (más antiguos primero), también con el FIFO global
    const lotes = lotesDisponibles(origenId, coinId);
    const disponible = cantidadTraspasable(origenId, coinId);
    if (cantidad > disponible + FIFO_EPSILON) {
      throw new ErrorValidacion('No tienes suficientes unidades: solo hay ' + fmtCantidad(disponible) + ' disponibles.');
    }
    const usados: { lote: Lote; consumir: number }[] = [];
    let pendiente = cantidad;
    let coste = 0;
    for (const l of lotes) {
      if (pendiente <= FIFO_EPSILON) {
        break;
      }
      const consumir = Math.min(l.restante, pendiente);
      usados.push({ lote: l, consumir });
      coste += consumir * l.precio;
      pendiente -= consumir;
    }
    // Con el FIFO global la cantidad puede superar los lotes propios libres: el resto viaja sin lote,
    // valorado al precio medio que tiene la cartera de origen.
    const sinLote = Math.max(0, pendiente);
    const precioSinLote = sinLote > FIFO_EPSILON ? obtenerPosicion(origenId, coinId).precioMedio : 0;
    coste += sinLote * precioSinLote;

    const nombreOrigen = String(valor('SELECT nombre FROM carteras WHERE id = ?', [origenId]));
    const id = run(
      `INSERT INTO operations (cartera_id, coin_id, type, quantity, unit_price, fees, operation_date, notes, cartera_destino_id)
       VALUES (?, ?, 'TRANSFER', ?, ?, ?, ?, ?, ?)`,
      [origenId, coinId, -r8(cantidad), rPrecio(coste / cantidad), r8(Math.max(0, comisionRed)), fecha, notas, destinoId],
    ).id;
    let perdida = comisionMoneda; // la comisión en especie sale de los lotes más antiguos
    for (const { lote, consumir } of usados) {
      run('INSERT INTO transfer_lots (transfer_id, buy_id, quantity) VALUES (?, ?, ?)', [id, lote.id, r8(consumir)]);
      if (destinoId === null) {
        continue;
      }
      const cedido = Math.min(consumir, perdida);
      perdida -= cedido;
      const llega = consumir - cedido;
      if (llega <= FIFO_EPSILON) {
        continue;
      }
      const comision = lote.cantidad > 0 ? lote.comision * (llega / lote.cantidad) : 0;
      insertarCompraTransferida(
        destinoId, coinId, llega, lote.precio, comision, lote.fecha,
        'Recibido por traspaso desde «' + nombreOrigen + '» (op #' + id + ')', id,
      );
    }
    if (destinoId !== null && sinLote > FIFO_EPSILON) {
      const llega = sinLote - Math.max(0, perdida); // lo que quede de la comisión en especie tras agotar los lotes
      if (llega > FIFO_EPSILON) {
        run(
          `INSERT INTO operations (cartera_id, coin_id, type, quantity, unit_price, fees, operation_date, notes, transfer_id)
           VALUES (?, ?, 'TRANSFER', ?, ?, 0, ?, ?, ?)`,
          [destinoId, coinId, r8(llega), rPrecio(precioSinLote), fecha,
            'Recibido por traspaso desde «' + nombreOrigen + '» (op #' + id + '), sin lote propio', id],
        );
      }
    }
    return { id, lotes: usados.map(u => ({ buy_id: u.lote.id, fecha: u.lote.fecha, precio: u.lote.precio, cantidad: r8(u.consumir) })) };
  });
}

/**
 * Entrada externa: el saldo llega de fuera de la app y procede de varias compras.
 * Cada lote de origen (fecha de compra, cantidad, precio) se guarda como una compra
 * normal —vendible por FIFO— colgada de una fila TRANSFER marcador (cantidad 0, no
 * altera la posición) que lleva la fecha de la operación.
 */
export function registrarEntradaExterna(
  carteraId: number, coinId: number,
  lotes: { fecha: string; cantidad: number; precio: number; comision: number }[],
  fechaOperacion: string, notas: string | null = null,
): number {
  if (lotes.length === 0) {
    throw new ErrorValidacion('Añade al menos un lote de origen.');
  }
  for (const l of lotes) {
    if (!(l.cantidad > FIFO_EPSILON)) throw new ErrorValidacion('La cantidad de cada lote debe ser mayor que cero.');
    if (!(l.precio >= 0)) throw new ErrorValidacion('El precio de cada lote no puede ser negativo.');
  }
  return tx(() => {
    const total = lotes.reduce((s, l) => s + l.cantidad, 0);
    const precioMedio = lotes.reduce((s, l) => s + l.cantidad * l.precio, 0) / total;
    const marcador = run(
      `INSERT INTO operations (cartera_id, coin_id, type, quantity, unit_price, fees, operation_date, notes)
       VALUES (?, ?, 'TRANSFER', 0, ?, 0, ?, ?)`,
      [carteraId, coinId, rPrecio(precioMedio), fechaOperacion, notas],
    ).id;
    const nota = 'Entrada externa (recibida el ' + fechaOperacion.slice(0, 10) + ')';
    for (const l of lotes) {
      insertarCompraTransferida(carteraId, coinId, l.cantidad, l.precio, Math.max(0, l.comision), l.fecha, nota, marcador);
    }
    return marcador;
  });
}

/**
 * Registra una venta aplicando FIFO en una transacción.
 * Beneficio = Σ [consumido × (precio_venta − precio_compra) − comisión_compra_prorrateada] − comisión_venta
 */
export function registrarVenta(
  carteraId: number, coinId: number, cantidad: number, precioVenta: number, comisionVenta: number,
  fecha: string, notas: string | null = null, refExterna: string | null = null,
): { id: number; beneficio: number; lotes: { buy_id: number; fecha: string; precio: number; cantidad: number }[] } {
  if (cantidad <= FIFO_EPSILON) {
    throw new ErrorValidacion('La cantidad debe ser mayor que cero.');
  }
  if (precioVenta <= 0) {
    throw new ErrorValidacion('El precio debe ser mayor que cero.');
  }
  comisionVenta = Math.max(0, comisionVenta);

  return tx(() => {
    const lotes = lotesDisponibles(null, coinId);
    const disponible = cantidadDisponible(carteraId, coinId);
    if (cantidad > disponible + FIFO_EPSILON) {
      throw new ErrorValidacion('No tienes suficientes unidades: solo hay ' + fmtCantidad(disponible) + ' disponibles.');
    }

    const ventaId = run(
      `INSERT INTO operations (cartera_id, coin_id, type, quantity, unit_price, fees, operation_date, notes, external_ref)
       VALUES (?, ?, 'SELL', ?, ?, ?, ?, ?, ?)`,
      [carteraId, coinId, r8(cantidad), rPrecio(precioVenta), r8(comisionVenta), fecha, notas, refExterna],
    ).id;

    let pendiente = cantidad;
    let beneficio = -comisionVenta;
    const usados: { buy_id: number; fecha: string; precio: number; cantidad: number }[] = [];

    for (const l of lotes) {
      if (pendiente <= FIFO_EPSILON) {
        break;
      }
      const consumir = Math.min(l.restante, pendiente);
      run('INSERT INTO sale_lots (sale_id, buy_id, quantity) VALUES (?, ?, ?)', [ventaId, l.id, r8(consumir)]);

      const feeProrrateada = l.cantidad > 0 ? l.comision * (consumir / l.cantidad) : 0;
      beneficio += consumir * (precioVenta - l.precio) - feeProrrateada;
      usados.push({ buy_id: l.id, fecha: l.fecha, precio: l.precio, cantidad: consumir });
      pendiente -= consumir;
    }

    run('UPDATE operations SET realized_profit = ? WHERE id = ?', [r8(beneficio), ventaId]);
    return { id: ventaId, beneficio: r8(beneficio), lotes: usados };
  });
}

/**
 * Simula una venta AHORA sin guardar nada: lotes FIFO que consumiría y
 * beneficio en USD (mismo cálculo que registrarVenta). `faltan` > 0 si no
 * hay unidades suficientes.
 */
export function simularVenta(
  coinId: number, cantidad: number, precioVenta: number, comisionVenta: number,
): { lotes: LoteVenta[]; beneficio: number; faltan: number } {
  const comision = Math.max(0, comisionVenta);
  let pendiente = cantidad;
  let beneficio = -comision;
  const lotes: LoteVenta[] = [];
  for (const l of lotesDisponibles(null, coinId)) {
    if (pendiente <= FIFO_EPSILON) {
      break;
    }
    const consumir = Math.min(l.restante, pendiente);
    const feeProrrateada = l.cantidad > 0 ? l.comision * (consumir / l.cantidad) : 0;
    beneficio += consumir * (precioVenta - l.precio) - feeProrrateada;
    lotes.push({
      sale_id: 0, quantity: consumir, buy_id: l.id, operation_date: l.fecha,
      buy_price: l.precio, buy_fees: l.comision, buy_qty: l.cantidad, buy_cartera: l.cartera,
    });
    pendiente -= consumir;
  }
  return { lotes, beneficio, faltan: pendiente > FIFO_EPSILON ? pendiente : 0 };
}

/** Cantidad de una compra ya consumida por ventas o por traspasos a otra cartera. */
function consumidoDeCompra(buyId: number): number {
  return Number(valor(
    `SELECT COALESCE((SELECT SUM(quantity) FROM sale_lots WHERE buy_id = ?), 0)
          + COALESCE((SELECT SUM(quantity) FROM transfer_lots WHERE buy_id = ?), 0)`,
    [buyId, buyId],
  ));
}

const MSG_LOTE_CONSUMIDO = 'hay ventas que ya consumieron parte de este lote o transferencias que lo movieron. Borra primero esas operaciones.';

/**
 * Elimina una operación. Una VENTA se borra con sus lotes; una COMPRA solo
 * si ninguna venta ni traspaso ha consumido parte del lote. Un traspaso entre
 * carteras o una entrada externa se borra con las compras que creó, solo si
 * ninguna ha sido consumida a su vez.
 */
export function eliminarOperacion(opId: number, carteraId: number | null = null): void {
  tx(() => {
    const op = q1<{ id: number; type: TipoOp; cartera_id: number }>(
      'SELECT id, type, cartera_id FROM operations WHERE id = ?', [opId],
    );
    if (!op) {
      throw new ErrorValidacion('La operación no existe.');
    }
    if (carteraId !== null && Number(op.cartera_id) !== carteraId) {
      throw new ErrorValidacion('La operación no pertenece a la cartera activa.');
    }
    if (op.type === 'BUY' && consumidoDeCompra(opId) > FIFO_EPSILON) {
      throw new ErrorValidacion('No se puede borrar la compra: ' + MSG_LOTE_CONSUMIDO);
    }
    if (op.type === 'TRANSFER') {
      const hijas = q<{ id: number }>('SELECT id FROM operations WHERE transfer_id = ?', [opId]);
      if (hijas.some(h => consumidoDeCompra(Number(h.id)) > FIFO_EPSILON)) {
        throw new ErrorValidacion('No se puede borrar la transferencia: las compras que creó ya se usaron (' + MSG_LOTE_CONSUMIDO + ')');
      }
      run('DELETE FROM operations WHERE transfer_id = ?', [opId]);
    }
    run('DELETE FROM operations WHERE id = ?', [opId]);
  });
}

/**
 * Actualiza una operación (importes ya en USD). Invalida realized_profit:
 * el llamador debe invocar recalcularFifo() después.
 */
export function actualizarOperacion(
  opId: number, cantidad: number, precio: number, comision: number, fecha: string,
  notas: string | null = null, tipo: TipoOp | null = null, carteraId: number | null = null,
): void {
  // Las transferencias admiten cantidad negativa (salida); el resto, positiva.
  if (tipo === 'TRANSFER') {
    if (Math.abs(cantidad) <= FIFO_EPSILON) {
      throw new ErrorValidacion('La cantidad no puede ser cero.');
    }
  } else if (cantidad <= FIFO_EPSILON) {
    throw new ErrorValidacion('La cantidad debe ser mayor que cero.');
  }
  if (precio < 0 || (precio === 0 && tipo !== 'BUY')) {
    throw new ErrorValidacion('El precio debe ser mayor que cero (solo una compra puede tener coste 0: fork, airdrop…).');
  }
  if (tipo !== null && tipo !== 'BUY' && tipo !== 'SELL' && tipo !== 'TRANSFER') {
    throw new ErrorValidacion('Tipo de operación no válido.');
  }

  tx(() => {
    const op = q1<{
      id: number; cartera_id: number; type: TipoOp; quantity: number; operation_date: string;
    }>('SELECT id, cartera_id, type, quantity, operation_date FROM operations WHERE id = ?', [opId]);
    if (!op) {
      throw new ErrorValidacion('La operación no existe.');
    }
    if (carteraId !== null && Number(op.cartera_id) !== carteraId) {
      throw new ErrorValidacion('La operación no pertenece a la cartera activa.');
    }
    // Una compra cuyo lote ya financió ventas no puede pasar a transferencia:
    // dejaría ventas sin cobertura FIFO (borrar antes esas ventas).
    if (tipo === 'TRANSFER' && op.type === 'BUY') {
      const consumido = Number(valor('SELECT COALESCE(SUM(quantity), 0) FROM sale_lots WHERE buy_id = ?', [opId]));
      if (consumido > FIFO_EPSILON) {
        throw new ErrorValidacion(
          'No se puede convertir en transferencia: hay ventas que ya consumieron parte de esta compra. Borra primero esas ventas.',
        );
      }
    }
    // Un lote ya traspasado a otra cartera queda congelado (cantidad y fecha): las
    // compras que se crearon allí heredaron esos datos y ningún recálculo las corrige.
    if (op.type === 'BUY') {
      const traspasado = Number(valor('SELECT COALESCE(SUM(quantity), 0) FROM transfer_lots WHERE buy_id = ?', [opId]));
      if (traspasado > FIFO_EPSILON
        && (tipo === 'TRANSFER' || r8(cantidad) !== Number(op.quantity) || fecha.slice(0, 16) !== String(op.operation_date).slice(0, 16))) {
        throw new ErrorValidacion(
          'No se puede cambiar la cantidad ni la fecha de esta compra: parte del lote se traspasó a otra cartera. '
          + 'Borra antes esa transferencia.',
        );
      }
    }
    // Un traspaso, una salida o una entrada externa no se edita: se borra y se vuelve a crear.
    if (op.type === 'TRANSFER'
      && Number(valor(
        'SELECT (SELECT COUNT(*) FROM transfer_lots WHERE transfer_id = ?) + (SELECT COUNT(*) FROM operations WHERE transfer_id = ?)',
        [opId, opId],
      )) > 0) {
      throw new ErrorValidacion('Un traspaso, una salida o una entrada externa no se puede editar: bórralo y vuelve a crearlo.');
    }
    let sql = 'UPDATE operations SET quantity = ?, unit_price = ?, fees = ?, operation_date = ?, notes = ?';
    const params: (string | number | null)[] = [r8(cantidad), rPrecio(precio), r8(Math.max(0, comision)), fecha, notas];
    if (tipo !== null) {
      sql += ', type = ?';
      params.push(tipo);
    }
    sql += ', realized_profit = NULL WHERE id = ?';
    params.push(opId);
    run(sql, params);
  });
}

/** Posición actual de la cartera: cantidad, coste base (comisiones prorrateadas) y precio medio propios. */
export function obtenerPosicion(carteraId: number, coinId: number): Posicion {
  // Repite las operaciones de esta cartera: compras y llegadas por traspaso abren lote (a la fecha del
  // traspaso, como en el gráfico); ventas y salidas gastan sus lotes más antiguos.
  const lotes: LotePropio[] = [];
  for (const o of q<{ type: TipoOp; quantity: number; unit_price: number; fees: number; operation_date: string; transfer_id: number | null; salida: number }>(
    `SELECT o.type, o.quantity, o.unit_price, o.fees, o.operation_date, o.transfer_id,
            (o.cartera_destino_id IS NOT NULL OR EXISTS (SELECT 1 FROM transfer_lots tl WHERE tl.transfer_id = o.id)) AS salida
     FROM operations o LEFT JOIN operations t ON t.id = o.transfer_id
     WHERE o.cartera_id = ? AND o.coin_id = ?
     ORDER BY COALESCE(t.operation_date, o.operation_date), o.id`,
    [carteraId, coinId],
  )) {
    const qn = Number(o.quantity);
    if (o.type === 'BUY' || (o.type === 'TRANSFER' && o.transfer_id !== null)) {
      lotes.push({
        cantidad: qn, restante: qn, precio: Number(o.unit_price), comision: Number(o.fees), factorEur: factorEurFecha(o.operation_date),
      });
    } else if (o.type === 'SELL') {
      consumirPropios(lotes, qn);
    } else if (o.type === 'TRANSFER' && Number(o.salida) === 1) {
      consumirPropios(lotes, -qn);
    }
  }
  const propios = resumenPropios(lotes);
  let cantidad = propios.qty;
  let coste = propios.coste;
  let costeDisplay = resumenPropios(lotes, l => l.factorEur ?? 1).coste;
  // Las transferencias mueven la posición con signo (+entrada, −salida) sin
  // tocar los lotes FIFO: su importe entra o sale del coste base y su
  // comisión siempre lo encarece.
  for (const t of q<{ quantity: number; unit_price: number; fees: number; operation_date: string }>(
    `SELECT quantity, unit_price, fees, operation_date
     FROM operations
     WHERE cartera_id = ? AND coin_id = ? AND type = 'TRANSFER'
       AND cartera_destino_id IS NULL AND transfer_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM transfer_lots tl WHERE tl.transfer_id = operations.id)`,
    [carteraId, coinId],
  )) {
    const importe = Number(t.quantity) * Number(t.unit_price) + Number(t.fees);
    cantidad += Number(t.quantity);
    coste += importe;
    costeDisplay += importe / (factorEurFecha(t.operation_date) || 1);
  }
  if (cantidad <= FIFO_EPSILON) {
    return { cantidad: 0, costeBase: 0, precioMedio: 0, costeDisplay: 0 };
  }
  return { cantidad, costeBase: coste, precioMedio: coste / cantidad, costeDisplay };
}

/** Beneficio FIFO acumulado (USD) de una cartera, opcionalmente por moneda. */
export function beneficioRealizado(carteraId: number, coinId: number | null = null): number {
  return coinId === null
    ? Number(valor("SELECT COALESCE(SUM(realized_profit), 0) FROM operations WHERE type = 'SELL' AND cartera_id = ?", [carteraId]))
    : Number(valor(
      "SELECT COALESCE(SUM(realized_profit), 0) FROM operations WHERE type = 'SELL' AND cartera_id = ? AND coin_id = ?",
      [carteraId, coinId],
    ));
}

export interface ItemResumen {
  id: number;
  symbol: string;
  nombre: string;
  pair: string;
  qty: number;
  costeBase: number;
  /** Coste en la moneda de visualización al cambio del día de cada compra (en USD = costeBase). */
  costeDisplay: number;
  precioMedio: number;
  precioGuardado: number | null;
  numOps: number;
  realizado: number;
}

/** Resumen de la cartera para el dashboard (USD). */
export function resumenCartera(carteraId: number): { conPosicion: ItemResumen[]; resto: ItemResumen[] } {
  const monedas = q<{ id: number; symbol: string; name: string; binance_pair: string; last_price: number | null }>(
    'SELECT * FROM coins WHERE active = 1 ORDER BY sort_order, symbol',
  );
  const conPosicion: ItemResumen[] = [];
  const resto: ItemResumen[] = [];
  for (const m of monedas) {
    const id = Number(m.id);
    const pos = obtenerPosicion(carteraId, id);
    const item: ItemResumen = {
      id,
      symbol: m.symbol,
      nombre: m.name,
      pair: m.binance_pair,
      qty: pos.cantidad,
      costeBase: pos.costeBase,
      costeDisplay: pos.costeDisplay,
      precioMedio: pos.precioMedio,
      precioGuardado: m.last_price !== null ? Number(m.last_price) : null,
      numOps: Number(valor('SELECT COUNT(*) FROM operations WHERE cartera_id = ? AND coin_id = ?', [carteraId, id])),
      realizado: beneficioRealizado(carteraId, id),
    };
    (item.qty > FIFO_EPSILON ? conPosicion : resto).push(item);
  }
  return { conPosicion, resto };
}

/**
 * Recalcula el FIFO canónico de una moneda: reproduce cronológicamente las operaciones de TODAS las
 * carteras y reasigna los lotes consumidos por cada venta (una venta puede consumir una compra de
 * otra cartera), así que cualquier cambio rehace los lotes de la moneda en todas ellas.
 */
export function recalcularFifo(coinId: number): { ventas: number; avisos: string[] } {
  return tx(() => {
    const ops = q<Operacion>('SELECT * FROM operations WHERE coin_id = ? ORDER BY operation_date, id', [coinId]);

    run('DELETE FROM sale_lots WHERE sale_id IN (SELECT id FROM operations WHERE coin_id = ?)', [coinId]);

    const cola: { opId: number; cantidad: number; restante: number; precio: number; comision: number }[] = [];
    let recalculadas = 0;
    const avisos: string[] = [];

    for (const op of ops) {
      if (op.type === 'BUY') {
        cola.push({
          opId: Number(op.id),
          cantidad: Number(op.quantity),
          restante: Number(op.quantity),
          precio: Number(op.unit_price),
          comision: Number(op.fees),
        });
        continue;
      }
      if (op.type === 'TRANSFER') {
        // Fuera del FIFO: no crea lote ni consume; solo se asegura de no arrastrar beneficio.
        run('UPDATE operations SET realized_profit = NULL WHERE id = ?', [Number(op.id)]);
        // Un traspaso o salida externa sí saca del origen los lotes que registró (transfer_lots):
        // se reproducen en su fecha para que las ventas posteriores no los vuelvan a consumir.
        for (const t of q<{ buy_id: number; quantity: number }>('SELECT buy_id, quantity FROM transfer_lots WHERE transfer_id = ?', [Number(op.id)])) {
          const lote = cola.find(l => l.opId === Number(t.buy_id));
          if (lote) lote.restante -= Number(t.quantity);
        }
        continue;
      }

      let pendiente = Number(op.quantity);
      let beneficio = -Number(op.fees);
      const opId = Number(op.id);

      for (const lote of cola) {
        if (pendiente <= FIFO_EPSILON) {
          break;
        }
        if (lote.restante <= FIFO_EPSILON) {
          continue;
        }
        const consumir = Math.min(lote.restante, pendiente);
        run('INSERT INTO sale_lots (sale_id, buy_id, quantity) VALUES (?, ?, ?)', [opId, lote.opId, r8(consumir)]);

        const feeProrr = lote.cantidad > 0 ? lote.comision * (consumir / lote.cantidad) : 0;
        beneficio += consumir * (Number(op.unit_price) - lote.precio) - feeProrr;
        lote.restante -= consumir;
        pendiente -= consumir;
      }

      if (pendiente > FIFO_EPSILON) {
        avisos.push('Venta #' + opId + ' (' + op.operation_date + '): faltaron '
          + fmtCantidad(pendiente) + ' unidades para cubrir el FIFO completo.');
      }
      run('UPDATE operations SET realized_profit = ? WHERE id = ?', [r8(beneficio), opId]);
      recalculadas++;
    }
    return { ventas: recalculadas, avisos };
  });
}

/** Recalcula el FIFO de TODAS las monedas y carteras. Todo o nada. */
export function recalcularTodo(): { ventas: number; avisos: string[] } {
  return tx(() => {
    const res = { ventas: 0, avisos: [] as string[] };
    for (const f of q<{ coin_id: number }>('SELECT DISTINCT coin_id FROM operations')) {
      const r = recalcularFifo(Number(f.coin_id));
      res.ventas += r.ventas;
      res.avisos.push(...r.avisos);
    }
    guardarAjuste('fifo_calculado', 'global');
    return res;
  });
}

/**
 * Al arrancar: si los lotes guardados se calcularon por cartera (versión anterior o copia restaurada),
 * recalcula todo en global. null si ya cuadraba.
 */
export function sincronizarModoFifo(): { ventas: number; avisos: string[] } | null {
  return leerAjuste('fifo_calculado') === 'global' ? null : recalcularTodo();
}

/** Lotes consumidos por un conjunto de ventas, agrupados por venta. */
export function lotesDeVentas(idsVenta: number[]): Map<number, LoteVenta[]> {
  const mapa = new Map<number, LoteVenta[]>();
  if (idsVenta.length === 0) {
    return mapa;
  }
  // Por bloques para no superar el límite de parámetros de SQLite
  for (let i = 0; i < idsVenta.length; i += 500) {
    const bloque = idsVenta.slice(i, i + 500);
    const filas = q<LoteVenta>(
      `SELECT sl.sale_id, sl.quantity, b.id AS buy_id, b.operation_date,
              b.unit_price AS buy_price, b.fees AS buy_fees, b.quantity AS buy_qty,
              b.cartera_id AS buy_cartera, car.nombre AS buy_cartera_nombre
       FROM sale_lots sl
       JOIN operations b ON b.id = sl.buy_id
       JOIN carteras car ON car.id = b.cartera_id
       WHERE sl.sale_id IN (${bloque.map(() => '?').join(',')})
       ORDER BY b.operation_date, b.id`,
      bloque,
    );
    for (const l of filas) {
      const k = Number(l.sale_id);
      if (!mapa.has(k)) mapa.set(k, []);
      mapa.get(k)!.push(l);
    }
  }
  return mapa;
}

/**
 * Beneficio de un lote consumido, en la moneda de visualización:
 * q × (precio_venta / f_venta − precio_compra / f_compra) − comisión_compra_prorrateada / f_compra
 */
export function beneficioLote(precioVenta: number, fVenta: number, l: LoteVenta): number {
  return Number(l.quantity) * precioVenta / fVenta - costeLote(l);
}

/** Valor de adquisición de un lote consumido (con su comisión prorrateada), al cambio del día de compra. */
export function costeLote(l: LoteVenta): number {
  const fLote = factorEurFecha(String(l.operation_date));
  const qn = Number(l.quantity);
  const feeLote = Number(l.buy_qty) > 0 ? Number(l.buy_fees) * (qn / Number(l.buy_qty)) : 0;
  return (qn * Number(l.buy_price) + feeLote) / fLote;
}

/**
 * Beneficio FISCAL de una venta en la moneda de visualización: valor de
 * transmisión − valor de adquisición, cada uno con el cambio de SU fecha.
 * En USD coincide exactamente con realized_profit.
 *
 * NOTA: la versión PHP multiplicaba la comisión de compra ya prorrateada
 * otra vez por la cantidad vendida (q × (precio + comisión·q/cantidad)),
 * lo que falseaba el resultado siempre que había comisiones de compra.
 */
export function beneficioFiscalVenta(
  venta: { unit_price: number; fees: number; operation_date: string },
  lotes: LoteVenta[],
): number {
  const fVenta = factorEurFecha(String(venta.operation_date));
  let ganancia = -Number(venta.fees) / fVenta;
  for (const l of lotes) {
    ganancia += beneficioLote(Number(venta.unit_price), fVenta, l);
  }
  return ganancia;
}

/**
 * Desglose del beneficio fiscal de una venta en dos efectos (misma moneda de
 * visualización; solo aporta información en EUR, en USD el cambio es 0):
 *  - `precio`: q × (precio_venta − precio_compra) / f_compra − comisiones/f_compra:
 *    todo valorado al cambio del día de la COMPRA (lo que ganaría si el EUR/USD no cambiara).
 *  - `cambio`: q × precio_venta × (1/f_venta − 1/f_compra): el ingreso revalorado
 *    al cambio del día de la venta.
 * La suma es exactamente beneficioFiscalVenta (beneficioLote descompuesto).
 */
export function desgloseBeneficioDivisa(
  venta: { unit_price: number; fees: number; operation_date: string },
  lotes: LoteVenta[],
): { precio: number; cambio: number } {
  const fVenta = factorEurFecha(String(venta.operation_date)) || 1;
  let precio = -Number(venta.fees) / fVenta;
  let cambio = 0;
  for (const l of lotes) {
    const fLote = factorEurFecha(String(l.operation_date)) || 1;
    const qn = Number(l.quantity);
    const feeLote = Number(l.buy_qty) > 0 ? Number(l.buy_fees) * (qn / Number(l.buy_qty)) : 0;
    precio += qn * (Number(venta.unit_price) - Number(l.buy_price)) / fLote - feeLote / fLote;
    cambio += qn * Number(venta.unit_price) * (1 / fVenta - 1 / fLote);
  }
  return { precio, cambio };
}

/** Beneficio fiscal acumulado de las ventas de una cartera (opcionalmente de una moneda). */
export function sumarRealizadoFiscal(carteraId: number, coinId: number | null = null): number {
  return realizadoFiscal(carteraId, coinId).beneficio;
}

/**
 * Realizado de las ventas de una cartera (0 = todas) y, opcionalmente, de una
 * moneda: beneficio fiscal, valor de adquisición de los lotes vendidos y el
 * % sobre ese coste (null si no hay coste).
 */
export function realizadoFiscal(carteraId: number, coinId: number | null = null): { beneficio: number; coste: number; pct: number | null } {
  let sql = "SELECT id, unit_price, fees, operation_date FROM operations WHERE type = 'SELL'";
  const params: number[] = [];
  if (carteraId !== 0) {
    sql += ' AND cartera_id = ?';
    params.push(carteraId);
  }
  if (coinId !== null) {
    sql += ' AND coin_id = ?';
    params.push(coinId);
  }
  const ventas = q<{ id: number; unit_price: number; fees: number; operation_date: string }>(sql, params);
  const lotes = lotesDeVentas(ventas.map(v => Number(v.id)));
  let beneficio = 0;
  let coste = 0;
  for (const v of ventas) {
    const ls = lotes.get(Number(v.id)) ?? [];
    beneficio += beneficioFiscalVenta(v, ls);
    for (const l of ls) coste += costeLote(l);
  }
  return { beneficio, coste, pct: coste > 1e-8 ? (beneficio / coste) * 100 : null };
}
