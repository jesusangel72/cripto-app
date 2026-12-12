import { describe, expect, it } from 'vitest';
import { estado } from '../src/core/estado';
import { aInputFecha, fechaCorta, normalizaFecha, sumarDias } from '../src/core/fechas';
import { fmtCantidad, fmtCantidadExacta, fmtDinero, fmtDineroSigno, fmtNumeroInput, fmtPorcentaje, fmtPrecio, fmtPrecioOperacion, numberFormat, numero, OCULTO, redondear } from '../src/core/formato';

describe('Formato (idéntico a PHP)', () => {
  it('number_format con separadores españoles', () => {
    expect(numberFormat(1234567.891, 2)).toBe('1.234.567,89');
    expect(numberFormat(1234.5, 2)).toBe('1.234,50'); // Intl es-ES no agruparía 4 cifras
    expect(numberFormat(-0.004, 2)).toBe('0,00');
    expect(numberFormat(-12.345, 2)).toBe('-12,35');
    expect(numberFormat(1.005, 2)).toBe('1,01'); // redondeo como PHP
  });

  it('importes, cantidades y porcentajes', () => {
    estado.moneda = 'EUR';
    expect(fmtDinero(1234.5)).toBe('1.234,50 €');
    estado.moneda = 'USD';
    expect(fmtDinero(-3)).toBe('-3,00 $');
    expect(fmtCantidad(0.15)).toBe('0,15');
    expect(fmtCantidad(15000)).toBe('15000');
    expect(fmtCantidad(0)).toBe('0');
    expect(fmtCantidad(1e-9)).toBe('0');
    expect(fmtPorcentaje(12.345)).toBe('+12,35 %');
    expect(fmtNumeroInput(63000.5)).toBe('63000.5');
    expect(numero('1,5')).toBe(1.5);
    expect(redondear(2.675, 2)).toBe(2.68);
  });

  it('fechas locales', () => {
    expect(normalizaFecha('2026-03-20T18:20')).toBe('2026-03-20 18:20:00');
    expect(normalizaFecha('2026-02-30T10:00')).toBeNull();
    expect(fechaCorta('2026-03-20 18:20:00')).toBe('20/03/2026 18:20');
    expect(fechaCorta('2026-03-20')).toBe('20/03/2026');
    expect(aInputFecha('2026-03-20 18:20:59')).toBe('2026-03-20T18:20');
    expect(sumarDias('2026-03-01', -1)).toBe('2026-02-28');
  });
});

describe('modo privado', () => {
  it('oculta importes, cantidades y P/L; deja ver precios de mercado', () => {
    estado.privado = true;
    try {
      expect(fmtDinero(1234.5)).not.toMatch(/\d/);
      expect(fmtDineroSigno(-50)).not.toMatch(/\d|-/);
      expect(fmtCantidad(0.15432)).toBe(OCULTO);
      expect(fmtPorcentaje(12.3)).toBe('+12,30 %');
      expect(fmtPrecioOperacion(65000)).not.toMatch(/\d/);
      expect(fmtPrecio(65432.1)).toMatch(/^65\.432,10 /);
      expect(fmtCantidadExacta(0.15432)).toBe('0,15432');
    } finally {
      estado.privado = false;
    }
  });
});
