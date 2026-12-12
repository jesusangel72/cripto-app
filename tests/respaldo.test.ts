import { beforeEach, describe, expect, it } from 'vitest';
import { cargarDatosDemo } from '../src/core/demo';
import { aplicarEsquema } from '../src/db/esquema';
import { exportarRespaldo, importarRespaldo } from '../src/db/respaldo';
import { abrir, exportarBytes, q, valor } from '../src/db/sqlite';
import { bdNueva } from './bd';

describe('Copias de seguridad y persistencia', () => {
  beforeEach(bdNueva);

  it('exportar → importar reproduce exactamente los datos', () => {
    cargarDatosDemo();
    const antes = exportarRespaldo();
    abrir();
    aplicarEsquema();
    const r = importarRespaldo(JSON.parse(JSON.stringify(antes)));
    expect(r.operations).toBe(11);
    expect(q('SELECT * FROM operations ORDER BY id')).toEqual(antes.tablas.operations);
    expect(q('SELECT * FROM sale_lots ORDER BY id')).toEqual(antes.tablas.sale_lots);
  });

  it('acepta valores numéricos como texto (formato de exportación MySQL)', () => {
    const r = exportarRespaldo();
    r.tablas.operations = [{
      id: '7', cartera_id: '1', coin_id: '1', type: 'BUY', quantity: '0.15000000', unit_price: '63000.00000000',
      fees: '28.00000000', operation_date: '2025-11-10 10:30:00', notes: null, realized_profit: null,
      external_ref: null, created_at: '2025-11-10 10:30:00',
    }];
    importarRespaldo(JSON.parse(JSON.stringify(r)));
    expect(q('SELECT id, quantity, unit_price, fees FROM operations')).toEqual([{ id: 7, quantity: 0.15, unit_price: 63000, fees: 28 }]);
  });

  it('rechaza archivos que no son copias y no toca los datos', () => {
    cargarDatosDemo();
    expect(() => importarRespaldo({ hola: 1 })).toThrow(/no es una copia/);
    expect(Number(valor('SELECT COUNT(*) FROM operations'))).toBe(11);
  });

  it('una copia con referencias rotas se rechaza entera', () => {
    cargarDatosDemo();
    const r = exportarRespaldo();
    r.tablas.sale_lots = [{ id: 1, sale_id: 999, buy_id: 998, quantity: 1 }];
    expect(() => importarRespaldo(JSON.parse(JSON.stringify(r)))).toThrow();
    expect(Number(valor('SELECT COUNT(*) FROM operations'))).toBe(11);
  });

  it('el volcado binario conserva los datos y las claves foráneas activas', () => {
    cargarDatosDemo();
    const bytes = exportarBytes();
    expect(Number(valor('PRAGMA foreign_keys'))).toBe(1);
    abrir(bytes);
    expect(Number(valor('SELECT COUNT(*) FROM operations'))).toBe(11);
    expect(Number(valor('PRAGMA foreign_keys'))).toBe(1);
  });
});
