/**
 * Preferencias de usuario: moneda de visualización (EUR|USD) y cartera
 * activa. Todos los importes se almacenan en USD; la moneda elegida solo
 * afecta a la visualización/conversión.
 *
 * Los factores de conversión se leen SIEMPRE de la caché local de cierres
 * EURUSDT (síncrono). Antes de pintar una pantalla hay que llamar a
 * prepararCambios() con las fechas que se van a mostrar.
 */
import { guardarAjuste, leerAjuste } from '../db/ajustes';
import { q, q1, run } from '../db/sqlite';
import { asegurarCierres, cierreEnCache } from './binance';
import { estado, type Moneda } from './estado';
import { fechaCorta, hoyYmd } from './fechas';
import { e, numberFormat } from './formato';

export interface Cartera {
  id: number;
  nombre: string;
  descripcion: string | null;
  creada: string;
}

export function cargarPreferencias(): void {
  estado.moneda = leerAjuste('moneda') === 'USD' ? 'USD' : 'EUR';
  memo.clear();
}

/**
 * Pantallas que deben mostrarse SIEMPRE en EUR (Fiscal), sin cambiar la
 * preferencia del usuario: monedaDisplay() y los factores responden 'EUR'
 * mientras está activo.
 */
export function forzarEur(on: boolean): void {
  if (estado.eurForzado !== on) {
    estado.eurForzado = on;
    memo.clear();
  }
}

export function monedaDisplay(): Moneda {
  return estado.eurForzado ? 'EUR' : estado.moneda;
}

export function cambiarMoneda(m: string): void {
  estado.moneda = String(m).toUpperCase() === 'USD' ? 'USD' : 'EUR';
  guardarAjuste('moneda', estado.moneda);
  memo.clear();
}

/** id de la vista agregada «Todas las carteras» (no es una cartera real). */
export const CARTERA_TODAS = 0;

/** Cartera activa (crea 'Principal' si no existe ninguna). id 0 = vista agregada de todas las carteras. */
export function carteraActual(): Cartera {
  if (leerAjuste('cartera') === '0') {
    return { id: CARTERA_TODAS, nombre: 'Todas las carteras', descripcion: null, creada: '' };
  }
  const id = parseInt(leerAjuste('cartera'), 10) || 0;
  if (id > 0) {
    const r = q1<Cartera>('SELECT * FROM carteras WHERE id = ?', [id]);
    if (r) {
      return r;
    }
  }
  let r = q1<Cartera>('SELECT * FROM carteras ORDER BY id LIMIT 1');
  if (!r) {
    run("INSERT INTO carteras (nombre, descripcion) VALUES ('Principal', 'Cartera principal')");
    r = q1<Cartera>('SELECT * FROM carteras ORDER BY id LIMIT 1') as Cartera;
  }
  guardarAjuste('cartera', String(r.id));
  return r;
}

/** Cambia la cartera activa si existe (0 = vista agregada de todas). */
export function cambiarCartera(id: number): boolean {
  if (id === CARTERA_TODAS || q1('SELECT id FROM carteras WHERE id = ?', [id])) {
    guardarAjuste('cartera', String(id));
    return true;
  }
  return false;
}

/* ---------------- Tipos de cambio ---------------- */

const memo = new Map<string, number>();
let ultimoFalloCambios = false;

/** Fechas (YYYY-MM-DD) de todas las operaciones guardadas. */
export function fechasOperaciones(): string[] {
  return q<{ f: string }>('SELECT DISTINCT substr(operation_date, 1, 10) AS f FROM operations').map(r => r.f);
}

/**
 * Asegura en caché el cambio EURUSDT de hoy y de las fechas indicadas
 * (solo en EUR). Devuelve false si no se pudo contactar con Binance: en
 * ese caso se usan los cambios ya guardados.
 */
export async function prepararCambios(fechas: string[] = fechasOperaciones()): Promise<boolean> {
  memo.clear();
  if (monedaDisplay() === 'USD') {
    return true;
  }
  try {
    await asegurarCierres('EURUSDT', [...fechas, hoyYmd()]);
    ultimoFalloCambios = false;
  } catch {
    ultimoFalloCambios = true;
  }
  memo.clear();
  return !ultimoFalloCambios;
}

export function cambiosSinConexion(): boolean {
  return ultimoFalloCambios;
}

/**
 * Factor USD → moneda de visualización (hoy). En EUR, EURUSDT del día;
 * sin conexión, el último cambio guardado; sin ninguno, 1.
 */
export function factorDisplay(): number {
  if (monedaDisplay() === 'USD') {
    return 1;
  }
  const hoy = hoyYmd();
  const clave = 'hoy|' + hoy;
  const m = memo.get(clave);
  if (m !== undefined) {
    return m;
  }
  let f = cierreEnCache('EURUSDT', hoy)?.usdt ?? 0;
  if (!(f > 0)) {
    const ult = q1<{ price_usdt: number }>(
      "SELECT price_usdt FROM precio_historico WHERE par = 'EURUSDT' AND fecha <= ? AND price_usdt > 0 ORDER BY fecha DESC LIMIT 1",
      [hoy],
    );
    f = ult ? Number(ult.price_usdt) : 1;
  }
  memo.set(clave, f);
  return f;
}

/**
 * Factor USD → moneda de visualización en una FECHA concreta: en EUR, el
 * EURUSDT del día de la operación (criterio con el que Hacienda valora
 * la operación en euros).
 */
export function factorEurFecha(fecha: string): number {
  if (monedaDisplay() === 'USD') {
    return 1;
  }
  const dia = String(fecha).slice(0, 10);
  const m = memo.get(dia);
  if (m !== undefined) {
    return m;
  }
  const c = cierreEnCache('EURUSDT', dia);
  const f = c && c.usdt > 0 ? c.usdt : factorDisplay();
  memo.set(dia, f);
  return f;
}

/** "Cambio aplicado 20/03/2026: 1 € = 1,1569 USD" (vacío en USD). */
export function tituloCambio(fecha: string): string {
  if (monedaDisplay() !== 'EUR') {
    return '';
  }
  const c = cierreEnCache('EURUSDT', String(fecha).slice(0, 10));
  if (!c || c.usdt <= 0) {
    return '';
  }
  const tipo = numberFormat(c.usdt, 4, ',', '.').replace(/0+$/, '').replace(/,$/, '');
  return 'Cambio aplicado ' + fechaCorta(String(fecha).slice(0, 10)) + ': 1 € = ' + tipo + ' USD';
}

export function attrTituloCambio(fecha: string): string {
  const t = tituloCambio(fecha);
  return t !== '' ? ' title="' + e(t) + '"' : '';
}

export function tituloCambioAgregado(): string {
  return monedaDisplay() === 'EUR'
    ? 'Suma de los importes convertidos con el cambio USD/EUR de la fecha de cada operación'
    : '';
}

export function attrTituloAgregado(): string {
  const t = tituloCambioAgregado();
  return t !== '' ? ' title="' + e(t) + '"' : '';
}
