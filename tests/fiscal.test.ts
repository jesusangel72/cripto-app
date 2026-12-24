import { beforeEach, describe, expect, it } from 'vitest';
import {
  cantidadDisponible, desgloseBeneficioDivisa, beneficioFiscalVenta, lotesDeVentas, obtenerPosicion, recalcularFifo, recalcularTodo, registrarCompra, registrarTransferenciaCartera, registrarVenta, simularVenta, sincronizarModoFifo,
} from '../src/core/fifo';
import { cantidadConSigno, csvFiscal, resumenFiscal, saldoFinAnio } from '../src/core/fiscal';
import { calcularSerie } from '../src/core/historico';
import { carteraActual, cambiarMoneda } from '../src/core/preferencias';
import { guardarAjuste } from '../src/db/ajustes';
import { run, valor } from '../src/db/sqlite';
import { bdNueva, idMoneda } from './bd';

const beneficio = (id: number) => Number(valor('SELECT realized_profit FROM operations WHERE id = ?', [id]));

describe('FIFO global', () => {
  let a: number;
  let b: number;
  let btc: number;
  let compraA: number;
  let compraB: number;
  let venta: number;
  beforeEach(async () => {
    await bdNueva();
    a = carteraActual().id;
    b = run("INSERT INTO carteras (nombre) VALUES ('Exchange')").id;
    btc = idMoneda('BTC');
    // Compra antigua en A (barata), compra reciente en B (cara), venta en B
    compraA = registrarCompra(a, btc, 1, 10000, 10, '2024-01-10 10:00:00');
    compraB = registrarCompra(b, btc, 1, 50000, 20, '2025-03-01 10:00:00');
    venta = registrarVenta(b, btc, 0.5, 60000, 5, '2025-06-01 10:00:00').id;
  });

  it('la venta de B consume la compra más antigua de cualquier cartera y guarda esos lotes', () => {
    const lotes = lotesDeVentas([venta]).get(venta)!;
    expect(lotes.map(l => [l.buy_id, l.quantity, l.buy_cartera, l.buy_cartera_nombre])).toEqual([[compraA, 0.5, a, 'Principal']]);
    // 0,5 × (60000 − 10000) − 10 × 0,5 − 5
    expect(beneficio(venta)).toBeCloseTo(25000 - 5 - 5, 8);
    expect(resumenFiscal(2025).totales.resultado).toBeCloseTo(24990, 8);
    expect(recalcularTodo()).toEqual({ ventas: 1, avisos: [] });
    expect(lotesDeVentas([venta]).get(venta)!.map(l => l.buy_id)).toEqual([compraA]);
  });

  it('cada cartera conserva su saldo real y su propio precio medio de compra', () => {
    const pA = obtenerPosicion(a, btc);
    const pB = obtenerPosicion(b, btc);
    expect(pA.cantidad).toBeCloseTo(1, 10); // A no ha vendido nada
    expect(pB.cantidad).toBeCloseTo(0.5, 10);
    // El FIFO fiscal gastó lote de A, pero la vista de cada cartera solo usa sus compras
    expect(pA.precioMedio).toBeCloseTo(10010, 6);
    expect(pB.precioMedio).toBeCloseTo(50020, 6);
    expect(pA.costeBase).toBeCloseTo(10010, 6);
    expect(pB.costeBase).toBeCloseTo(0.5 * 50020, 6);
    expect(cantidadDisponible(a, btc)).toBeCloseTo(1, 10);
    expect(cantidadDisponible(b, btc)).toBeCloseTo(0.5, 10);
  });

  it('una compra retrodatada en A reasigna las ventas de B', () => {
    const vieja = registrarCompra(a, btc, 1, 5000, 0, '2023-01-01 00:00:00');
    recalcularFifo(btc); // lo que hace la app tras dar de alta en A
    expect(lotesDeVentas([venta]).get(venta)!.map(l => l.buy_id)).toEqual([vieja]);
    expect(beneficio(venta)).toBeCloseTo(0.5 * 55000 - 5, 8);
  });

  it('vender y simular consumen primero las compras más antiguas de cualquier cartera', () => {
    const sim = simularVenta(btc, 0.5, 60000, 0);
    expect(sim.lotes.map(l => [l.buy_id, l.buy_cartera])).toEqual([[compraA, a]]);
    const v2 = registrarVenta(b, btc, 0.5, 60000, 0, '2025-07-01 10:00:00');
    expect(v2.lotes.map(l => l.buy_id)).toEqual([compraA]);
    expect(cantidadDisponible(b, btc)).toBeCloseTo(0, 10);
    expect(() => registrarVenta(b, btc, 0.1, 60000, 0, '2025-07-02 10:00:00')).toThrow(/suficientes/);
  });

  it('valor de transmisión − valor de adquisición = resultado', () => {
    {
      const r = resumenFiscal(2025);
      const m = r.monedas.find(x => x.symbol === 'BTC')!;
      expect(m.valor_transmision).toBeCloseTo(0.5 * 60000 - 5, 8);
      expect(m.valor_transmision - m.valor_adquisicion).toBeCloseTo(m.resultado, 8);
      expect(r.totales.valor_transmision - r.totales.valor_adquisicion).toBeCloseTo(r.totales.resultado, 8);
    }
  });

  it('al arrancar recalcula si los lotes se calcularon por cartera (versión anterior o copia)', () => {
    // Como una versión anterior: los lotes de la venta de B eran los de B y el ajuste aún no marca «global»
    run('DELETE FROM sale_lots');
    run('INSERT INTO sale_lots (sale_id, buy_id, quantity) VALUES (?, ?, 0.5)', [venta, compraB]);
    guardarAjuste('fifo_calculado', 'cartera');
    expect(sincronizarModoFifo()).toEqual({ ventas: 1, avisos: [] });
    expect(lotesDeVentas([venta]).get(venta)!.map(l => l.buy_id)).toEqual([compraA]);
    expect(sincronizarModoFifo()).toBeNull(); // ya cuadra: no rehace nada
  });

  it('avisa de ventas sin compras anteriores suficientes', () => {
    run("INSERT INTO operations (cartera_id, coin_id, type, quantity, unit_price, fees, operation_date) VALUES (?, ?, 'SELL', 3, 70000, 0, '2025-08-01 10:00:00')", [a, btc]);
    const r = recalcularTodo();
    expect(r.avisos.length).toBe(1);
    expect(resumenFiscal(2025).avisos[0]).toMatch(/no hay compras anteriores suficientes/);
  });

  it('gráfico: el invertido de la cartera usa solo sus compras, aunque otra cartera compre o venda', () => {
    const ops = [
      { coin_id: btc, par: 'BTCUSDT', type: 'BUY' as const, quantity: 1, unit_price: 10000, fees: 0, operation_date: '2024-01-10 10:00:00', propia: true },
      { coin_id: btc, par: 'BTCUSDT', type: 'BUY' as const, quantity: 1, unit_price: 50000, fees: 0, operation_date: '2025-03-01 10:00:00', propia: false },
      { coin_id: btc, par: 'BTCUSDT', type: 'SELL' as const, quantity: 0.5, unit_price: 60000, fees: 0, operation_date: '2025-06-01 10:00:00', propia: false },
      { coin_id: btc, par: 'BTCUSDT', type: 'SELL' as const, quantity: 0.4, unit_price: 60000, fees: 0, operation_date: '2025-06-02 10:00:00', propia: true },
    ];
    const [antes, ajena, propia] = calcularSerie(ops, ['2025-05-31', '2025-06-01', '2025-06-02'], () => 60000, () => 1, () => 1);
    expect(antes.invertido).toBeCloseTo(10000, 8);
    expect(ajena.invertido).toBeCloseTo(10000, 8); // la venta de otra cartera no toca esta
    expect(propia.invertido).toBeCloseTo(6000, 8);
    expect(propia.valor).toBeCloseTo(36000, 8);
  });

  it('desglose precio/divisa: la suma es el beneficio fiscal exacto', () => {
    cambiarMoneda('EUR'); // algún test anterior puede dejar USD (el estado persiste en el archivo)
    run("INSERT INTO precio_historico (par, fecha, price_usdt, price_eur) VALUES ('EURUSDT', '2026-01-15', 1.25, 1)");
    run("INSERT INTO precio_historico (par, fecha, price_usdt, price_eur) VALUES ('EURUSDT', '2026-03-01', 1.2, 1)");
    const venta = { unit_price: 120, fees: 6, operation_date: '2026-03-01 10:00:00' };
    const lotes = [{ sale_id: 0, quantity: 1, buy_id: 1, operation_date: '2026-01-15 10:00:00', buy_price: 100, buy_fees: 0, buy_qty: 1 }];
    const total = beneficioFiscalVenta(venta, lotes);
    const { precio, cambio } = desgloseBeneficioDivisa(venta, lotes);
    // Precio: sube de 100 a 120 USD con el cambio de la compra (1,25) = 16, menos la comisión de venta (6/1,2 = 5)
    expect(precio).toBeCloseTo(16 - 5, 8);
    // Cambio: el ingreso 120 pasa de valorarse a 1,25 a valorarse a 1,2 → 120 × (1/1,2 − 1/1,25) = 4
    expect(cambio).toBeCloseTo(4, 8);
    expect(precio + cambio).toBeCloseTo(total, 8);
    expect(total).toBeCloseTo(20 - 5, 8); // 1×(120/1,2 − 100/1,25) − comisión
  });

  it('saldo a 31/12 para el Modelo 721 (todas las carteras, cierre en EUR)', async () => {
    run("INSERT INTO precio_historico (par, fecha, price_usdt, price_eur) VALUES ('BTCUSDT', '2025-12-31', 100000, 90000)");
    const s = await saldoFinAnio(2025);
    // 1 (A) + 1 (B) − 0,5 vendido = 1,5 BTC
    expect(s.monedas).toEqual([{ symbol: 'BTC', cantidad: 1.5, valorEur: 135000 }]);
    expect(s.totalEur).toBe(135000);
    expect(s.sinPrecio).toEqual([]);
  });

  it('traspaso: se lista salida y entrada con signo, las cantidades cuadran y no cuenta como compra', async () => {
    registrarTransferenciaCartera(a, b, btc, 0.4, '2025-07-01 10:00:00', 0);
    const r = resumenFiscal(2025);
    expect(r.ops.map(o => [o.type, o.cartera, cantidadConSigno(o)])).toEqual([
      ['BUY', 'Exchange', 1], ['SELL', 'Exchange', -0.5], ['TRANSFER', 'Principal', -0.4], ['TRANSFER', 'Exchange', 0.4],
    ]);
    expect(r.totales.n_compras).toBe(1);
    expect(csvFiscal(r)).toContain(';VENTA;-0,5;');
    // La copia lleva fecha de 2024, pero a 31/12/2024 solo existía la compra original
    run("INSERT INTO precio_historico (par, fecha, price_usdt, price_eur) VALUES ('BTCUSDT', '2024-12-31', 100000, 90000)");
    expect((await saldoFinAnio(2024)).monedas[0].cantidad).toBeCloseTo(1, 8);
  });
});
