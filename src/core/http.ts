/**
 * Transporte HTTP JSON.
 *
 * En Android, `CapacitorHttp` (capacitor.config.ts) sustituye a `fetch` por
 * la pila HTTP nativa, así que no hay restricciones CORS. En navegador se
 * usa el `fetch` normal (todas las APIs empleadas admiten CORS).
 */

export const HTTP_TIMEOUT_SEG = 10;

export class ErrorHttp extends Error {
  constructor(mensaje: string, public codigo = 0) {
    super(mensaje);
    this.name = 'ErrorHttp';
  }
}

export interface OpcionesHttp {
  method?: 'GET' | 'POST';
  body?: unknown;
  headers?: Record<string, string>;
  timeout?: number;
}

function hostDe(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * Petición que devuelve JSON (objeto o array). Lanza ErrorHttp en caso de
 * fallo de red, HTTP >= 400 o respuesta no JSON.
 */
export async function httpJson(url: string, opciones: OpcionesHttp = {}): Promise<any> {
  const host = hostDe(url);
  const cabeceras: Record<string, string> = { Accept: 'application/json', ...(opciones.headers ?? {}) };
  let cuerpo: string | undefined;
  if (opciones.body !== undefined) {
    cuerpo = JSON.stringify(opciones.body);
    cabeceras['Content-Type'] = 'application/json';
  }

  const control = new AbortController();
  const temporizador = setTimeout(() => control.abort(), (opciones.timeout ?? HTTP_TIMEOUT_SEG) * 1000);
  let resp: Response;
  try {
    resp = await fetch(url, {
      method: opciones.method ?? (cuerpo !== undefined ? 'POST' : 'GET'),
      headers: cabeceras,
      body: cuerpo,
      signal: control.signal,
    });
  } catch (e) {
    const msg = (e as Error)?.name === 'AbortError' ? 'tiempo de espera agotado' : String((e as Error)?.message ?? e);
    throw new ErrorHttp('No se pudo contactar con la API ' + host + ': ' + msg);
  } finally {
    clearTimeout(temporizador);
  }

  if (resp.status >= 400) {
    throw new ErrorHttp('La API respondió HTTP ' + resp.status + ' (' + host + ').', resp.status);
  }
  let datos: unknown;
  try {
    datos = await resp.json();
  } catch {
    throw new ErrorHttp('Respuesta no válida de la API (' + host + ').');
  }
  if (datos === null || typeof datos !== 'object') {
    throw new ErrorHttp('Respuesta no válida de la API (' + host + ').');
  }
  return datos;
}

export function httpGetJson(url: string, headers: Record<string, string> = {}, timeout = HTTP_TIMEOUT_SEG) {
  return httpJson(url, { method: 'GET', headers, timeout });
}

export function httpPostJson(url: string, body: unknown, headers: Record<string, string> = {}, timeout = HTTP_TIMEOUT_SEG) {
  return httpJson(url, { method: 'POST', body, headers, timeout });
}

/** Equivalente a http_build_query() de PHP para objetos planos (omite null). */
export function construirQuery(params: Record<string, unknown>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === null || v === undefined) continue;
    u.append(k, typeof v === 'boolean' ? (v ? '1' : '0') : String(v));
  }
  return u.toString();
}

export const esperar = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
