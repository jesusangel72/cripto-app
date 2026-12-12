/**
 * Bloqueo de la app con PIN (y huella en Android).
 *
 * El PIN se guarda como hash PBKDF2-SHA256 con sal aleatoria en el ajuste
 * `pin_hash` ('pbkdf2$iteraciones$salB64$hashB64'). OJO: impide abrir la
 * app, pero NO cifra la base de datos ni las copias exportadas.
 */
import { guardarAjuste, leerAjuste } from '../db/ajustes';
import { ErrorValidacion } from './estado';

const ITERACIONES = 150_000;
const MAX_FALLOS = 5;
const CLAVE_FALLOS = 'cripto-pin-fallos';

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const desdeB64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));

async function derivar(pin: string, sal: Uint8Array, iteraciones: number): Promise<Uint8Array> {
  const clave = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: sal as BufferSource, iterations: iteraciones },
    clave,
    256,
  );
  return new Uint8Array(bits);
}

export function validarFormatoPin(pin: string): void {
  if (!/^\d{4,8}$/.test(pin)) {
    throw new ErrorValidacion('El PIN debe tener entre 4 y 8 dígitos.');
  }
}

export async function hashPin(pin: string): Promise<string> {
  validarFormatoPin(pin);
  const sal = crypto.getRandomValues(new Uint8Array(16));
  return ['pbkdf2', ITERACIONES, b64(sal), b64(await derivar(pin, sal, ITERACIONES))].join('$');
}

/** Comparación en tiempo constante. */
function iguales(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

export async function comprobarHash(pin: string, guardado: string): Promise<boolean> {
  const [alg, iter, sal, hash] = guardado.split('$');
  if (alg !== 'pbkdf2' || !sal || !hash) return false;
  return iguales(await derivar(pin, desdeB64(sal), parseInt(iter, 10) || ITERACIONES), desdeB64(hash));
}

export function hayPin(): boolean {
  return leerAjuste('pin_hash') !== '';
}

export async function establecerPin(pin: string): Promise<void> {
  guardarAjuste('pin_hash', await hashPin(pin));
}

export function quitarPin(): void {
  guardarAjuste('pin_hash', '');
  guardarAjuste('bloqueo_huella', '0');
}

/** Minutos en segundo plano antes de volver a pedir el PIN (0 = siempre). */
export function minutosBloqueo(): number {
  return Math.max(0, parseInt(leerAjuste('bloqueo_tras'), 10) || 0);
}

export function huellaActivada(): boolean {
  return leerAjuste('bloqueo_huella') === '1';
}

/* ---------------- Intentos fallidos ---------------- */

interface Fallos { n: number; hasta: number }

/** Se guardan fuera de la BD (localStorage) para que cerrar la app no reinicie la espera. */
function leerFallos(): Fallos {
  try {
    const f = JSON.parse(localStorage.getItem(CLAVE_FALLOS) ?? '') as Fallos;
    if (typeof f?.n === 'number' && typeof f?.hasta === 'number') return f;
  } catch {
    // sin almacenamiento o valor corrupto
  }
  return { n: 0, hasta: 0 };
}

function guardarFallos(f: Fallos): void {
  try {
    if (f.n === 0) localStorage.removeItem(CLAVE_FALLOS);
    else localStorage.setItem(CLAVE_FALLOS, JSON.stringify(f));
  } catch {
    // sin almacenamiento: la espera solo dura mientras la app siga abierta
  }
}

let fallosMemoria: Fallos | null = null;
const fallos = () => (fallosMemoria ??= leerFallos());

/** Milisegundos que faltan para poder volver a intentarlo (0 = ya se puede). */
export function esperaRestante(ahora = Date.now()): number {
  return Math.max(0, fallos().hasta - ahora);
}

/**
 * Verifica el PIN guardado. A partir del 5.º fallo seguido obliga a esperar
 * 30 s, y el doble en cada fallo posterior (máx. 1 h).
 */
export async function verificarPin(pin: string, ahora = Date.now()): Promise<{ ok: boolean; esperaMs: number }> {
  const espera = esperaRestante(ahora);
  if (espera > 0) return { ok: false, esperaMs: espera };
  const guardado = leerAjuste('pin_hash');
  if (guardado === '') return { ok: true, esperaMs: 0 };
  if (await comprobarHash(pin, guardado)) {
    fallosMemoria = { n: 0, hasta: 0 };
    guardarFallos(fallosMemoria);
    return { ok: true, esperaMs: 0 };
  }
  const f = fallos();
  f.n++;
  f.hasta = f.n >= MAX_FALLOS ? ahora + Math.min(3600_000, 30_000 * 2 ** (f.n - MAX_FALLOS)) : 0;
  guardarFallos(f);
  return { ok: false, esperaMs: esperaRestante(ahora) };
}
