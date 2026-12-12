/**
 * Acceso a SQLite (sql.js / WebAssembly).
 *
 * La base de datos vive en memoria y se serializa entera al almacenamiento
 * de la plataforma (archivo en Android/escritorio, IndexedDB en navegador)
 * tras cada cambio. Todas las consultas son SÍNCRONAS: una transacción
 * nunca puede quedar partida por un `await`.
 */
import initSqlJs, { type Database, type SqlJsStatic, type SqlValue } from 'sql.js';

export type Fila = Record<string, SqlValue>;
export type Param = string | number | null | undefined | boolean;

let SQL: SqlJsStatic | null = null;
let db: Database | null = null;
let profundidadTx = 0;
let alCambiar: (() => void) | null = null;

/** Carga el motor WASM. `locateFile` solo hace falta en navegador. */
export async function iniciarMotor(locateFile?: (f: string) => string): Promise<void> {
  if (!SQL) {
    SQL = await initSqlJs(locateFile ? { locateFile } : undefined);
  }
}

/** Abre una base de datos (vacía o a partir de un volcado binario). */
export function abrir(bytes?: Uint8Array | null): Database {
  if (!SQL) {
    throw new Error('Motor SQLite no iniciado.');
  }
  db?.close();
  db = bytes && bytes.length > 0 ? new SQL.Database(bytes) : new SQL.Database();
  db.run('PRAGMA foreign_keys = ON');
  profundidadTx = 0;
  return db;
}

function conexion(): Database {
  if (!db) {
    throw new Error('Base de datos no abierta.');
  }
  return db;
}

/** Callback que se invoca cuando cambia el contenido (para persistir). */
export function alModificar(fn: (() => void) | null): void {
  alCambiar = fn;
}

function notificar(): void {
  if (profundidadTx === 0 && alCambiar) {
    alCambiar();
  }
}

function normalizar(params: Param[]): SqlValue[] {
  return params.map(p => (p === undefined ? null : typeof p === 'boolean' ? (p ? 1 : 0) : p));
}

/** SELECT → filas como objetos. */
export function q<T = Fila>(sql: string, params: Param[] = []): T[] {
  const st = conexion().prepare(sql);
  try {
    st.bind(normalizar(params));
    const filas: T[] = [];
    while (st.step()) {
      filas.push(st.getAsObject() as T);
    }
    return filas;
  } finally {
    st.free();
  }
}

/** Primera fila o null. */
export function q1<T = Fila>(sql: string, params: Param[] = []): T | null {
  return q<T>(sql, params)[0] ?? null;
}

/** Primera columna de la primera fila (o null). */
export function valor(sql: string, params: Param[] = []): SqlValue {
  const st = conexion().prepare(sql);
  try {
    st.bind(normalizar(params));
    return st.step() ? (st.get()[0] ?? null) : null;
  } finally {
    st.free();
  }
}

/** INSERT/UPDATE/DELETE. Devuelve filas afectadas e id insertado. */
export function run(sql: string, params: Param[] = []): { cambios: number; id: number } {
  const c = conexion();
  c.run(sql, normalizar(params));
  const cambios = c.getRowsModified();
  const id = Number(c.exec('SELECT last_insert_rowid()')[0]?.values[0]?.[0] ?? 0);
  notificar();
  return { cambios, id };
}

/** Ejecuta varias sentencias sin parámetros (DDL). */
export function ejecutar(sql: string): void {
  conexion().exec(sql);
  notificar();
}

/**
 * Transacción síncrona (anidable con SAVEPOINT). Si `fn` lanza, se
 * deshace todo y se relanza el error.
 */
export function tx<T>(fn: () => T): T {
  const c = conexion();
  const nivel = profundidadTx;
  const sp = 'sp' + nivel;
  c.run(nivel === 0 ? 'BEGIN' : 'SAVEPOINT ' + sp);
  profundidadTx++;
  try {
    const r = fn();
    profundidadTx--;
    c.run(nivel === 0 ? 'COMMIT' : 'RELEASE ' + sp);
    notificar();
    return r;
  } catch (e) {
    profundidadTx--;
    c.run(nivel === 0 ? 'ROLLBACK' : 'ROLLBACK TO ' + sp + '; RELEASE ' + sp);
    throw e;
  }
}

/** Volcado binario de la base de datos (para guardarla). */
export function exportarBytes(): Uint8Array {
  const c = conexion();
  if (profundidadTx > 0) {
    throw new Error('No se puede exportar durante una transacción.');
  }
  const bytes = c.export();
  // export() cierra y reabre la conexión: los PRAGMA vuelven a su valor por defecto
  c.run('PRAGMA foreign_keys = ON');
  return bytes;
}
