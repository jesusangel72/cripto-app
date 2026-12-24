/**
 * Evolución diaria del valor de una cartera frente a lo invertido (coste
 * base), reproduciendo sus operaciones en memoria con el mismo criterio que
 * obtenerPosicion(): lotes propios de la cartera + transferencias con signo.
 * Los precios salen de la caché de cierres diarios (asegurarCierres pide los
 * que falten por rangos, con pocas peticiones). El valor usa el cierre de
 * cada día; el invertido queda congelado al cambio de la FECHA DE CADA
 * COMPRA (criterio de Hacienda), así que no flota con el EUR/USD diario.
 */
import { q } from '../db/sqlite';
import { asegurarCierres, cierreEnCache } from './binance';
import { estado } from './estado';
import { hoyYmd, sumarDias } from './fechas';
import { consumirPropios, FIFO_EPSILON, resumenPropios, type LotePropio, type TipoOp } from './fifo';
import { factorDisplay, factorEurFecha } from './preferencias';

export type PeriodoCartera = '1S' | '1M' | '6M' | '1A' | 'TODO';

export interface PuntoCartera {
  fecha: string;
  valor: number;
  invertido: number;
  /** Dinero puesto de verdad: compras − cobros de ventas (negativo si ya se ha sacado más de lo metido). */
  aportado: number;
}

export interface OpHistorico {
  /** Cartera de la fila: en la vista «Todas» cada cartera conserva sus propios lotes. */
  cartera_id?: number;
  coin_id: number;
  par: string;
  type: TipoOp;
  quantity: number;
  unit_price: number;
  fees: number;
  operation_date: string;
  /** false = operación ajena a la cartera: se ignora (cada cartera tiene sus propios lotes y precio medio). */
  propia?: boolean;
  /**
   * Traspaso entre carteras (o salida externa): mueve el saldo de la cartera en la fecha del traspaso,
   * no en la de compra de los lotes que viajan. Las compras que crea en destino llegan con esta marca.
   */
  traspaso?: boolean;
}

const DIAS: Record<Exclude<PeriodoCartera, 'TODO'>, number> = { '1S': 7, '1M': 30, '6M': 182, '1A': 365 };
const MAX_DIARIOS = 400;

/** Fechas del eje: diarias desde `desde` hasta `hasta` (semanales si son demasiadas; siempre incluye `hasta`). */
export function fechasSerie(desde: string, hasta: string): string[] {
  const todas: string[] = [];
  for (let d = desde; d <= hasta; d = sumarDias(d, 1)) todas.push(d);
  if (todas.length <= MAX_DIARIOS) return todas;
  const semanales = todas.filter((_, i) => i % 7 === 0);
  if (semanales[semanales.length - 1] !== hasta) semanales.push(hasta);
  return semanales;
}

/**
 * Cálculo puro de la serie: para cada fecha, cantidad × precio de cada moneda
 * (valor, reexpresado con el cierre de ese día) y coste base (invertido) en
 * la moneda de visualización con el cambio de la fecha de cada operación.
 * Sin precio de un día se usa el último conocido; sin ninguno, el coste.
 * Cada cartera lleva sus propios lotes: sus compras y llegadas por traspaso los abren,
 * y sus ventas y salidas gastan los más antiguos, igual que obtenerPosicion().
 */
export function calcularSerie(
  ops: OpHistorico[],
  fechas: string[],
  precio: (par: string, fecha: string) => number | null,
  factorDia: (fecha: string) => number,
  factorOp: (fechaOp: string) => number,
): PuntoCartera[] {
  const porPosicion = new Map<string, OpHistorico[]>(); // cartera + moneda
  for (const o of ops) {
    const clave = (o.cartera_id ?? 0) + '|' + o.coin_id;
    if (!porPosicion.has(clave)) porPosicion.set(clave, []);
    porPosicion.get(clave)!.push(o);
  }
  const valor = fechas.map(() => 0);
  const invertido = fechas.map(() => 0);
  const aportado = fechas.map(() => 0);

  for (const lista of porPosicion.values()) {
    lista.sort((a, b) => (a.operation_date < b.operation_date ? -1 : a.operation_date > b.operation_date ? 1 : 0));
    const par = lista[0].par;
    const lotes: LotePropio[] = [];
    let transQty = 0;
    let transEur = 0; // traspaso externo: coste histórico (cambio de la fecha del movimiento)
    let i = 0;
    let ultimoPrecio: number | null = null;
    let neto = 0;
    const costeActual = () => transEur + resumenPropios(lotes, l => l.factorEur ?? 1).coste;

    fechas.forEach((fecha, k) => {
      // Aplica las operaciones hasta el final de ese día
      const fin = fecha + ' 23:59:59';
      for (; i < lista.length && lista[i].operation_date <= fin; i++) {
        const o = lista[i];
        if (o.propia === false) continue;
        const qn = Number(o.quantity);
        // Compras y ventas mueven dinero; los traspasos solo llevan consigo el coste de sus lotes
        const esCompra = o.type === 'BUY' && !o.traspaso;
        const antes = o.type === 'TRANSFER' || o.traspaso ? costeActual() : null;
        if (esCompra || o.type === 'SELL') {
          const importe = esCompra
            ? qn * Number(o.unit_price) + Number(o.fees)
            : -(Math.abs(qn) * Number(o.unit_price) - Number(o.fees));
          neto += importe / (factorOp(o.operation_date) || 1);
        }
        if (o.type === 'TRANSFER' && !o.traspaso) {
          transQty += qn;
          transEur += (qn * Number(o.unit_price) + Number(o.fees)) / (factorOp(o.operation_date) || 1);
        } else if (o.type === 'SELL' || (o.type === 'TRANSFER' && qn < 0)) {
          consumirPropios(lotes, Math.abs(qn));
        } else if (qn > 0) {
          lotes.push({
            cantidad: qn,
            restante: qn,
            precio: Number(o.unit_price),
            comision: Number(o.fees),
            factorEur: factorOp(o.operation_date) || undefined,
          });
        }
        if (antes !== null) neto += costeActual() - antes;
      }
      const propios = resumenPropios(lotes, l => l.factorEur ?? 1);
      const qty = transQty + propios.qty;
      const costeEur = transEur + propios.coste;
      aportado[k] += neto; // antes del corte: una moneda vendida entera sigue contando
      if (qty <= FIFO_EPSILON) return;
      const p = precio(par, fecha);
      if (p !== null && p > 0) ultimoPrecio = p;
      const f = factorDia(fecha) || 1;
      // Sin precio conocido aún, el valor es el coste histórico: valor − invertido = 0 (sin P/L inventado)
      valor[k] += ultimoPrecio !== null ? (qty * ultimoPrecio) / f : costeEur;
      invertido[k] += costeEur;
    });
  }
  return fechas.map((fecha, k) => ({ fecha, valor: valor[k], invertido: invertido[k], aportado: aportado[k] }));
}

/** Serie de la cartera para el periodo, en la moneda de visualización. El último punto (hoy) usa el precio actual. carteraId 0 = agregado de todas. */
export async function serieCartera(carteraId: number, periodo: PeriodoCartera): Promise<PuntoCartera[]> {
  // Un traspaso o una entrada externa mueven el saldo en la FECHA DEL MOVIMIENTO: las monedas no estaban en la
  // cartera antes (su histórico está en la cartera de origen, o fuera de la app). Cada lote que llega abre su
  // posición ese día, con el precio de su lote:
  //  - compras que crea un traspaso en destino (y su parte sin lote): llegan el día del traspaso;
  //  - lotes de una entrada externa: sus filas de compra no cuentan (propia = false) y llegan, además, como
  //    filas de traspaso el día de la entrada.
  // carteraId 0 = vista agregada de TODAS las carteras: sin filtro por cartera y `propia` ya no
  // depende de la cartera. Los lotes NO se mezclan: cada cartera calcula los suyos (como las tarjetas)
  // y la serie es la suma; un traspaso sale de la de origen y entra en la de destino.
  const todas = carteraId === 0;
  const ops = q<Omit<OpHistorico, 'propia' | 'traspaso'> & { last_price: number | null; propia: number; traspaso: number }>(
    `SELECT * FROM (
       SELECT o.cartera_id, o.coin_id, c.binance_pair AS par, c.last_price,
              CASE WHEN t.cartera_destino_id IS NOT NULL THEN 'TRANSFER' ELSE o.type END AS type,
              o.quantity, o.unit_price, o.fees,
              CASE WHEN t.cartera_destino_id IS NOT NULL THEN t.operation_date ELSE o.operation_date END AS operation_date,
              ${todas ? '(t.id IS NULL OR t.cartera_destino_id IS NOT NULL)' : '(o.cartera_id = ? AND (t.id IS NULL OR t.cartera_destino_id IS NOT NULL))'} AS propia,
              (t.cartera_destino_id IS NOT NULL
               OR (o.type = 'TRANSFER' AND (o.cartera_destino_id IS NOT NULL
                   OR EXISTS (SELECT 1 FROM transfer_lots tl WHERE tl.transfer_id = o.id)))) AS traspaso,
              o.id AS id
       FROM operations o JOIN coins c ON c.id = o.coin_id
       LEFT JOIN operations t ON t.id = o.transfer_id
       ${todas ? '' : 'WHERE o.cartera_id = ?'}
       UNION ALL
       SELECT o.cartera_id, o.coin_id, c.binance_pair, c.last_price, 'TRANSFER', o.quantity, o.unit_price, o.fees, t.operation_date, 1, 1, o.id
       FROM operations o JOIN coins c ON c.id = o.coin_id
       JOIN operations t ON t.id = o.transfer_id AND t.cartera_destino_id IS NULL
       WHERE ${todas ? '' : 'o.cartera_id = ? AND '}o.type = 'BUY'
     ) ORDER BY operation_date, id`,
    todas ? [] : [carteraId, carteraId, carteraId],
  ).map(o => ({ ...o, propia: Number(o.propia) === 1, traspaso: Number(o.traspaso) === 1 }));
  const propias = ops.filter(o => o.propia);
  if (propias.length === 0) return [];

  const hoy = hoyYmd();
  const primera = propias[0].operation_date.slice(0, 10);
  let desde = periodo === 'TODO' ? primera : sumarDias(hoy, -DIAS[periodo]);
  if (desde < primera) desde = primera;
  if (desde > hoy) desde = hoy;
  const fechas = fechasSerie(desde, hoy);
  const historicas = fechas.slice(0, -1); // hoy: precio actual, no cierre

  const pares = [...new Set(ops.map(o => o.par))];
  // El invertido usa el cambio de la FECHA DE CADA OPERACIÓN: en EUR hay que asegurar
  // también los cierres EURUSDT de operaciones anteriores al periodo dibujado.
  const fechasOps = [...new Set(ops.map(o => o.operation_date.slice(0, 10)))];
  if (historicas.length > 0) {
    const pendientes = pares.map(p => asegurarCierres(p, historicas));
    if (estado.moneda === 'EUR') pendientes.push(asegurarCierres('EURUSDT', [...fechasOps, ...historicas]));
    // Sin conexión: se pinta con lo que haya en caché
    await Promise.allSettled(pendientes);
  }

  const actual = new Map(ops.map(o => [o.par, o.last_price !== null ? Number(o.last_price) : null]));
  // Cambio EUR de cada fecha del eje para el VALOR (sin cierre ese día: el anterior conocido;
  // hoy: el actual). El INVERTIDO usa en cambio el de la fecha de cada operación (factorOp).
  const factores = new Map<string, number>();
  let ultimo = factorDisplay();
  for (const fecha of fechas) {
    if (estado.moneda === 'USD') {
      factores.set(fecha, 1);
      continue;
    }
    const c = fecha === hoy ? factorDisplay() : cierreEnCache('EURUSDT', fecha)?.usdt;
    if (c && c > 0) ultimo = c;
    factores.set(fecha, ultimo);
  }
  return calcularSerie(
    ops,
    fechas,
    (par, fecha) => (fecha === hoy ? actual.get(par) ?? null : cierreEnCache(par, fecha)?.usdt ?? null),
    fecha => factores.get(fecha) ?? 1,
    fechaOp => factores.get(fechaOp.slice(0, 10)) ?? factorEurFecha(fechaOp),
  );
}
