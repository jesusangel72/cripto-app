import { beforeEach, describe, expect, it } from 'vitest';
import { registrarCompra, registrarVenta } from '../src/core/fifo';
import { guardarCreditoFiscal } from '../src/core/fiscal';
import {
  cuotaAhorro, guardarOtros, guardarTramos, integrarAhorro, leerOtros, leerTramos, planFiscal, simularPlan, tramosPorDefecto, validarTramos,
} from '../src/core/planificacion';
import { carteraActual } from '../src/core/preferencias';
import { bdNueva, idMoneda } from './bd';

describe('planificación fiscal', () => {
  let btc: number;
  beforeEach(async () => {
    await bdNueva();
    const c = carteraActual().id;
    btc = idMoneda('BTC');
    registrarCompra(c, btc, 1, 50000, 0, '2022-01-01 10:00:00');
    registrarVenta(c, btc, 0.5, 30000, 0, '2022-06-01 10:00:00'); // pérdida 2022: −10.000
    registrarCompra(c, btc, 1, 20000, 0, '2023-01-01 10:00:00');
  });

  const venta = (cantidad: number) => ({ coinId: btc, symbol: 'BTC', cantidad, precio: 60000, comision: 0 });

  it('las ventas simuladas consumen los lotes que dejaron las anteriores', () => {
    const [a, b] = simularPlan([venta(1), venta(0.5)], '2026-03-01 10:00:00');
    // 0,5 del lote de 50.000 y 0,5 del de 20.000; la segunda, solo lo que queda del de 20.000
    expect(a.beneficio).toBeCloseTo(0.5 * 10000 + 0.5 * 40000, 8);
    expect(b.beneficio).toBeCloseTo(0.5 * 40000, 8);
    expect(b.lotes.map(l => l.quantity)).toEqual([0.5]);
    expect(simularPlan([venta(2)], '2026-03-01 10:00:00')[0].faltan).toBeCloseTo(0.5, 8);
  });

  it('el crédito de 2022 se aplica, queda margen libre y caduca en 2026', () => {
    const pequena = planFiscal(2026, 5000);
    expect(pequena.totalCredito).toBeCloseTo(10000, 8);
    expect(pequena.totalAplicable).toBeCloseTo(5000, 8);
    expect(pequena.baseImponible).toBeCloseTo(0, 8);
    expect(pequena.margenLibre).toBeCloseTo(5000, 8);
    expect(pequena.creditoPerdido).toBeCloseTo(5000, 8); // 2022 = anio − 4

    const grande = planFiscal(2026, 25000);
    expect(grande.baseImponible).toBeCloseTo(15000, 8);
    expect(grande.margenLibre).toBe(0);
    expect(grande.creditoPerdido).toBe(0);
    expect(planFiscal(2025, 0).creditoPerdido).toBe(0); // en 2025 el crédito de 2022 aún no caduca
  });

  it('respeta el crédito restante guardado por el usuario', () => {
    guardarCreditoFiscal(2022, 4000);
    const p = planFiscal(2026, 25000);
    expect(p.totalCredito).toBeCloseTo(4000, 8);
    expect(p.baseImponible).toBeCloseTo(21000, 8);
  });

  it('la cuota aplica la escala por tramos', () => {
    const t = tramosPorDefecto(2026);
    const c = cuotaAhorro(60000, t);
    expect(c.cuota).toBeCloseTo(6000 * 0.19 + 44000 * 0.21 + 10000 * 0.23, 8);
    expect(c.tipoMarginal).toBe(23);
    expect(cuotaAhorro(400000, t).cuota).toBeCloseTo(101880, 8);
    expect(cuotaAhorro(0, t).cuota).toBe(0);
  });

  it('un saldo negativo compensa como mucho el 25 % del positivo de la otra clase', () => {
    expect(integrarAhorro(-1000, 2000)).toEqual({ base: 1500, compensado: 500, arrastre: 500 });
    expect(integrarAhorro(2000, -1000)).toEqual({ base: 1500, compensado: 500, arrastre: 500 });
    expect(integrarAhorro(-100, 2000)).toEqual({ base: 1900, compensado: 100, arrastre: 0 });
    expect(integrarAhorro(-100, -50)).toEqual({ base: 0, compensado: 0, arrastre: 150 });
  });

  it('guarda y valida tramos y otros ingresos por ejercicio', () => {
    expect(leerTramos(2026)).toEqual(tramosPorDefecto(2026));
    const propios = [{ hasta: 10000, tipo: 20 }, { hasta: null, tipo: 25 }];
    expect(validarTramos(propios)).toBeNull();
    expect(validarTramos([{ hasta: 100, tipo: 20 }, { hasta: 50, tipo: 25 }, { hasta: null, tipo: 30 }])).not.toBeNull();
    expect(validarTramos([{ hasta: 100, tipo: 20 }])).not.toBeNull();
    guardarTramos(2026, propios);
    expect(leerTramos(2026)).toEqual(propios);
    expect(leerTramos(2025)).toEqual(tramosPorDefecto(2025));
    guardarTramos(2026, null);
    expect(leerTramos(2026)).toEqual(tramosPorDefecto(2026));
    const o = { id: 1, tipo: 'gp' as const, concepto: 'Acciones', importe: -250.5 };
    guardarOtros(2026, [o]);
    expect(leerOtros(2026)).toEqual([o]);
    expect(leerOtros(2025)).toEqual([]);
  });

  it('la cuota incluye otros ingresos, retenciones y el crédito manual; el plan se compara con no hacer nada', () => {
    const base = planFiscal(2026, 25000, []);
    expect(base.baseAhorro).toBeCloseTo(15000, 8);
    expect(base.cuota).toBeCloseTo(6000 * 0.19 + 9000 * 0.21, 8); // 3.030
    expect(base.cuotaSinPlan).toBe(0); // sin ventas no hay base: el plan cuesta toda la cuota

    const conOtros = planFiscal(2026, 25000, [{ id: 1, tipo: 'credito', concepto: 'Acciones 2023', importe: 500 }]);
    expect(conOtros.otrosCreditos).toEqual({ credito: 500, aplicable: 500 });
    expect(conOtros.cuota).toBeCloseTo(6000 * 0.19 + 8500 * 0.21, 8);

    const holgado = planFiscal(2026, 5000, [
      { id: 1, tipo: 'gp', concepto: 'Acciones', importe: 3000 },
      { id: 2, tipo: 'rcm', concepto: 'Dividendos', importe: 1000 },
      { id: 3, tipo: 'ret', concepto: 'Retención', importe: 200 },
    ]);
    expect(holgado.baseImponible).toBeCloseTo(0, 8); // 8.000 de ganancias, 10.000 de crédito
    expect(holgado.baseAhorro).toBeCloseTo(1000, 8); // solo los dividendos
    expect(holgado.cuota).toBeCloseTo(190, 8);
    expect(holgado.aIngresar).toBeCloseTo(-10, 8);
    expect(holgado.margenLibre).toBeCloseTo(2000, 8);

    // Pérdida en acciones mayor que la ganancia cripto, con dividendos: compensa el 25 % de los dividendos
    const cruzada = planFiscal(2026, 1000, [
      { id: 1, tipo: 'gp', concepto: 'Acciones', importe: -5000 },
      { id: 2, tipo: 'rcm', concepto: 'Dividendos', importe: 2000 },
    ]);
    expect(cruzada.saldoGp).toBeCloseTo(-4000, 8);
    expect(cruzada.compensacionCruzada).toBeCloseTo(500, 8);
    expect(cruzada.arrastre).toBeCloseTo(3500, 8);
    expect(cruzada.baseAhorro).toBeCloseTo(1500, 8);
  });
});
