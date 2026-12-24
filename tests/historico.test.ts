import { describe, expect, it, vi } from 'vitest';
import { registrarCompra, registrarEntradaExterna, registrarTransferenciaCartera } from '../src/core/fifo';
import { calcularSerie, fechasSerie, serieCartera, type OpHistorico } from '../src/core/historico';
import { carteraActual } from '../src/core/preferencias';
import { run } from '../src/db/sqlite';
import { bdNueva, idMoneda } from './bd';

const op = (type: OpHistorico['type'], quantity: number, unit_price: number, fees: number, operation_date: string, par = 'BTCUSDT'): OpHistorico =>
  ({ coin_id: par === 'BTCUSDT' ? 1 : 2, par, type, quantity, unit_price, fees, operation_date });

describe('Evolución de la cartera', () => {
  it('un traspaso mueve el saldo en la fecha del traspaso: la cartera destino no tiene histórico anterior', () => {
    const fechas = ['2025-01-01', '2025-01-02', '2025-01-03'];
    const precio = () => 100;
    // Origen: compra el 01/01 y sale todo el 03/01 (traspaso, con lotes con fecha de compra antigua)
    const origen = [
      op('BUY', 2, 50, 0, '2025-01-01 10:00:00'),
      { ...op('TRANSFER', -2, 50, 0, '2025-01-03 10:00:00'), traspaso: true },
    ];
    // Destino: sus compras copiadas llegan con la fecha del traspaso, no con la de compra original
    const destino = [
      { ...op('TRANSFER', 2, 50, 0, '2025-01-03 10:00:00'), traspaso: true },
      { ...op('BUY', 2, 50, 0, '2025-01-01 10:00:00'), propia: false }, // el lote original, solo para los lotes globales
    ];
    const so = calcularSerie(origen, fechas, precio, () => 1, () => 1);
    const sd = calcularSerie(destino, fechas, precio, () => 1, () => 1);
    expect(so.map(p => p.valor)).toEqual([200, 200, 0]);
    expect(sd.map(p => p.valor)).toEqual([0, 0, 200]); // sin histórico antes del traspaso
    expect(so.map((p, k) => p.valor + sd[k].valor)).toEqual([200, 200, 200]); // el total nunca se duplica
  });

  it('traspasos y entradas externas empiezan en la fecha del movimiento, aunque sus lotes sean antiguos', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new Error('sin red'))); // sin precios: se pinta el coste
    await bdNueva();
    const btc = idMoneda('BTC');
    const a = carteraActual().id;
    const b = run("INSERT INTO carteras (nombre) VALUES ('B')").id;
    const d = run("INSERT INTO carteras (nombre) VALUES ('C')").id;
    const hoy = new Date().toISOString().slice(0, 10);
    const ayer = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    // A compra hace tiempo y traspasa a B ayer; C recibe una entrada externa hoy con un lote antiguo
    registrarCompra(a, btc, 1, 100, 0, '2024-01-01 10:00:00');
    registrarTransferenciaCartera(a, b, btc, 1, ayer + ' 10:00:00', 0);
    registrarEntradaExterna(d, btc, [{ fecha: '2023-05-01 10:00:00', cantidad: 2, precio: 50, comision: 0 }], hoy + ' 09:00:00');

    const sA = await serieCartera(a, 'TODO');
    const sB = await serieCartera(b, 'TODO');
    const sD = await serieCartera(d, 'TODO');
    expect(sA[0].fecha).toBe('2024-01-01');
    expect(sA[sA.length - 1].invertido).toBe(0); // salió entera
    expect(sB.map(p => p.fecha)).toEqual([ayer, hoy]); // sin histórico anterior al traspaso
    expect(sB[0].invertido).toBeGreaterThan(0);
    expect(sD.map(p => p.fecha)).toEqual([hoy]); // la entrada externa no aparece con la fecha de sus lotes
    expect(sD[0].invertido).toBeGreaterThan(0);
    vi.unstubAllGlobals();
  });

  it('fechas diarias; semanales si pasan de 400, siempre con el último día', () => {
    expect(fechasSerie('2025-01-30', '2025-02-02')).toEqual(['2025-01-30', '2025-01-31', '2025-02-01', '2025-02-02']);
    const largas = fechasSerie('2023-01-01', '2025-01-01');
    expect(largas.length).toBeLessThan(120);
    expect(largas[0]).toBe('2023-01-01');
    expect(largas[largas.length - 1]).toBe('2025-01-01');
  });

  it('valor e invertido reproducen compras, ventas FIFO y transferencias', () => {
    const ops = [
      op('BUY', 1, 100, 2, '2025-01-01 10:00:00'),
      op('BUY', 1, 200, 4, '2025-01-02 10:00:00'),
      op('SELL', 1.5, 300, 1, '2025-01-03 10:00:00'),
      op('TRANSFER', 2, 10, 0, '2025-01-03 12:00:00', 'ETHUSDT'),
    ];
    const precios: Record<string, number> = {
      'BTCUSDT|2025-01-01': 110, 'BTCUSDT|2025-01-02': 210, 'BTCUSDT|2025-01-03': 310,
      'ETHUSDT|2025-01-03': 12, 'ETHUSDT|2025-01-04': 15,
      // BTCUSDT sin cierre el día 4: se usa el último conocido (310)
    };
    const serie = calcularSerie(ops, ['2024-12-31', '2025-01-01', '2025-01-02', '2025-01-03', '2025-01-04'],
      (par, fecha) => precios[par + '|' + fecha] ?? null, () => 1, () => 1);

    expect(serie[0]).toEqual({ fecha: '2024-12-31', valor: 0, invertido: 0, aportado: 0 });
    expect(serie[1].valor).toBeCloseTo(110, 8);
    expect(serie[1].invertido).toBeCloseTo(102, 8);
    expect(serie[2].valor).toBeCloseTo(2 * 210, 8);
    expect(serie[2].invertido).toBeCloseTo(102 + 204, 8);
    // Tras vender 1,5 (FIFO): quedan 0,5 del 2.º lote (coste 0,5×200 + 4×0,5) + 2 ETH transferidos (2×10)
    expect(serie[3].invertido).toBeCloseTo(100 + 2 + 20, 8);
    // Aportado: 102 + 204 pagados − 449 cobrados (1,5×300 − 1) + 20 de la entrada externa
    expect(serie[3].aportado).toBeCloseTo(102 + 204 - 449 + 20, 8);
    expect(serie[3].valor).toBeCloseTo(0.5 * 310 + 2 * 12, 8);
    expect(serie[4].valor).toBeCloseTo(0.5 * 310 + 2 * 15, 8);
  });

  it('en «Todas», cada cartera vende sus propios lotes, no los más antiguos del conjunto', () => {
    const ops = [
      { ...op('BUY', 1, 100, 0, '2025-01-01 10:00:00'), cartera_id: 1 },
      { ...op('BUY', 1, 200, 0, '2025-01-02 10:00:00'), cartera_id: 2 },
      { ...op('SELL', 1, 300, 0, '2025-01-03 10:00:00'), cartera_id: 2 },
    ];
    const serie = calcularSerie(ops, ['2025-01-03'], () => 300, () => 1, () => 1);
    expect(serie[0].invertido).toBeCloseTo(100, 8); // queda el lote de la cartera 1
  });

  it('convierte a la moneda de visualización con el cambio de cada fecha', () => {
    const serie = calcularSerie([op('BUY', 1, 100, 0, '2025-01-01 00:00:00')], ['2025-01-01'], () => 120, () => 1.2, () => 1.2);
    expect(serie[0].valor).toBeCloseTo(100, 8);
    expect(serie[0].invertido).toBeCloseTo(100 / 1.2, 8);
  });

  it('el invertido queda congelado al cambio de la fecha de cada compra; solo el valor usa el cambio del día', () => {
    const factor = (f: string) => (f.slice(0, 10) === '2025-01-01' ? 1.2 : 1.3);
    const serie = calcularSerie([op('BUY', 1, 100, 0, '2025-01-01 10:00:00')], ['2025-01-01', '2025-01-02'], () => 120, factor, factor);
    expect(serie[0].invertido).toBeCloseTo(100 / 1.2, 8);
    expect(serie[1].invertido).toBeCloseTo(100 / 1.2, 8); // no flota con el EUR/USD de cada día
    expect(serie[1].valor).toBeCloseTo(120 / 1.3, 8); // el valor sí se reexpresa al cambio de cada día
  });
});
