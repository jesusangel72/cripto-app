/**
 * Planificación fiscal: crédito fiscal aplicable en el ejercicio, efecto de ventas SIMULADAS sobre el
 * resultado del año y cuota estimada de la base del ahorro (tramos y otros ingresos editables, por ejercicio).
 * Las ventas simuladas no se guardan. Los importes van en la moneda de visualización (la página fuerza
 * EUR); el cálculo del crédito repite a propósito el de la página Fiscal.
 */
import { guardarAjuste, leerAjuste } from '../db/ajustes';
import { beneficioFiscalVenta, FIFO_EPSILON, lotesDisponibles, type Lote, type LoteVenta } from './fifo';
import { creditosFiscales, resultadosAnteriores, resumenFiscal } from './fiscal';
import { factorEurFecha } from './preferencias';

/** Venta planificada. `precio` y `comision` en la moneda de visualización. */
export interface VentaPlan {
  coinId: number;
  symbol: string;
  cantidad: number;
  precio: number;
  comision: number;
}

export interface VentaSimulada extends VentaPlan {
  beneficio: number;
  lotes: LoteVenta[];
  /** Cantidad que no se pudo cubrir con lotes (0 si todo bien). */
  faltan: number;
}

/**
 * Simula las ventas EN ORDEN, cada una sobre los lotes que dejaron las anteriores
 * (FIFO global, como una venta real), y devuelve su beneficio fiscal.
 */
export function simularPlan(plan: VentaPlan[], fecha: string): VentaSimulada[] {
  const pools = new Map<number, Lote[]>();
  const f = factorEurFecha(fecha);
  return plan.map(v => {
    if (!pools.has(v.coinId)) pools.set(v.coinId, lotesDisponibles(null, v.coinId));
    let pendiente = v.cantidad;
    const lotes: LoteVenta[] = [];
    for (const l of pools.get(v.coinId)!) {
      if (pendiente <= FIFO_EPSILON) break;
      const consumir = Math.min(l.restante, pendiente);
      if (consumir <= FIFO_EPSILON) continue;
      l.restante -= consumir;
      pendiente -= consumir;
      lotes.push({
        sale_id: 0, quantity: consumir, buy_id: l.id, operation_date: l.fecha,
        buy_price: l.precio, buy_fees: l.comision, buy_qty: l.cantidad, buy_cartera: l.cartera,
      });
    }
    const beneficio = beneficioFiscalVenta({ unit_price: v.precio * f, fees: v.comision * f, operation_date: fecha }, lotes);
    return { ...v, beneficio, lotes, faltan: pendiente > FIFO_EPSILON ? pendiente : 0 };
  });
}

/** Tramo de la escala del ahorro: tipo (%) hasta ese importe acumulado; `hasta: null` = sin límite (el último). */
export interface Tramo {
  hasta: number | null;
  tipo: number;
}

/**
 * Escala del ahorro por defecto (estatal + autonómica, orientativa: edítala si cambia la normativa o tu comunidad).
 * 2025 en adelante: último tramo del 30 %; antes, del 28 %.
 */
export function tramosPorDefecto(anio: number): Tramo[] {
  return [
    { hasta: 6000, tipo: 19 }, { hasta: 50000, tipo: 21 }, { hasta: 200000, tipo: 23 },
    { hasta: 300000, tipo: 27 }, { hasta: null, tipo: anio >= 2025 ? 30 : 28 },
  ];
}

/** null si la escala es válida; si no, el motivo. */
export function validarTramos(t: Tramo[]): string | null {
  if (t.length === 0) return 'Debe haber al menos un tramo.';
  let previo = 0;
  for (let i = 0; i < t.length; i++) {
    if (!Number.isFinite(t[i].tipo) || t[i].tipo < 0 || t[i].tipo > 100) return 'El tipo de cada tramo debe estar entre 0 y 100.';
    const hasta = t[i].hasta;
    if (i === t.length - 1) {
      if (hasta !== null) return 'El último tramo no tiene límite superior.';
    } else if (hasta === null || !Number.isFinite(hasta) || hasta <= previo) {
      return 'Los límites de los tramos deben ser crecientes.';
    } else {
      previo = hasta;
    }
  }
  return null;
}

type ClaveMapa = 'plan_tramos' | 'plan_otros';

function leerMapa(clave: ClaveMapa): Record<string, unknown> {
  try {
    const m = JSON.parse(leerAjuste(clave));
    return m && typeof m === 'object' && !Array.isArray(m) ? m : {};
  } catch {
    return {};
  }
}

function guardarEnMapa(clave: ClaveMapa, anio: number, valor: unknown | null): void {
  const m = leerMapa(clave);
  if (valor === null) delete m[anio];
  else m[anio] = valor;
  guardarAjuste(clave, JSON.stringify(m));
}

/** Escala del ejercicio: la editada por el usuario o la de por defecto. */
export function leerTramos(anio: number): Tramo[] {
  const t = leerMapa('plan_tramos')[anio] as Tramo[] | undefined;
  return Array.isArray(t) && validarTramos(t) === null ? t : tramosPorDefecto(anio);
}

/** Guarda la escala del ejercicio; `null` restaura la de por defecto. */
export function guardarTramos(anio: number, tramos: Tramo[] | null): void {
  guardarEnMapa('plan_tramos', anio, tramos);
}

/**
 * Otros importes que afectan a la base del ahorro, introducidos a mano (EUR):
 *  - gp: ganancia (+) o pérdida (−) patrimonial de otras transmisiones: se suma al resultado de las criptomonedas.
 *  - rcm: rendimiento del capital mobiliario (dividendos, intereses; − si hay gastos o pérdidas).
 *  - credito: pérdidas patrimoniales de otros ejercicios aún por compensar (positivo): se usan tras las de la tabla.
 *  - ret: retenciones y pagos a cuenta ya practicados (positivo): se restan de la cuota.
 */
export type TipoOtro = 'gp' | 'rcm' | 'credito' | 'ret';

export interface Otro {
  id: number;
  tipo: TipoOtro;
  concepto: string;
  importe: number;
}

export const TIPOS_OTRO: Record<TipoOtro, string> = {
  gp: 'Ganancia/pérdida patrimonial (acciones, fondos…)',
  rcm: 'Rendimiento del capital mobiliario (dividendos, intereses…)',
  credito: 'Pérdidas pendientes de otros ejercicios',
  ret: 'Retenciones y pagos a cuenta ya practicados',
};

export function leerOtros(anio: number): Otro[] {
  const l = leerMapa('plan_otros')[anio];
  return Array.isArray(l)
    ? (l as Otro[]).filter(o => o && o.tipo in TIPOS_OTRO && Number.isFinite(o.importe))
    : [];
}

export function guardarOtros(anio: number, otros: Otro[]): void {
  guardarEnMapa('plan_otros', anio, otros.length ? otros : null);
}

export interface LineaTramo {
  desde: number;
  hasta: number | null;
  tipo: number;
  base: number;
  cuota: number;
}

/** Cuota de una base del ahorro con una escala progresiva. */
export function cuotaAhorro(base: number, tramos: Tramo[]): { cuota: number; tipoMedio: number; tipoMarginal: number; lineas: LineaTramo[] } {
  let desde = 0;
  let cuota = 0;
  let marginal = tramos[0]?.tipo ?? 0;
  const lineas: LineaTramo[] = [];
  for (const t of tramos) {
    const parte = Math.max(0, Math.min(base, t.hasta ?? Infinity) - desde);
    if (parte > 0) marginal = t.tipo;
    lineas.push({ desde, hasta: t.hasta, tipo: t.tipo, base: parte, cuota: (parte * t.tipo) / 100 });
    cuota += (parte * t.tipo) / 100;
    desde = t.hasta ?? desde;
  }
  return { cuota, tipoMedio: base > 0 ? (cuota / base) * 100 : 0, tipoMarginal: marginal, lineas };
}

/** Un saldo negativo de una clase compensa como máximo este porcentaje del saldo positivo de la otra. */
const LIMITE_CRUZADA = 0.25;

/**
 * Integra el saldo de ganancias patrimoniales (ya tras el crédito) con el de rendimientos del capital
 * mobiliario: el negativo de uno compensa hasta el 25 % del positivo del otro; el resto se arrastra 4 años.
 */
export function integrarAhorro(gp: number, rcm: number): { base: number; compensado: number; arrastre: number } {
  if (gp < 0 && rcm > 0) {
    const c = Math.min(-gp, rcm * LIMITE_CRUZADA);
    return { base: rcm - c, compensado: c, arrastre: -gp - c };
  }
  if (rcm < 0 && gp > 0) {
    const c = Math.min(-rcm, gp * LIMITE_CRUZADA);
    return { base: gp - c, compensado: c, arrastre: -rcm - c };
  }
  return { base: Math.max(gp, 0) + Math.max(rcm, 0), compensado: 0, arrastre: Math.max(-gp, 0) + Math.max(-rcm, 0) };
}

export interface FilaCredito {
  anio: number;
  n_ventas: number;
  ganancia: number;
  perdida: number;
  resultado: number;
  /** Crédito restante guardado por el usuario (o la pérdida del año si nunca lo tocó). */
  credito: number;
  /** Parte que se compensa con el saldo proyectado del ejercicio (del más antiguo al más reciente). */
  aplicable: number;
  /** Lo que queda sin compensar tras aplicarlo. */
  sobrante: number;
  /** Último ejercicio en que se puede usar este crédito: lo que sobre se pierde. */
  caduca: boolean;
}

export interface PlanFiscal {
  anio: number;
  resultadoReal: number;
  resultadoSimulado: number;
  /** Criptomonedas: realizado + simulado. */
  resultadoProyectado: number;
  filas: FilaCredito[];
  /** Créditos de la tabla + otros créditos manuales. */
  totalCredito: number;
  totalAplicable: number;
  /** Crédito manual (pérdidas de otros ejercicios), aplicado tras el de la tabla. */
  otrosCreditos: { credito: number; aplicable: number };
  /** Ganancia patrimonial adicional que aún se podría realizar sin tributar (crédito + pérdida del año). */
  margenLibre: number;
  /** Saldo de ganancias patrimoniales (criptos + otras) tras compensar el crédito. */
  baseImponible: number;
  /** Crédito del ejercicio que caduca con este ejercicio y no se llega a compensar. */
  creditoPerdido: number;
  otrasGp: number;
  rcm: number;
  retenciones: number;
  /** Cripto proyectado + otras ganancias/pérdidas patrimoniales, antes de compensar el crédito. */
  saldoGp: number;
  /** Saldo negativo de una clase compensado con el positivo de la otra (límite 25 %). */
  compensacionCruzada: number;
  /** Pérdida que no se pudo compensar este año (arrastrable 4 años). */
  arrastre: number;
  /** Base liquidable del ahorro estimada. */
  baseAhorro: number;
  cuota: number;
  /** Cuota sin las ventas simuladas: la diferencia es el impuesto que cuesta el plan. */
  cuotaSinPlan: number;
  tipoMedio: number;
  tipoMarginal: number;
  /** Cuota − retenciones (negativo = a devolver). */
  aIngresar: number;
  lineas: LineaTramo[];
}

/**
 * Plan fiscal del ejercicio `anio`: realizado + `resultadoSimulado` de ventas planificadas, más los
 * importes manuales `otros`, valorado con la escala `tramos`. Estimación orientativa, no una liquidación.
 */
export function planFiscal(
  anio: number, resultadoSimulado: number, otros: Otro[] = leerOtros(anio), tramos: Tramo[] = leerTramos(anio),
): PlanFiscal {
  const resultadoReal = resumenFiscal(anio).totales.resultado;
  const creditos = creditosFiscales();
  const anteriores = resultadosAnteriores(anio);
  const suma = (t: TipoOtro) => otros.filter(o => o.tipo === t).reduce((s, o) => s + o.importe, 0);
  const otrasGp = suma('gp');
  const rcm = suma('rcm');
  const retenciones = Math.max(0, suma('ret'));
  const creditoExtra = Math.max(0, suma('credito'));

  const calcular = (sim: number): PlanFiscal => {
    const resultadoProyectado = resultadoReal + sim;
    const saldoGp = resultadoProyectado + otrasGp;
    let porCompensar = Math.max(0, saldoGp);
    const filas: FilaCredito[] = anteriores.map(a => {
      const credito = a.resultado < 0 ? creditos.get(a.anio) ?? -a.resultado : 0;
      const aplicable = Math.min(credito, porCompensar);
      porCompensar -= aplicable;
      return { ...a, credito, aplicable, sobrante: credito - aplicable, caduca: a.anio === anio - 4 };
    });
    const extraAplicado = Math.min(creditoExtra, porCompensar);
    const totalCredito = filas.reduce((s, f) => s + f.credito, 0) + creditoExtra;
    const totalAplicable = filas.reduce((s, f) => s + f.aplicable, 0) + extraAplicado;
    const baseImponible = Math.max(0, saldoGp) - totalAplicable;
    const gpTrasCredito = saldoGp > 0 ? baseImponible : saldoGp;
    const integrado = integrarAhorro(gpTrasCredito, rcm);
    const c = cuotaAhorro(integrado.base, tramos);
    return {
      anio, resultadoReal, resultadoSimulado: sim, resultadoProyectado, filas, totalCredito, totalAplicable,
      otrosCreditos: { credito: creditoExtra, aplicable: extraAplicado },
      margenLibre: Math.max(0, totalCredito - saldoGp),
      baseImponible,
      creditoPerdido: filas.filter(f => f.caduca).reduce((s, f) => s + f.sobrante, 0),
      otrasGp, rcm, retenciones, saldoGp,
      compensacionCruzada: integrado.compensado, arrastre: integrado.arrastre,
      baseAhorro: integrado.base, cuota: c.cuota, cuotaSinPlan: 0, tipoMedio: c.tipoMedio, tipoMarginal: c.tipoMarginal,
      aIngresar: c.cuota - retenciones, lineas: c.lineas,
    };
  };

  const plan = calcular(resultadoSimulado);
  plan.cuotaSinPlan = resultadoSimulado === 0 ? plan.cuota : calcular(0).cuota;
  return plan;
}
