/**
 * Integración con la plataforma:
 *  - Persistencia del archivo SQLite: almacenamiento privado de la app en
 *    Android (Filesystem, Directory.Data) o IndexedDB en navegador.
 *  - Exportar archivos (CSV, copias de seguridad): diálogo de compartir en
 *    Android, descarga normal en navegador/escritorio.
 */
import { Capacitor, registerPlugin } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';

export const esNativo = Capacitor.isNativePlatform();

/** API de la versión de escritorio (expuesta por Tauri en src-tauri/src/main.rs); undefined fuera del escritorio. */
interface ApiEscritorio {
  leer(): Promise<Uint8Array | null>;
  guardar(bytes: Uint8Array): Promise<boolean>;
  ruta(): Promise<string>;
  mostrarEnCarpeta(): Promise<void>;
  alCerrar(fn: () => Promise<void>): void;
  /** Solo Tauri: diálogo nativo «Guardar como» (false si se cancela). */
  guardarArchivo?(nombre: string, contenido: string): Promise<boolean>;
  /** Solo Tauri en Windows: '' si Windows Hello está disponible, o el motivo si no. */
  helloEstado?(): Promise<string>;
  /** Solo Tauri en Windows: true si se verifica, false si se cancela; lanza con el motivo si falla. */
  helloVerificar?(mensaje: string): Promise<boolean>;
}
export const escritorio = (window as unknown as { criptoEscritorio?: ApiEscritorio }).criptoEscritorio;

const ARCHIVO = 'cripto.sqlite';
const ARCHIVO_TMP = 'cripto.sqlite.tmp';

/* ---------------- Base64 ---------------- */

function aBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function desdeBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/* ---------------- IndexedDB (navegador) ---------------- */

function idb(): Promise<IDBDatabase> {
  return new Promise((ok, ko) => {
    const req = indexedDB.open('cripto-cartera', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('archivos');
    req.onsuccess = () => ok(req.result);
    req.onerror = () => ko(req.error);
  });
}

async function idbGet(clave: string): Promise<Uint8Array | null> {
  const db = await idb();
  return new Promise((ok, ko) => {
    const req = db.transaction('archivos', 'readonly').objectStore('archivos').get(clave);
    req.onsuccess = () => ok(req.result ? new Uint8Array(req.result as ArrayBuffer) : null);
    req.onerror = () => ko(req.error);
  });
}

async function idbPut(clave: string, bytes: Uint8Array): Promise<void> {
  const db = await idb();
  return new Promise((ok, ko) => {
    const t = db.transaction('archivos', 'readwrite');
    t.objectStore('archivos').put(bytes.slice().buffer, clave);
    t.oncomplete = () => ok();
    t.onerror = () => ko(t.error);
  });
}

/* ---------------- Archivo de base de datos ---------------- */

async function existe(path: string): Promise<boolean> {
  try {
    await Filesystem.stat({ path, directory: Directory.Data });
    return true;
  } catch {
    return false;
  }
}

async function leerNativo(path: string): Promise<Uint8Array> {
  const r = await Filesystem.readFile({ path, directory: Directory.Data });
  return desdeBase64(typeof r.data === 'string' ? r.data : aBase64(new Uint8Array(await r.data.arrayBuffer())));
}

export async function cargarBaseDatos(): Promise<Uint8Array | null> {
  if (escritorio) {
    return escritorio.leer();
  }
  if (!esNativo) {
    return idbGet(ARCHIVO);
  }
  if (await existe(ARCHIVO)) {
    return leerNativo(ARCHIVO);
  }
  // Un guardado interrumpido tras borrar el original deja solo el temporal
  if (await existe(ARCHIVO_TMP)) {
    return leerNativo(ARCHIVO_TMP);
  }
  return null;
}

/** Guardado atómico: temporal → borrar original → renombrar. */
export async function guardarBaseDatos(bytes: Uint8Array): Promise<void> {
  if (escritorio) {
    await escritorio.guardar(bytes);
    return;
  }
  if (!esNativo) {
    return idbPut(ARCHIVO, bytes);
  }
  await Filesystem.writeFile({ path: ARCHIVO_TMP, directory: Directory.Data, data: aBase64(bytes) });
  if (await existe(ARCHIVO)) {
    await Filesystem.deleteFile({ path: ARCHIVO, directory: Directory.Data });
  }
  await Filesystem.rename({ from: ARCHIVO_TMP, to: ARCHIVO, directory: Directory.Data, toDirectory: Directory.Data });
}

/* ---------------- Exportar / importar archivos ---------------- */

/** Entrega un archivo al usuario (descarga o diálogo de compartir). */
export async function entregarArchivo(nombre: string, contenido: string, mime: string): Promise<void> {
  if (esNativo) {
    const r = await Filesystem.writeFile({ path: nombre, directory: Directory.Cache, data: contenido, encoding: Encoding.UTF8 });
    await Share.share({ title: nombre, files: [r.uri], dialogTitle: 'Guardar o enviar ' + nombre });
    return;
  }
  // WebView2 en Tauri ignora las descargas <a download>
  if (escritorio?.guardarArchivo) {
    await escritorio.guardarArchivo(nombre, contenido);
    return;
  }
  const url = URL.createObjectURL(new Blob([contenido], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = nombre;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/** Plugin nativo (android/.../LectorArchivosPlugin.java): lee con ContentResolver. */
const LectorArchivos = registerPlugin<{ elegirTexto(): Promise<{ texto?: string }> }>('LectorArchivos');

/** Abre el selector de archivos y devuelve el texto del elegido (o null). */
export async function elegirArchivoTexto(accept: string): Promise<string | null> {
  // En Android el <input type="file"> del WebView puede leer vacíos o truncados
  // los archivos de Dropbox/Drive; se usa el lector nativo.
  if (esNativo) return (await LectorArchivos.elegirTexto()).texto ?? null;
  return new Promise(ok => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.addEventListener('change', async () => {
      const f = input.files?.[0];
      ok(f ? await f.text() : null);
    });
    input.click();
  });
}

/** Abre una URL externa (explorador de bloques) en el navegador del sistema. */
export function abrirExterno(url: string): void {
  window.open(url, '_blank', 'noopener');
}

/* ---------------- Barras del sistema (Android) ---------------- */

/** Plugin nativo (android/.../BarrasSistemaPlugin.java): fondo e iconos de las barras de estado y navegación. */
const BarrasSistema = registerPlugin<{ estilo(opciones: { claro: boolean; fondo?: string }): Promise<void> }>('BarrasSistema');

/**
 * Barras del sistema acordes al tema visible: el de la app puede no coincidir
 * con el del dispositivo y, sin esto, quedan blancas con iconos blancos.
 */
export function sincronizarBarrasSistema(): void {
  if (!esNativo) return;
  const tema = document.documentElement.dataset.tema;
  const claro = tema === 'claro' || (tema !== 'oscuro' && matchMedia('(prefers-color-scheme: light)').matches);
  const fondo = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  void BarrasSistema.estilo({ claro, fondo });
}
