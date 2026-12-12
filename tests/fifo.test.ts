import { beforeEach, describe, expect, it } from 'vitest';
import { cargarDatosDemo } from '../src/core/demo';
import {
  actualizarOperacion, cantidadDisponible, cantidadTraspasable, eliminarOperacion, lotesDeVentas, obtenerPosicion, recalcularFifo,
  registrarCompra, registrarEntradaExterna, registrarTransferencia, registrarTransferenciaCartera, registrarVenta, realizadoFiscal, sumarRealizadoFiscal,
} from '../src/core/fifo';
import { ErrorValidacion } from '../src/core/estado';
import { borrarOperacion, crearOperacion } from '../src/core/operaciones';
import { hoyYmd } from '../src/core/fechas';
import { cambiarCartera, cambiarMoneda, carteraActual } from '../src/core/preferencias';
import { q, run, valor } from '../src/db/sqlite';
import { bdNueva, idMoneda } from './bd';

const beneficio = (id: number) => Number(valor('SELECT realized_profit FROM operations WHERE id = ?', [id]));

describe('Motor FIFO', () => {
  let c: number;
  beforeEach(async () => {
    await bdNueva();
    c = carteraActual().id;
  });

  it('una venta consume los lotes más antiguos con la comisión prorrateada', () => {
    const btc = idMoneda('BTC');
    const b1 = registrarCompra(c, btc, 0.15, 63000, 28, '2025-11-10 10:30:00');
    const b2 = registrarCompra(c, btc, 0.25, 78000, 34, '2026-02-15 16:45:00');
    const v = registrarVenta(c, btc, 0.30, 97500, 46, '2026-06-01 09:15:00');

    // 0,15 × (97500 − 63000) − 28  +  0,15 × (97500 − 78000) − 34 × 0,15/0,25  − 46
    expect(v.beneficio).toBeCloseTo(5147 + 2904.6 - 46, 8);
    expect(beneficio(v.id)).toBeCloseTo(8005.6, 8);
    expect(v.lotes.map(l => [l.buy_id, l.cantidad])).toEqual([[b1, 0.15], [b2, 0.15]]);

    const pos = obtenerPosicion(c, btc);
    expect(pos.cantidad).toBeCloseTo(0.1, 10);
    expect(pos.costeBase).toBeCloseTo(0.1 * 78000 + 34 * 0.4, 8);
    expect(pos.precioMedio).toBeCloseTo(78136, 6);
  });

  it('una transferencia no es compra ni venta: no crea ni consume lotes FIFO', () => {
    const btc = idMoneda('BTC');
    const b = registrarCompra(c, btc, 1, 50000, 0, '2026-01-01 00:00:00');
    registrarTransferencia(c, btc, 0.4, 50000, 2, '2026-01-02 00:00:00');
    // Sigue disponible toda la compra: la transferencia no crea ni consume lotes
    expect(cantidadDisponible(c, btc)).toBeCloseTo(1, 10);
    const v = registrarVenta(c, btc, 1, 60000, 0, '2026-01-03 00:00:00');
    expect(v.beneficio).toBeCloseTo(10000, 8);
    expect(lotesDeVentas([v.id]).get(v.id)!.map(l => Number(l.buy_id))).toEqual([b]);

    // El recálculo canónico la salta sin avisos y sin tocar el beneficio de la venta
    const r = recalcularFifo(btc);
    expect(r).toEqual({ ventas: 1, avisos: [] });
    expect(beneficio(v.id)).toBeCloseTo(10000, 8);
  });

  it('una entrada importada se puede reclasificar como transferencia', () => {
    const eth = idMoneda('ETH');
    const b = registrarCompra(c, eth, 2, 2000, 0, '2026-01-01 00:00:00');
    const v = registrarVenta(c, eth, 1, 2500, 0, '2026-02-01 00:00:00');
    // Con el lote ya consumido por ventas no admite la reclasificación
    expect(() => actualizarOperacion(b, 2, 2000, 0, '2026-01-01 00:00:00', null, 'TRANSFER', c))
      .toThrow(/ventas que ya consumieron/);
    // Sin ventas de por medio, sí: la operación deja de ser lote FIFO
    eliminarOperacion(v.id, c);
    actualizarOperacion(b, 2, 2000, 0, '2026-01-01 00:00:00', null, 'TRANSFER', c);
    recalcularFifo(eth);
    expect(String(valor('SELECT type FROM operations WHERE id = ?', [b]))).toBe('TRANSFER');
    expect(cantidadDisponible(c, eth)).toBe(0);
    expect(Number(valor('SELECT COUNT(*) FROM sale_lots'))).toBe(0);
  });

  it('las transferencias con signo mueven la posición y el coste sin tocar los lotes FIFO', () => {
    const btc = idMoneda('BTC');
    const b = registrarCompra(c, btc, 1, 50000, 10, '2026-01-01 00:00:00');
    const salida = registrarTransferencia(c, btc, -0.4, 50000, 2, '2026-01-02 00:00:00');
    // La salida resta cantidad e importe del coste; su comisión lo encarece
    let pos = obtenerPosicion(c, btc);
    expect(pos.cantidad).toBeCloseTo(0.6, 10);
    expect(pos.costeBase).toBeCloseTo(50010 - 0.4 * 50000 + 2, 8);
    // Vendible sigue siendo solo lo que hay en lotes FIFO
    expect(cantidadDisponible(c, btc)).toBeCloseTo(1, 10);

    // Una entrada por transferencia suma posición aunque no sea lote
    registrarTransferencia(c, btc, 0.5, 52000, 0, '2026-01-03 00:00:00');
    pos = obtenerPosicion(c, btc);
    expect(pos.cantidad).toBeCloseTo(1.1, 10);
    expect(pos.costeBase).toBeCloseTo(50010 - 0.4 * 50000 + 2 + 0.5 * 52000, 8);

    // Editar en negativo solo vale para transferencias
    actualizarOperacion(salida, -0.3, 50000, 0, '2026-01-02 00:00:00', null, 'TRANSFER', c);
    recalcularFifo(btc);
    expect(obtenerPosicion(c, btc).cantidad).toBeCloseTo(1.2, 10);
    expect(() => actualizarOperacion(b, -1, 50000, 0, '2026-01-01 00:00:00', null, 'BUY', c))
      .toThrow(/mayor que cero/);
  });

  describe('traspaso entre carteras y entrada externa', () => {
    const compras = (cartera: number, coin: number) =>
      q<{ id: number; quantity: number; unit_price: number; fees: number; operation_date: string }>(
        "SELECT id, quantity, unit_price, fees, operation_date FROM operations WHERE cartera_id = ? AND coin_id = ? AND type = 'BUY' ORDER BY operation_date, id",
        [cartera, coin],
      );

    it('una cantidad que sale de varios lotes llega como una compra por lote con sus fechas originales', () => {
      const btc = idMoneda('BTC');
      const b = run("INSERT INTO carteras (nombre) VALUES ('B')").id;
      const l1 = registrarCompra(c, btc, 1, 40000, 10, '2024-01-10 10:00:00');
      registrarCompra(c, btc, 0.5, 60000, 5, '2024-06-05 10:00:00');
      const l3 = registrarCompra(c, btc, 2, 90000, 20, '2025-02-20 10:00:00');

      const t = registrarTransferenciaCartera(c, b, btc, 1.8, '2026-09-29 12:00:00', 0.0001);
      expect(t.lotes.map(l => [l.fecha.slice(0, 10), l.cantidad])).toEqual([['2024-01-10', 1], ['2024-06-05', 0.5], ['2025-02-20', 0.3]]);

      // Destino: tres compras con fecha/precio de SU lote y comisión prorrateada; nada con la fecha del traspaso
      expect(compras(b, btc).map(x => [x.operation_date.slice(0, 10), Number(x.quantity), Number(x.unit_price), Number(x.fees)]))
        .toEqual([['2024-01-10', 1, 40000, 10], ['2024-06-05', 0.5, 60000, 5], ['2025-02-20', 0.3, 90000, 3]]);
      expect(obtenerPosicion(b, btc).cantidad).toBeCloseTo(1.8, 10);

      // Origen: los lotes consumidos ya no cuentan, y la fila TRANSFER no resta dos veces
      expect(cantidadDisponible(c, btc)).toBeCloseTo(1.7, 10);
      expect(obtenerPosicion(c, btc).cantidad).toBeCloseTo(1.7, 10);

      // Una venta en destino usa las fechas heredadas
      const v = registrarVenta(b, btc, 1.2, 100000, 0, '2026-10-01 00:00:00');
      expect(lotesDeVentas([v.id]).get(v.id)!.map(l => String(l.operation_date).slice(0, 10))).toEqual(['2024-01-10', '2024-06-05']);

      // FIFO global: una venta en origen consume los lotes libres más antiguos de cualquier cartera
      // (lo que queda de la copia del lote 2 en destino y el resto de L3), también tras recalcular
      const vo = registrarVenta(c, btc, 1, 100000, 0, '2026-10-02 00:00:00');
      recalcularFifo(btc);
      const copiaL2 = Number(valor("SELECT id FROM operations WHERE cartera_id = ? AND type = 'BUY' AND operation_date LIKE '2024-06-05%'", [b]));
      expect(lotesDeVentas([vo.id]).get(vo.id)!.map(l => Number(l.buy_id))).toEqual([copiaL2, l3]);
      expect(cantidadDisponible(c, btc)).toBeCloseTo(0.7, 10);

      // El lote de origen queda congelado
      expect(() => eliminarOperacion(l1, c)).toThrow(/transferencias que lo movieron/);
      expect(() => actualizarOperacion(l1, 1, 40000, 10, '2023-01-01 10:00:00', null, 'BUY', c)).toThrow(/se traspasó/);
    });

    it('se traspasa todo el saldo: la cantidad se mueve y solo se copian los lotes libres del origen', () => {
      const btc = idMoneda('BTC');
      const b = run("INSERT INTO carteras (nombre) VALUES ('B')").id;
      const d = run("INSERT INTO carteras (nombre) VALUES ('C')").id;
      registrarCompra(c, btc, 1, 40000, 0, '2024-01-10 10:00:00');
      registrarCompra(b, btc, 1, 50000, 0, '2024-06-10 10:00:00');
      // La venta de B consume el lote más antiguo de todas: el de la cartera activa (le quedan 0,2 libres)
      registrarVenta(b, btc, 0.8, 60000, 0, '2025-01-01 00:00:00');
      expect(cantidadDisponible(c, btc)).toBeCloseTo(1, 10);
      expect(cantidadTraspasable(c, btc)).toBeCloseTo(1, 10);

      const t = registrarTransferenciaCartera(c, d, btc, 1, '2026-01-01 00:00:00', 0);
      // Solo el lote libre de c (nada del lote de b); el resto llega como saldo sin lote
      expect(compras(d, btc).map(x => [x.operation_date.slice(0, 10), Number(x.quantity)])).toEqual([['2024-01-10', 0.2]]);
      expect(t.lotes.map(l => l.cantidad)).toEqual([0.2]);
      expect(cantidadDisponible(c, btc)).toBeCloseTo(0, 10);
      expect(obtenerPosicion(c, btc).cantidad).toBeCloseTo(0, 10);
      expect(cantidadDisponible(d, btc)).toBeCloseTo(1, 10);
      expect(obtenerPosicion(d, btc).cantidad).toBeCloseTo(1, 10);
      expect(cantidadDisponible(b, btc)).toBeCloseTo(0.2, 10);

      // El destino puede vender todo lo recibido y el recálculo global no da avisos
      const v = registrarVenta(d, btc, 1, 70000, 0, '2026-02-01 00:00:00');
      expect(recalcularFifo(btc).avisos).toEqual([]);
      expect(obtenerPosicion(d, btc).cantidad).toBeCloseTo(0, 10);
      eliminarOperacion(v.id, d);
      recalcularFifo(btc);

      // Borrarlo devuelve todo al origen
      eliminarOperacion(t.id, c);
      expect(cantidadDisponible(c, btc)).toBeCloseTo(1, 10);
      expect(obtenerPosicion(d, btc).cantidad).toBeCloseTo(0, 10);
      expect(Number(valor("SELECT COUNT(*) FROM operations WHERE type = 'TRANSFER'"))).toBe(0);
    });

    it('una salida externa descuenta lotes FIFO una sola vez y borrarla los devuelve', () => {
      const btc = idMoneda('BTC');
      registrarCompra(c, btc, 1, 40000, 0, '2024-01-10 10:00:00');
      const l2 = registrarCompra(c, btc, 1, 50000, 0, '2024-02-10 10:00:00');
      const s = registrarTransferenciaCartera(c, null, btc, 1.4, '2026-01-01 00:00:00', 0.0001);

      expect(cantidadDisponible(c, btc)).toBeCloseTo(0.6, 10);
      expect(obtenerPosicion(c, btc).cantidad).toBeCloseTo(0.6, 10); // no resta dos veces
      // Tras recalcular, una venta solo ve lo que queda del segundo lote
      const v = registrarVenta(c, btc, 0.5, 60000, 0, '2026-02-01 00:00:00');
      recalcularFifo(btc);
      expect(lotesDeVentas([v.id]).get(v.id)!.map(l => Number(l.buy_id))).toEqual([l2]);
      expect(() => actualizarOperacion(s.id, -1, 1, 0, '2026-01-01 00:00:00', null, 'TRANSFER', c)).toThrow(/no se puede editar/);

      eliminarOperacion(v.id, c);
      eliminarOperacion(s.id, c);
      expect(cantidadDisponible(c, btc)).toBeCloseTo(2, 10);
    });

    it('la comisión pagada en la misma moneda sale de los lotes más antiguos y a destino llega el resto', () => {
      const btc = idMoneda('BTC');
      const b = run("INSERT INTO carteras (nombre) VALUES ('B')").id;
      registrarCompra(c, btc, 1, 40000, 10, '2024-01-10 10:00:00');
      registrarCompra(c, btc, 2, 90000, 20, '2025-02-20 10:00:00');

      // Salen 1,5; 0,2 se pierden como comisión (del lote más antiguo) y llegan 1,3
      const t = registrarTransferenciaCartera(c, b, btc, 1.5, '2026-01-01 00:00:00', 0, null, 0.2);
      expect(compras(b, btc).map(x => [x.operation_date.slice(0, 10), Number(x.quantity), Number(x.fees)]))
        .toEqual([['2024-01-10', 0.8, 8], ['2025-02-20', 0.5, 5]]);
      expect(obtenerPosicion(b, btc).cantidad).toBeCloseTo(1.3, 10);
      expect(cantidadDisponible(c, btc)).toBeCloseTo(1.5, 10); // se consumieron los 1,5 enviados
      expect(String(valor('SELECT notes FROM operations WHERE id = ?', [t.id]))).toMatch(/Comisión pagada en la misma moneda/);

      // Borrarlo devuelve todo al origen
      eliminarOperacion(t.id, c);
      expect(cantidadDisponible(c, btc)).toBeCloseTo(3, 10);

      // La comisión debe ser menor que lo enviado y solo tiene sentido con cartera destino
      expect(() => registrarTransferenciaCartera(c, b, btc, 1, '2026-01-01 00:00:00', 0, null, 1)).toThrow(/menor que la cantidad/);
      expect(() => registrarTransferenciaCartera(c, null, btc, 1, '2026-01-01 00:00:00', 0, null, 0.1)).toThrow(/menor que la cantidad/);
    });

    it('una compra con coste 0 (fork, airdrop) se admite; una venta a precio 0 no', async () => {
      cambiarMoneda('USD');
      const bch = idMoneda('ETH'); // cualquier moneda: p. ej. el BCH del fork de BTC
      const r = await crearOperacion({ coin_id: bch, type: 'BUY', quantity: 1, unit_price: 0, fees: 0, operation_date: '2017-08-01T10:00' });
      expect(obtenerPosicion(c, bch).costeBase).toBe(0);
      const v = registrarVenta(c, bch, 1, 500, 0, '2018-01-01 10:00:00');
      expect(v.beneficio).toBeCloseTo(500, 8); // todo el precio es beneficio: el coste es 0
      await expect(crearOperacion({ coin_id: bch, type: 'SELL', quantity: 1, unit_price: 0, fees: 0, operation_date: '2018-02-01T10:00' }))
        .rejects.toThrow(/mayor que cero/);
      expect(r.id).toBeGreaterThan(0);
    });

    it('una compra con la comisión en la misma moneda recibe menos unidades sin cambiar el coste total', async () => {
      cambiarMoneda('USD');
      const btc = idMoneda('BTC');
      const r = await crearOperacion({
        coin_id: btc, type: 'BUY', quantity: 1, unit_price: 50000, fees: 0.01,
        operation_date: '2026-01-01T10:00', fee_en_moneda: true,
      });
      const fila = q<{ quantity: number; unit_price: number; fees: number }>('SELECT quantity, unit_price, fees FROM operations WHERE id = ?', [r.id])[0];
      expect([Number(fila.quantity), Number(fila.unit_price), Number(fila.fees)]).toEqual([0.99, 50000, 500]);
      expect(obtenerPosicion(c, btc).costeBase).toBeCloseTo(50000, 6);
      await expect(crearOperacion({
        coin_id: btc, type: 'BUY', quantity: 1, unit_price: 50000, fees: 1, operation_date: '2026-01-01T10:00', fee_en_moneda: true,
      })).rejects.toThrow(/menor que la cantidad/);
      await expect(crearOperacion({
        coin_id: btc, type: 'SELL', quantity: 0.5, unit_price: 50000, fees: 0.01, operation_date: '2026-01-02T10:00', fee_en_moneda: true,
      })).rejects.toThrow(/solo se admite en compras/);
    });

    it('el traspaso recibido se borra desde la cartera destino y deshace ambos lados', () => {
      const btc = idMoneda('BTC');
      const b = run("INSERT INTO carteras (nombre) VALUES ('B')").id;
      registrarCompra(c, btc, 1, 40000, 0, '2024-01-10 10:00:00');
      registrarCompra(c, btc, 1, 50000, 0, '2024-02-10 10:00:00');
      const t = registrarTransferenciaCartera(c, b, btc, 1.5, '2026-01-01 00:00:00', 0).id;

      cambiarCartera(b);
      borrarOperacion(t);
      expect(compras(b, btc)).toHaveLength(0);
      expect(cantidadDisponible(c, btc)).toBeCloseTo(2, 10);
      expect(Number(valor("SELECT COUNT(*) FROM operations WHERE type = 'TRANSFER'"))).toBe(0);
    });

    it('valida destino y cantidad sin dejar rastro', () => {
      const btc = idMoneda('BTC');
      const b = run("INSERT INTO carteras (nombre) VALUES ('B')").id;
      registrarCompra(c, btc, 1, 40000, 0, '2024-01-10 10:00:00');
      expect(() => registrarTransferenciaCartera(c, c, btc, 0.5, '2026-01-01 00:00:00', 0)).toThrow(ErrorValidacion);
      expect(() => registrarTransferenciaCartera(c, b, btc, 1.5, '2026-01-01 00:00:00', 0)).toThrow(/solo hay/);
      expect(Number(valor("SELECT COUNT(*) FROM operations WHERE type = 'TRANSFER'"))).toBe(0);
      expect(Number(valor('SELECT COUNT(*) FROM transfer_lots'))).toBe(0);
    });

    it('borrar el traspaso deshace ambos lados, salvo que destino ya haya usado las compras', () => {
      const btc = idMoneda('BTC');
      const b = run("INSERT INTO carteras (nombre) VALUES ('B')").id;
      registrarCompra(c, btc, 1, 40000, 0, '2024-01-10 10:00:00');
      registrarCompra(c, btc, 1, 50000, 0, '2024-02-10 10:00:00');
      const t = registrarTransferenciaCartera(c, b, btc, 1.5, '2026-01-01 00:00:00', 0).id;

      const v = registrarVenta(b, btc, 0.2, 60000, 0, '2026-02-01 00:00:00');
      expect(() => eliminarOperacion(t, c)).toThrow(/ya se usaron/);
      eliminarOperacion(v.id, b);
      eliminarOperacion(t, c);

      expect(compras(b, btc)).toHaveLength(0);
      expect(cantidadDisponible(c, btc)).toBeCloseTo(2, 10);
      expect(Number(valor('SELECT COUNT(*) FROM transfer_lots'))).toBe(0);
    });

    it('la entrada externa crea una compra por lote y un marcador que no altera la posición', () => {
      const btc = idMoneda('BTC');
      const m = registrarEntradaExterna(c, btc, [
        { fecha: '2023-03-01 10:00:00', cantidad: 1, precio: 25000, comision: 5 },
        { fecha: '2024-05-01 10:00:00', cantidad: 0.5, precio: 60000, comision: 0 },
      ], '2026-09-29 09:00:00');

      expect(compras(c, btc).map(x => [x.operation_date.slice(0, 10), Number(x.quantity)])).toEqual([['2023-03-01', 1], ['2024-05-01', 0.5]]);
      expect(Number(valor('SELECT quantity FROM operations WHERE id = ?', [m]))).toBe(0);
      expect(obtenerPosicion(c, btc).cantidad).toBeCloseTo(1.5, 10);
      expect(cantidadDisponible(c, btc)).toBeCloseTo(1.5, 10);

      const v = registrarVenta(c, btc, 1.2, 70000, 0, '2026-10-01 00:00:00');
      expect(lotesDeVentas([v.id]).get(v.id)!.map(l => String(l.operation_date).slice(0, 10))).toEqual(['2023-03-01', '2024-05-01']);
      expect(() => eliminarOperacion(m, c)).toThrow(/ya se usaron/);
      expect(() => actualizarOperacion(m, 1, 1, 0, '2026-09-29 09:00:00', null, 'TRANSFER', c)).toThrow(/no se puede editar/);

      eliminarOperacion(v.id, c);
      eliminarOperacion(m, c);
      expect(compras(c, btc)).toHaveLength(0);
    });
  });

  it('rechaza vender más de lo disponible sin dejar rastro', () => {
    const eth = idMoneda('ETH');
    registrarCompra(c, eth, 1, 2000, 0, '2026-01-01 00:00:00');
    expect(() => registrarVenta(c, eth, 1.5, 3000, 0, '2026-02-01 00:00:00')).toThrow(ErrorValidacion);
    expect(Number(valor("SELECT COUNT(*) FROM operations WHERE type = 'SELL'"))).toBe(0);
    expect(cantidadDisponible(c, eth)).toBe(1);
  });

  it('no permite borrar una compra ya consumida; sí la venta, que libera el lote', () => {
    const sol = idMoneda('SOL');
    const b = registrarCompra(c, sol, 10, 100, 0, '2026-01-01 00:00:00');
    const v = registrarVenta(c, sol, 4, 150, 0, '2026-02-01 00:00:00');
    expect(() => eliminarOperacion(b, c)).toThrow(/No se puede borrar la compra/);
    eliminarOperacion(v.id, c);
    expect(cantidadDisponible(c, sol)).toBe(10);
    expect(Number(valor('SELECT COUNT(*) FROM sale_lots'))).toBe(0);
    eliminarOperacion(b, c);
    expect(Number(valor('SELECT COUNT(*) FROM operations'))).toBe(0);
  });

  it('una compra retrodatada reasigna los lotes al recalcular (FIFO canónico por fecha)', () => {
    const ada = idMoneda('ADA');
    registrarCompra(c, ada, 100, 1.0, 0, '2026-03-01 00:00:00');
    const v = registrarVenta(c, ada, 50, 2.0, 0, '2026-04-01 00:00:00');
    expect(beneficio(v.id)).toBeCloseTo(50, 8);

    const antigua = registrarCompra(c, ada, 100, 0.5, 0, '2026-01-01 00:00:00');
    const r = recalcularFifo(ada);
    expect(r).toEqual({ ventas: 1, avisos: [] });
    expect(beneficio(v.id)).toBeCloseTo(75, 8);
    expect(lotesDeVentas([v.id]).get(v.id)!.map(l => Number(l.buy_id))).toEqual([antigua]);
  });

  it('avisa cuando una venta retrodatada no tiene lotes suficientes', () => {
    const link = idMoneda('LINK');
    registrarCompra(c, link, 10, 10, 0, '2026-05-01 00:00:00');
    registrarVenta(c, link, 5, 12, 0, '2026-06-01 00:00:00');
    // Se retrasa la compra por detrás de la venta
    run("UPDATE operations SET operation_date = '2026-07-01 00:00:00' WHERE type = 'BUY'");
    const r = recalcularFifo(link);
    expect(r.avisos).toHaveLength(1);
    expect(r.avisos[0]).toMatch(/faltaron 5 unidades/);
  });

  it('en EUR el coste de la posición usa el cambio del día de cada compra, no el de hoy', () => {
    const eth = idMoneda('ETH');
    cambiarMoneda('EUR');
    for (const [fecha, usdt] of [['2026-06-05', 1.1514], [hoyYmd(), 1.1247]] as const) {
      run('INSERT INTO precio_historico (par, fecha, price_usdt, price_eur, actualizado) VALUES (?, ?, ?, NULL, ?)', ['EURUSDT', fecha, usdt, fecha]);
    }
    registrarCompra(c, eth, 0.22006958, 1557.8, 2.59, '2026-06-05 20:46:00');
    const pos = obtenerPosicion(c, eth);
    expect(pos.costeBase).toBeCloseTo(0.22006958 * 1557.8 + 2.59, 6);
    expect(pos.costeDisplay).toBeCloseTo(pos.costeBase / 1.1514, 6); // ≈ 300 €, no 307,12 €
  });

  it('realizado con % sobre el coste de lo vendido (comisión de compra prorrateada)', () => {
    const btc = idMoneda('BTC');
    registrarCompra(c, btc, 2, 100, 4, '2026-01-01 00:00:00');
    registrarVenta(c, btc, 1, 150, 1, '2026-02-01 00:00:00');
    const r = realizadoFiscal(c, btc);
    expect(r.coste).toBeCloseTo(102, 8); // 1 × 100 + 4 × ½
    expect(r.beneficio).toBeCloseTo(47, 8); // 150 − 102 − 1
    expect(r.pct).toBeCloseTo((47 / 102) * 100, 8);
    expect(realizadoFiscal(0, btc)).toEqual(r); // 0 = todas las carteras
    expect(realizadoFiscal(c, idMoneda('ETH')).pct).toBeNull();
  });

  it('un error dentro de la transacción deshace todo', () => {
    const btc = idMoneda('BTC');
    registrarCompra(c, btc, 1, 100, 0, '2026-01-01 00:00:00');
    expect(() => registrarVenta(c, btc, 0.5, 200, 0, '2026-02-01 00:00:00', null, 'dup')).not.toThrow();
    // Misma referencia externa → viola UNIQUE(cartera_id, external_ref) tras insertar
    expect(() => registrarVenta(c, btc, 0.1, 200, 0, '2026-02-02 00:00:00', null, 'dup')).toThrow();
    expect(Number(valor("SELECT COUNT(*) FROM operations WHERE type = 'SELL'"))).toBe(1);
    expect(cantidadDisponible(c, btc)).toBeCloseTo(0.5, 10);
  });

  it('datos de ejemplo: mismos beneficios que install.php?demo=1', () => {
    expect(cargarDatosDemo()).toBe(11);
    const porMoneda = Object.fromEntries(q<{ symbol: string; p: number }>(
      "SELECT c.symbol, o.realized_profit AS p FROM operations o JOIN coins c ON c.id = o.coin_id WHERE o.type = 'SELL'",
    ).map(r => [r.symbol, r.p]));
    expect(porMoneda).toEqual({ BTC: 8005.6, ETH: 816.4, ADA: 1189.75 });
    // En USD el beneficio fiscal coincide con el técnico
    expect(sumarRealizadoFiscal(c)).toBeCloseTo(8005.6 + 816.4 + 1189.75, 6);
  });
});
