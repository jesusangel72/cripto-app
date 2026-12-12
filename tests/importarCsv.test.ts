import { beforeEach, describe, expect, it } from 'vitest';
import { ErrorValidacion } from '../src/core/estado';
import { cantidadDisponible, obtenerPosicion, registrarCompra, registrarVenta, simularVenta } from '../src/core/fifo';
import { csvEjemplo, fechaCsv, importarCsv, leerCsv, numeroCsv } from '../src/core/importarCsv';
import { carteraActual } from '../src/core/preferencias';
import { q, valor } from '../src/db/sqlite';
import { bdNueva, idMoneda } from './bd';

const CSV = [
  'fecha;moneda;tipo;cantidad;precio_unitario;comision;divisa;notas',
  '2025-01-15 10:30;BTC;COMPRA;0,5;40000;10;USD;primera',
  '15/02/2025;btc;compra;0.5;50000;;USD;',
  '2025-06-20 09:00;BTC;VENTA;0,6;60000;6;USD;"venta; parcial"',
  '2025-07-01 12:00;ETH;COMPRA;2;3000;0;USD;',
  '2025-07-02 12:00;ETH;TRANSFERENCIA;-0,5;3100;0;USD;',
].join('\n');

describe('Importación CSV', () => {
  let c: number;
  beforeEach(async () => {
    await bdNueva();
    c = carteraActual().id;
  });

  it('interpreta números y fechas en formatos habituales', () => {
    expect(numeroCsv('1.234,56')).toBe(1234.56);
    expect(numeroCsv('1,234.56')).toBe(1234.56);
    expect(numeroCsv('0,05')).toBe(0.05);
    expect(numeroCsv('-0.5')).toBe(-0.5);
    expect(numeroCsv('abc')).toBeNull();
    expect(fechaCsv('15/02/2025 9:05')).toBe('2025-02-15 09:05:00');
    expect(fechaCsv('2025-02-15')).toBe('2025-02-15 00:00:00');
    expect(fechaCsv('31/02/2025')).toBeNull();
  });

  it('importa compras, ventas y transferencias y asigna el FIFO', async () => {
    const r = await importarCsv(CSV);
    expect(r).toEqual({ importadas: 5, duplicadas: 0, monedas: ['BTC', 'ETH'] });

    const btc = idMoneda('BTC');
    const venta = q<{ realized_profit: number; notes: string }>("SELECT realized_profit, notes FROM operations WHERE type = 'SELL'")[0];
    // 0,5 × (60000 − 40000) − 10  +  0,1 × (60000 − 50000)  − 6
    expect(Number(venta.realized_profit)).toBeCloseTo(10000 - 10 + 1000 - 6, 8);
    expect(venta.notes).toBe('venta; parcial');
    expect(cantidadDisponible(c, btc)).toBeCloseTo(0.4, 10);
    expect(obtenerPosicion(c, idMoneda('ETH')).cantidad).toBeCloseTo(1.5, 10);
  });

  it('reimportar el mismo archivo no duplica', async () => {
    await importarCsv(CSV);
    const r = await importarCsv(CSV);
    expect(r.importadas).toBe(0);
    expect(r.duplicadas).toBe(5);
    expect(Number(valor('SELECT COUNT(*) FROM operations'))).toBe(5);
  });

  it('con errores no importa nada y los indica por línea', async () => {
    const malo = CSV + '\n2025-08-01;XXX;COMPRA;1;1;0;USD;\n2025-08-02;BTC;REGALO;1;1;0;USD;';
    await expect(importarCsv(malo)).rejects.toThrow(ErrorValidacion);
    await expect(importarCsv(malo)).rejects.toThrow(/Línea 7: .*XXX[\s\S]*Línea 8: tipo no válido/);
    expect(Number(valor('SELECT COUNT(*) FROM operations'))).toBe(0);
  });

  it('una venta sin unidades suficientes deshace toda la importación', async () => {
    const csv = 'fecha;moneda;tipo;cantidad;precio\n2025-01-01;BTC;COMPRA;1;100\n2024-12-01;BTC;VENTA;1;200';
    await expect(importarCsv(csv)).rejects.toThrow(/Línea 3: venta sin unidades suficientes/);
    expect(Number(valor('SELECT COUNT(*) FROM operations'))).toBe(0);
  });

  it('con separador «,» admite punto decimal o coma entre comillas', () => {
    const { filas, errores } = leerCsv('fecha,moneda,tipo,cantidad,precio\n2025-01-01,BTC,COMPRA,0.05,"42000,5"', 'USD');
    expect(errores).toEqual([]);
    expect([filas[0].cantidad, filas[0].precio]).toEqual([0.05, 42000.5]);
  });

  it('el archivo de ejemplo es válido', () => {
    const { filas, errores } = leerCsv(csvEjemplo(), 'USD');
    expect(errores).toEqual([]);
    expect(filas.map(f => f.tipo)).toEqual(['BUY', 'BUY', 'SELL', 'TRANSFER']);
  });
});

describe('Simulación de venta', () => {
  it('da el mismo resultado que registrar la venta, sin guardar nada', async () => {
    await bdNueva();
    const c = carteraActual().id;
    const btc = idMoneda('BTC');
    registrarCompra(c, btc, 0.15, 63000, 28, '2025-11-10 10:30:00');
    registrarCompra(c, btc, 0.25, 78000, 34, '2026-02-15 16:45:00');

    const sim = simularVenta(btc, 0.3, 97500, 46);
    expect(sim.faltan).toBe(0);
    expect(sim.lotes.map(l => l.quantity)).toEqual([0.15, 0.15]);
    expect(Number(valor('SELECT COUNT(*) FROM operations'))).toBe(2);

    const real = registrarVenta(c, btc, 0.3, 97500, 46, '2026-06-01 09:15:00');
    expect(sim.beneficio).toBeCloseTo(real.beneficio, 8);

    expect(simularVenta(btc, 1, 97500, 0).faltan).toBeCloseTo(0.9, 10);
  });
});
