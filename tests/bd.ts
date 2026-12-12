/** Utilidades de test: base de datos SQLite nueva en memoria. */
import { aplicarEsquema } from '../src/db/esquema';
import { abrir, iniciarMotor, q1 } from '../src/db/sqlite';
import { estado } from '../src/core/estado';
import { cargarPreferencias } from '../src/core/preferencias';

export async function bdNueva(): Promise<void> {
  await iniciarMotor();
  abrir();
  aplicarEsquema();
  cargarPreferencias();
  estado.moneda = 'USD'; // sin conversiones (sin red) salvo que el test lo cambie
}

export function idMoneda(symbol: string): number {
  return Number(q1<{ id: number }>('SELECT id FROM coins WHERE symbol = ?', [symbol])!.id);
}
