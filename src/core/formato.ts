/**
 * Formateo de números e importes, idéntico al de la versión PHP
 * (number_format con coma decimal y punto de miles).
 */
import { estado } from './estado';

/** Multiplica por 10^exp operando sobre la representación decimal (sin error binario). */
function desplazar(n: number, exp: number): number {
  const [mantisa, e = '0'] = String(n).split('e');
  return Number(mantisa + 'e' + (Number(e) + exp));
}

/** Redondeo "half away from zero" sobre la representación decimal, como round() de PHP. */
export function redondear(n: number, decimales = 0): number {
  if (!Number.isFinite(n)) {
    return n;
  }
  const signo = n < 0 ? -1 : 1;
  return signo * desplazar(Math.round(desplazar(Math.abs(n), decimales)), -decimales);
}

/** Equivalente a number_format() de PHP. */
export function numberFormat(n: number, decimales: number, puntoDecimal = ',', miles = '.'): string {
  const v = redondear(Number(n) || 0, decimales);
  const [ent, dec] = Math.abs(v).toFixed(decimales).split('.');
  const entero = ent.replace(/\B(?=(\d{3})+(?!\d))/g, miles);
  const neg = v < 0 && Number(Math.abs(v).toFixed(decimales)) !== 0;
  return (neg ? '-' : '') + entero + (decimales > 0 ? puntoDecimal + dec : '');
}

export function simboloMoneda(): string {
  return !estado.eurForzado && estado.moneda === 'USD' ? '$' : '€';
}

/**
 * Modo privado: importes, cantidades y P/L se sustituyen por este texto de
 * longitud fija (no revela ni la magnitud). Los precios de mercado y las
 * tendencias se siguen mostrando.
 */
export const OCULTO = '•••••';

function dinero(n: number, decimales: number): string {
  return numberFormat(n, decimales, ',', '.') + ' ' + simboloMoneda();
}

/** Importe en la moneda de visualización: 1.234,56 € (oculto en modo privado). */
export function fmtDinero(n: number, decimales = 2): string {
  return estado.privado ? OCULTO + ' ' + simboloMoneda() : dinero(n, decimales);
}

/** Decimales para un precio unitario: 2 (≥ 1), 4 (≥ 0,01) o 3 cifras significativas (monedas de céntimos). */
export function decimalesPrecio(n: number): number {
  const a = Math.abs(Number(n) || 0);
  if (a === 0 || a >= 1) return 2;
  if (a >= 0.01) return 4;
  return Math.min(12, -Math.floor(Math.log10(a)) + 2);
}

/** Precio de mercado con decimales adaptativos: 65.432,10 € · 0,4521 € · 0,00000427 € (visible en modo privado). */
export function fmtPrecio(n: number): string {
  return dinero(n, decimalesPrecio(n));
}

/** Precio de una operación propia (compra/venta, precio medio): oculto en modo privado. */
export function fmtPrecioOperacion(n: number): string {
  return estado.privado ? fmtDinero(n) : fmtPrecio(n);
}

/** Importe con signo explícito: +1.234,56 € (oculto en modo privado). */
export function fmtDineroSigno(n: number): string {
  return estado.privado ? fmtDinero(n) : (n >= 0 ? '+' : '') + fmtDinero(n);
}

/** Cantidad de cripto recortando ceros: 0,15432 (oculta en modo privado). */
export function fmtCantidad(n: number): string {
  return estado.privado ? OCULTO : fmtCantidadExacta(n);
}

/** Cantidad sin ocultar: para lo que se guarda o se exporta (notas, CSV). */
export function fmtCantidadExacta(n: number): string {
  let s = numberFormat(Number(n) || 0, 8, ',', '');
  s = s.replace(/0+$/, '').replace(/,$/, '');
  return s === '' || s === '-0' ? '0' : s;
}

/** Porcentaje de P/L con signo: +12,34 % (visible en modo privado: no revela cantidades). */
export function fmtPorcentaje(n: number): string {
  return (n >= 0 ? '+' : '') + numberFormat(n, 2, ',', '.') + ' %';
}

/** Clase CSS según el signo. */
export function claseSigno(n: number): 'pos' | 'neg' | 'zero' {
  if (n > 0.00000001) return 'pos';
  if (n < -0.00000001) return 'neg';
  return 'zero';
}

/** Número para inputs (punto decimal, sin ceros sobrantes; 12 decimales solo por debajo de 1). */
export function fmtNumeroInput(n: number): string {
  let s = numberFormat(Number(n) || 0, Math.abs(Number(n) || 0) >= 1 ? 8 : 12, '.', '');
  s = s.replace(/0+$/, '').replace(/\.$/, '');
  return s === '' || s === '-' ? '0' : s;
}

/** Número introducido por el usuario aceptando coma decimal ("1,5" → 1.5). */
export function numero(v: unknown): number {
  const n = parseFloat(String(v ?? '').trim().replace(',', '.'));
  return Number.isFinite(n) ? n : 0;
}

/** Escape HTML. */
export function e(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}
