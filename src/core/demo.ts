/** Operaciones de ejemplo (las mismas que install.php?demo=1). Importes en USD. */
import { q1, tx, valor } from '../db/sqlite';
import { ErrorValidacion } from './estado';
import { registrarCompra, registrarVenta } from './fifo';
import { carteraActual } from './preferencias';

export function hayOperaciones(): boolean {
  return Number(valor('SELECT COUNT(*) FROM operations')) > 0;
}

export function cargarDatosDemo(): number {
  if (hayOperaciones()) {
    throw new ErrorValidacion('Los datos de ejemplo solo se pueden cargar con la base de datos vacía.');
  }
  const carteraId = carteraActual().id || Number(valor('SELECT id FROM carteras ORDER BY id LIMIT 1'));
  const idDe = (sym: string): number => {
    const r = q1<{ id: number }>('SELECT id FROM coins WHERE symbol = ?', [sym]);
    if (!r) throw new Error('Falta la moneda ' + sym + ' en el catálogo.');
    return Number(r.id);
  };

  tx(() => {
    // BTC: venta que consume 2 lotes → FIFO visible
    registrarCompra(carteraId, idDe('BTC'), 0.15, 63000, 28, '2025-11-10 10:30:00', 'Compra inicial BTC');
    registrarCompra(carteraId, idDe('BTC'), 0.25, 78000, 34, '2026-02-15 16:45:00', null);
    registrarVenta(carteraId, idDe('BTC'), 0.30, 97500, 46, '2026-06-01 09:15:00', 'Venta parcial: consume 2 lotes FIFO');
    // ETH: una compra y una venta parcial
    registrarCompra(carteraId, idDe('ETH'), 2.0, 2520, 9, '2025-12-01 12:00:00', null);
    registrarVenta(carteraId, idDe('ETH'), 0.8, 3560, 12, '2026-03-20 18:20:00', null);
    // SOL: dos compras, sin vender (solo P/L teórico)
    registrarCompra(carteraId, idDe('SOL'), 25, 160, 7, '2026-01-05 11:00:00', null);
    registrarCompra(carteraId, idDe('SOL'), 15, 206, 7, '2026-04-10 13:30:00', null);
    // ADA: ciclo completo con beneficio
    registrarCompra(carteraId, idDe('ADA'), 8000, 0.63, 6, '2025-10-15 10:00:00', null);
    registrarVenta(carteraId, idDe('ADA'), 3000, 1.03, 8, '2026-05-25 17:00:00', null);
    // DOGE y LINK: posiciones abiertas
    registrarCompra(carteraId, idDe('DOGE'), 15000, 0.137, 5, '2026-02-20 09:00:00', null);
    registrarCompra(carteraId, idDe('LINK'), 50, 16.6, 4, '2026-03-01 15:00:00', null);
  });
  return Number(valor('SELECT COUNT(*) FROM operations'));
}
