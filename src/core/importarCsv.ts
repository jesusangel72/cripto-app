/**
 * Importación de movimientos desde un CSV a la cartera activa.
 *
 * Formato (cabecera obligatoria, columnas en cualquier orden, separador
 * «;», «,» o tabulador):
 *   fecha;moneda;tipo;cantidad;precio_unitario;comision;divisa;notas
 *
 * Todo o nada: si alguna fila tiene errores no se importa ninguna. Las
 * filas ya importadas antes (misma fecha, moneda, tipo, cantidad, precio y
 * comisión) se omiten, así que reimportar el mismo archivo es seguro.
 */
import { q, q1, run, tx, valor } from '../db/sqlite';
import { asegurarCierres, cierreEnCache } from './binance';
import { ErrorValidacion } from './estado';
import { fechaLocal, parseLocal } from './fechas';
import { FIFO_EPSILON, recalcularFifo, registrarCompra, registrarTransferencia, type TipoOp } from './fifo';
import { redondear } from './formato';
import { carteraActual, monedaDisplay } from './preferencias';

export interface FilaCsv {
  linea: number;
  fecha: string;
  symbol: string;
  tipo: TipoOp;
  cantidad: number;
  precio: number;
  comision: number;
  divisa: 'EUR' | 'USD';
  notas: string | null;
}

export interface ResultadoCsv {
  importadas: number;
  duplicadas: number;
  monedas: string[];
}

/** Columnas admitidas (nombre normalizado → campo). */
const COLUMNAS: Record<string, keyof Omit<FilaCsv, 'linea'>> = {
  fecha: 'fecha', date: 'fecha',
  moneda: 'symbol', simbolo: 'symbol', symbol: 'symbol', coin: 'symbol',
  tipo: 'tipo', type: 'tipo',
  cantidad: 'cantidad', quantity: 'cantidad',
  precio: 'precio', precio_unitario: 'precio', unit_price: 'precio', price: 'precio',
  comision: 'comision', fees: 'comision', fee: 'comision',
  divisa: 'divisa', currency: 'divisa',
  notas: 'notas', notes: 'notas',
};
const OBLIGATORIAS: (keyof Omit<FilaCsv, 'linea'>)[] = ['fecha', 'symbol', 'tipo', 'cantidad', 'precio'];

const TIPOS: Record<string, TipoOp> = {
  COMPRA: 'BUY', BUY: 'BUY',
  VENTA: 'SELL', SELL: 'SELL',
  TRANSFERENCIA: 'TRANSFER', TRANSFER: 'TRANSFER',
};

const sinAcentos = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const nombreColumna = (s: string) => sinAcentos(s.trim().toLowerCase()).replace(/[\s.-]+/g, '_');

/** Divide una línea CSV respetando comillas ("a;b" y "" escapadas). */
function campos(linea: string, sep: string): string[] {
  const out: string[] = [];
  let actual = '';
  let comillas = false;
  for (let i = 0; i < linea.length; i++) {
    const ch = linea[i];
    if (comillas) {
      if (ch === '"' && linea[i + 1] === '"') {
        actual += '"';
        i++;
      } else if (ch === '"') {
        comillas = false;
      } else {
        actual += ch;
      }
    } else if (ch === '"') {
      comillas = true;
    } else if (ch === sep) {
      out.push(actual);
      actual = '';
    } else {
      actual += ch;
    }
  }
  out.push(actual);
  return out.map(c => c.trim());
}

/**
 * Número con coma o punto decimal. Si aparecen ambos, el último es el
 * decimal y el otro separa miles ("1.234,56" y "1,234.56" → 1234.56).
 */
export function numeroCsv(s: string): number | null {
  let t = s.replace(/\s/g, '');
  if (t === '') return null;
  const coma = t.lastIndexOf(',');
  const punto = t.lastIndexOf('.');
  if (coma >= 0 && punto >= 0) {
    t = coma > punto ? t.replace(/\./g, '').replace(',', '.') : t.replace(/,/g, '');
  } else {
    t = t.replace(',', '.');
  }
  if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(t)) return null;
  return parseFloat(t);
}

/** 'YYYY-MM-DD[ HH:MM[:SS]]' o 'DD/MM/YYYY[ HH:MM[:SS]]' → 'YYYY-MM-DD HH:MM:SS'. */
export function fechaCsv(s: string): string | null {
  const t = s.trim();
  const m = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(t);
  const iso = m
    ? m[3] + '-' + m[2].padStart(2, '0') + '-' + m[1].padStart(2, '0')
      + (m[4] ? ' ' + m[4].padStart(2, '0') + ':' + m[5] + ':' + (m[6] ?? '00') : '')
    : t;
  if (!/^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2})?)?$/.test(iso)) return null;
  const d = parseLocal(iso);
  return d ? fechaLocal(d) : null;
}

/**
 * Lee el CSV. Devuelve las filas válidas y los errores por línea (las
 * líneas vacías y las que empiezan por # se ignoran).
 */
export function leerCsv(texto: string, divisaPorDefecto: 'EUR' | 'USD'): { filas: FilaCsv[]; errores: string[] } {
  const lineas = texto.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  const filas: FilaCsv[] = [];
  const errores: string[] = [];

  let cabecera: (keyof Omit<FilaCsv, 'linea'> | null)[] | null = null;
  let sep = ';';
  for (let i = 0; i < lineas.length; i++) {
    const linea = lineas[i];
    const n = i + 1;
    if (linea.trim() === '' || linea.trimStart().startsWith('#')) continue;

    if (cabecera === null) {
      sep = linea.includes(';') ? ';' : linea.includes('\t') ? '\t' : ',';
      cabecera = campos(linea, sep).map(c => COLUMNAS[nombreColumna(c)] ?? null);
      const faltan = OBLIGATORIAS.filter(o => !cabecera!.includes(o));
      if (faltan.length > 0) {
        const nombres: Record<string, string> = { symbol: 'moneda', precio: 'precio_unitario' };
        errores.push('Línea ' + n + ': faltan columnas en la cabecera: ' + faltan.map(f => nombres[f] ?? f).join(', ') + '.');
        return { filas, errores };
      }
      continue;
    }

    const v: Partial<Record<keyof Omit<FilaCsv, 'linea'>, string>> = {};
    campos(linea, sep).forEach((c, j) => {
      const col = cabecera![j];
      if (col) v[col] = c;
    });
    if (Object.values(v).every(x => !x)) continue; // fila de solo separadores (Excel)

    const errs: string[] = [];
    const fecha = fechaCsv(v.fecha ?? '');
    if (fecha === null) errs.push('fecha no válida «' + (v.fecha ?? '') + '»');
    const symbol = (v.symbol ?? '').trim().toUpperCase();
    if (symbol === '') errs.push('falta la moneda');
    const tipo = TIPOS[sinAcentos((v.tipo ?? '').trim().toUpperCase())];
    if (!tipo) errs.push('tipo no válido «' + (v.tipo ?? '') + '» (COMPRA, VENTA o TRANSFERENCIA)');
    const cantidad = numeroCsv(v.cantidad ?? '');
    if (cantidad === null) {
      errs.push('cantidad no válida «' + (v.cantidad ?? '') + '»');
    } else if (tipo === 'TRANSFER' ? Math.abs(cantidad) <= FIFO_EPSILON : cantidad <= FIFO_EPSILON) {
      errs.push(tipo === 'TRANSFER' ? 'la cantidad de una transferencia no puede ser cero' : 'la cantidad debe ser mayor que cero');
    }
    const precio = numeroCsv(v.precio ?? '');
    if (precio === null || precio < 0 || (precio === 0 && tipo !== 'BUY')) errs.push('precio no válido «' + (v.precio ?? '') + '»');
    const comision = (v.comision ?? '') === '' ? 0 : numeroCsv(v.comision ?? '');
    if (comision === null || comision < 0) errs.push('comisión no válida «' + (v.comision ?? '') + '»');
    const divisaTxt = (v.divisa ?? '').trim().toUpperCase();
    const divisa = divisaTxt === '' ? divisaPorDefecto : divisaTxt === 'EUR' || divisaTxt === '€' ? 'EUR' : divisaTxt === 'USD' || divisaTxt === 'USDT' || divisaTxt === '$' ? 'USD' : null;
    if (divisa === null) errs.push('divisa no válida «' + v.divisa + '» (EUR o USD)');

    if (errs.length > 0) {
      errores.push('Línea ' + n + ': ' + errs.join('; ') + '.');
      continue;
    }
    filas.push({
      linea: n,
      fecha: fecha!,
      symbol,
      tipo: tipo!,
      cantidad: cantidad!,
      precio: precio!,
      comision: comision!,
      divisa: divisa!,
      notas: (v.notas ?? '').trim().slice(0, 255) || null,
    });
  }
  if (cabecera === null) errores.push('El archivo está vacío.');
  else if (filas.length === 0 && errores.length === 0) errores.push('El archivo no tiene movimientos.');
  return { filas, errores };
}

/** Errores ordenados por número de línea. */
const porLinea = (errores: string[]) =>
  errores.map(m => [parseInt(/^Línea (\d+)/.exec(m)?.[1] ?? '0', 10), m] as const)
    .sort((a, b) => a[0] - b[0]).map(x => x[1]).join('\n');

/** Hash FNV-1a de 64 bits (hex) para la referencia de duplicados. */
function hash(s: string): string {
  let h = 0xcbf29ce484222325n;
  for (const ch of new TextEncoder().encode(s)) {
    h ^= BigInt(ch);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, '0');
}

/** Importa el CSV en la cartera activa. Lanza ErrorValidacion con todos los errores. */
export async function importarCsv(texto: string): Promise<ResultadoCsv> {
  const { filas, errores } = leerCsv(texto, monedaDisplay());

  const monedas = new Map<string, number>();
  for (const f of filas) {
    if (monedas.has(f.symbol)) continue;
    const c = q1<{ id: number; active: number }>('SELECT id, active FROM coins WHERE UPPER(symbol) = ?', [f.symbol]);
    if (!c) {
      errores.push('Línea ' + f.linea + ': la moneda ' + f.symbol + ' no existe (añádela antes en Monedas).');
    } else if (!c.active) {
      errores.push('Línea ' + f.linea + ': ' + f.symbol + ' está desactivada (actívala en Monedas).');
    } else {
      monedas.set(f.symbol, Number(c.id));
    }
  }
  if (errores.length > 0) throw new ErrorValidacion(porLinea(errores));

  // Importes en EUR → USD con el cambio EURUSDT del día de cada operación
  const enEur = filas.filter(f => f.divisa === 'EUR');
  if (enEur.length > 0) {
    try {
      await asegurarCierres('EURUSDT', enEur.map(f => f.fecha));
    } catch {
      // Sin conexión: se usan los cambios ya guardados (y se avisa abajo si falta alguno)
    }
  }
  const factor = (f: FilaCsv): number | null => {
    if (f.divisa === 'USD') return 1;
    const c = cierreEnCache('EURUSDT', f.fecha.slice(0, 10));
    return c && c.usdt > 0 ? c.usdt : null;
  };
  for (const f of enEur) {
    if (factor(f) === null) errores.push('Línea ' + f.linea + ': sin cambio EUR/USD para ' + f.fecha.slice(0, 10) + ' (¿sin conexión?).');
  }
  if (errores.length > 0) throw new ErrorValidacion(porLinea(errores));

  const carteraId = carteraActual().id;
  // Orden cronológico (estable): el FIFO se reconstruye igualmente después
  const orden = [...filas].sort((a, b) => (a.fecha < b.fecha ? -1 : a.fecha > b.fecha ? 1 : a.linea - b.linea));
  const vistas = new Map<string, number>();

  return tx(() => {
    const res: ResultadoCsv = { importadas: 0, duplicadas: 0, monedas: [] };
    const ventas: { id: number; linea: number; cantidad: number }[] = [];
    const tocadas = new Set<number>();

    for (const f of orden) {
      const coinId = monedas.get(f.symbol)!;
      const fx = factor(f)!;
      const precio = redondear(f.precio * fx, 12);
      const comision = redondear(f.comision * fx, 8);
      const clave = [f.fecha, f.symbol, f.tipo, redondear(f.cantidad, 8), precio, comision].join('|');
      const ocurrencia = (vistas.get(clave) ?? 0) + 1;
      vistas.set(clave, ocurrencia);
      const ref = 'csv:' + hash(clave + '#' + ocurrencia);

      if (q1('SELECT id FROM operations WHERE cartera_id = ? AND external_ref = ?', [carteraId, ref])) {
        res.duplicadas++;
        continue;
      }
      if (f.tipo === 'BUY') {
        registrarCompra(carteraId, coinId, f.cantidad, precio, comision, f.fecha, f.notas, ref);
      } else if (f.tipo === 'TRANSFER') {
        registrarTransferencia(carteraId, coinId, f.cantidad, precio, comision, f.fecha, f.notas, ref);
      } else {
        // Sin lotes: los asigna recalcularFifo() con todas las operaciones en orden
        const id = run(
          `INSERT INTO operations (cartera_id, coin_id, type, quantity, unit_price, fees, operation_date, notes, external_ref)
           VALUES (?, ?, 'SELL', ?, ?, ?, ?, ?, ?)`,
          [carteraId, coinId, redondear(f.cantidad, 8), precio, comision, f.fecha, f.notas, ref],
        ).id;
        ventas.push({ id, linea: f.linea, cantidad: f.cantidad });
      }
      tocadas.add(coinId);
      res.importadas++;
    }

    for (const coinId of tocadas) recalcularFifo(coinId);

    // Cada venta importada debe quedar cubierta por lotes FIFO; si no, se deshace todo
    const sinCubrir = ventas.filter(v =>
      Number(valor('SELECT COALESCE(SUM(quantity), 0) FROM sale_lots WHERE sale_id = ?', [v.id])) < v.cantidad - FIFO_EPSILON);
    if (sinCubrir.length > 0) {
      throw new ErrorValidacion(sinCubrir.map(v => 'Línea ' + v.linea
        + ': venta sin unidades suficientes compradas antes de su fecha.').join('\n'));
    }

    res.monedas = q<{ symbol: string }>(
      `SELECT symbol FROM coins WHERE id IN (${[...tocadas].map(() => '?').join(',') || 'NULL'}) ORDER BY symbol`,
      [...tocadas],
    ).map(r => r.symbol);
    return res;
  });
}

/** CSV de ejemplo (con las instrucciones como comentarios #, que se ignoran al importar). */
export function csvEjemplo(): string {
  return '\uFEFF' + [
    '# Ejemplo de importación de movimientos para Cripto Cartera Fiscal FIFO.',
    '# Las líneas que empiezan por # se ignoran: puedes borrarlas.',
    '# fecha: AAAA-MM-DD HH:MM o DD/MM/AAAA HH:MM (hora local; sin hora = 00:00).',
    '# moneda: símbolo tal como aparece en Monedas (BTC, ETH, SOL...).',
    '# tipo: COMPRA, VENTA o TRANSFERENCIA.',
    '# cantidad: unidades de la moneda. En TRANSFERENCIA: positiva = entrada, negativa = salida.',
    '# precio_unitario: precio de 1 unidad en la divisa de la fila.',
    '# comision: importe total de la comisión en la divisa de la fila (vacío = 0).',
    '# divisa: EUR o USD (vacío = la moneda de visualización elegida en la app).',
    '# notas: texto libre opcional.',
    '# Separador de columnas: punto y coma (;). Así los decimales pueden ir con coma o punto, sin separador de miles.',
    '# Si guardas el archivo con coma (,) como separador, usa punto decimal (0.05) o pon el número entre comillas ("0,05").',
    'fecha;moneda;tipo;cantidad;precio_unitario;comision;divisa;notas',
    '2025-01-15 10:30;BTC;COMPRA;0,05;42000;1,50;EUR;Compra en exchange',
    '2025-03-02 18:05;ETH;COMPRA;1,2;2800;0,90;EUR;',
    '2025-06-20 09:00;BTC;VENTA;0,02;61000;1,20;EUR;Venta parcial',
    '2025-07-01 12:00;ETH;TRANSFERENCIA;-0,5;3100;0;EUR;Envío a otra wallet de la cartera',
  ].join('\r\n') + '\r\n';
}
