/**
 * Importadores de movimientos desde direcciones públicas de wallets
 * (port de src/importadores.php).
 *
 * Cada importador devuelve movimientos normalizados:
 *   { ref: id único y estable, fecha: 'YYYY-MM-DD HH:MM:SS',
 *     tipo: 'BUY' (entrada) | 'SELL' (salida), cantidad: unidades }
 *
 * Solo se importan transferencias de la moneda nativa de cada red.
 */
import { leerAjuste } from '../db/ajustes';
import { ahoraLocal, fechaDesdeEpoch, fechaLocal } from './fechas';
import { construirQuery, ErrorHttp, esperar, httpGetJson, httpPostJson } from './http';

export interface Movimiento {
  ref: string;
  fecha: string;
  tipo: 'BUY' | 'SELL';
  cantidad: number;
}

export interface Importador {
  movimientos(direccion: string, limite: number): Promise<Movimiento[]>;
}

export type Cadena = 'btc' | 'eth' | 'bnb' | 'sol' | 'trx' | 'ada';

/* ---------------- Utilidades ---------------- */

/** Importe en unidad mínima (wei, lamports, sun, lovelace) → unidades, con precisión de entero grande. */
export function unidadesDesdeMinimas(v: unknown, decimales: number): number {
  const s = String(v ?? '').trim();
  if (!/^-?\d+$/.test(s)) {
    const n = Number(s);
    return s !== '' && Number.isFinite(n) ? n / 10 ** decimales : 0;
  }
  const neg = s.startsWith('-');
  const abs = (neg ? s.slice(1) : s).padStart(decimales + 1, '0');
  const txt = abs.slice(0, abs.length - decimales) + '.' + abs.slice(abs.length - decimales);
  return (neg ? -1 : 1) * parseFloat(txt);
}

const ALFABETO_B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** Codifica bytes en Base58. */
export function base58Codificar(bytes: Uint8Array): string {
  let ceros = 0;
  while (ceros < bytes.length && bytes[ceros] === 0) ceros++;
  let n = 0n;
  for (let i = ceros; i < bytes.length; i++) n = n * 256n + BigInt(bytes[i]);
  let salida = '';
  while (n > 0n) {
    salida = ALFABETO_B58[Number(n % 58n)] + salida;
    n /= 58n;
  }
  return '1'.repeat(ceros) + salida;
}

function hexABytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

async function sha256(datos: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', datos as BufferSource));
}

/** Dirección TRON en hex (prefijo 41) → Base58Check. */
export async function tronHexABase58(hex: string): Promise<string> {
  const h = String(hex).toLowerCase().replace(/^0x/, '');
  if (h.length !== 42 || !/^[0-9a-f]+$/.test(h)) {
    return '';
  }
  const bin = hexABytes(h);
  const chk = (await sha256(await sha256(bin))).slice(0, 4);
  const total = new Uint8Array(bin.length + 4);
  total.set(bin);
  total.set(chk, bin.length);
  return base58Codificar(total);
}

/** Timestamp ISO-8601 (o epoch) → 'YYYY-MM-DD HH:MM:SS' local. */
export function fechaDesdeIso(iso: unknown): string | null {
  if (iso === null || iso === undefined || iso === '') {
    return null;
  }
  if (typeof iso === 'number' || /^\d+$/.test(String(iso))) {
    return fechaDesdeEpoch(Number(iso));
  }
  const d = new Date(String(iso).trim());
  return Number.isNaN(d.getTime()) ? null : fechaLocal(d);
}

const aleatorio = () => 't' + Math.random().toString(36).slice(2, 15);

/* ---------------- Bitcoin · Blockstream Esplora ---------------- */

export class ImportadorBtc implements Importador {
  async movimientos(direccion: string, limite: number): Promise<Movimiento[]> {
    const base = 'https://blockstream.info/api/address/' + encodeURIComponent(direccion) + '/txs/chain';
    const movs: Movimiento[] = [];
    let vistos = 0;
    let ultimo: string | null = null;

    while (vistos < limite) {
      const url: string = ultimo !== null ? base + '/' + encodeURIComponent(ultimo) : base;
      const lote = await httpGetJson(url);
      if (!Array.isArray(lote) || lote.length === 0) break;
      for (const tx of lote) {
        const m = this.parseTx(tx, direccion);
        if (m) movs.push(m);
        vistos++;
        ultimo = String(tx?.txid ?? '');
        if (vistos >= limite) break;
      }
      if (lote.length < 25) break;
    }
    return movs;
  }

  /** Flujo neto de la dirección en la transacción. */
  parseTx(tx: any, direccion: string): Movimiento | null {
    let recibido = 0;
    let enviado = 0;
    let nosotros = false;
    const dir = direccion.toLowerCase();
    for (const vin of tx?.vin ?? []) {
      const prev = vin?.prevout;
      if (prev && String(prev.scriptpubkey_address ?? '').toLowerCase() === dir) {
        enviado += Number(prev.value ?? 0);
        nosotros = true;
      }
    }
    for (const vout of tx?.vout ?? []) {
      if (String(vout?.scriptpubkey_address ?? '').toLowerCase() === dir) {
        recibido += Number(vout.value ?? 0);
        nosotros = true;
      }
    }
    if (!nosotros) return null;
    const neto = (recibido - enviado) / 1e8;
    if (Math.abs(neto) < 1e-8) return null;
    const blockTime = Number(tx?.status?.block_time ?? 0);
    return {
      ref: 'btc:' + (tx?.txid ?? aleatorio()) + ':' + (neto > 0 ? 'in' : 'out'),
      fecha: blockTime > 0 ? fechaDesdeEpoch(blockTime) : ahoraLocal(),
      tipo: neto > 0 ? 'BUY' : 'SELL',
      cantidad: Math.abs(neto),
    };
  }
}

/* ---------------- Ethereum · Blockscout v2 ---------------- */

export class ImportadorEth implements Importador {
  static readonly BASE = 'https://eth.blockscout.com/api/v2';

  async movimientos(direccion: string, limite: number): Promise<Movimiento[]> {
    const dir = direccion.toLowerCase();
    let url = ImportadorEth.BASE + '/addresses/' + dir + '/transactions';
    const movs: Movimiento[] = [];
    let vistos = 0;

    while (vistos < limite) {
      const json = await httpGetJson(url);
      const items = json?.items;
      if (!Array.isArray(items) || items.length === 0) break;
      for (const tx of items) {
        const m = this.parseTx(tx, dir);
        if (m) movs.push(m);
        vistos++;
        if (vistos >= limite) break;
      }
      const npp = json?.next_page_params;
      if (!npp || typeof npp !== 'object' || Object.keys(npp).length === 0) break;
      url = ImportadorEth.BASE + '/addresses/' + dir + '/transactions?' + construirQuery(npp);
    }
    return movs;
  }

  parseTx(tx: any, dir: string): Movimiento | null {
    if (tx?.result !== undefined && tx.result !== null && tx.result !== '' && tx.result !== 'success') {
      return null; // transacción fallida
    }
    const valor = unidadesDesdeMinimas(String(tx?.value ?? '0'), 18);
    if (valor <= 0) return null;
    const de = String(tx?.from?.hash ?? '').toLowerCase();
    const a = String(tx?.to?.hash ?? '').toLowerCase();
    let tipo: 'BUY' | 'SELL';
    if (a === dir) tipo = 'BUY';
    else if (de === dir) tipo = 'SELL';
    else return null;
    return {
      ref: 'eth:' + String(tx?.hash ?? aleatorio()) + ':' + (tipo === 'BUY' ? 'in' : 'out'),
      fecha: fechaDesdeIso(tx?.timestamp) ?? ahoraLocal(),
      tipo,
      cantidad: valor,
    };
  }
}

/* ---------------- BNB Chain · Etherscan API V2 (chainid=56) ---------------- */

export class ImportadorBnb implements Importador {
  async movimientos(direccion: string, limite: number): Promise<Movimiento[]> {
    const clave = leerAjuste('etherscan_api_key').trim();
    if (clave === '') {
      throw new Error('La importación de BNB requiere una clave gratuita de Etherscan. Configúrala en Ajustes.');
    }
    const url = 'https://api.etherscan.io/v2/api?chainid=56&module=account&action=txlist'
      + '&address=' + encodeURIComponent(direccion)
      + '&startblock=0&endblock=99999999&page=1&offset=' + Math.min(200, limite)
      + '&sort=desc&apikey=' + encodeURIComponent(clave);

    const json = await httpGetJson(url);
    if (String(json?.status ?? '') !== '1') {
      const msg = String(json?.result ?? 'respuesta no válida');
      if (/invalid|missing/i.test(msg)) throw new Error('Clave de Etherscan no válida (revísala en Ajustes).');
      if (/no transactions/i.test(msg)) return [];
      throw new Error('Etherscan: ' + msg);
    }

    const movs: Movimiento[] = [];
    const dir = direccion.toLowerCase();
    for (const tx of Array.isArray(json.result) ? json.result : []) {
      if (String(tx?.isError ?? '0') !== '0') continue;
      const valor = unidadesDesdeMinimas(String(tx?.value ?? '0'), 18);
      if (valor <= 0) continue;
      const de = String(tx?.from ?? '').toLowerCase();
      const a = String(tx?.to ?? '').toLowerCase();
      let tipo: 'BUY' | 'SELL';
      if (a === dir) tipo = 'BUY';
      else if (de === dir) tipo = 'SELL';
      else continue;
      const ts = Number(tx?.timeStamp ?? 0);
      movs.push({
        ref: 'bnb:' + (tx?.hash ?? aleatorio()) + ':' + (tipo === 'BUY' ? 'in' : 'out'),
        fecha: ts > 0 ? fechaDesdeEpoch(ts) : ahoraLocal(),
        tipo,
        cantidad: valor,
      });
      if (movs.length >= limite) break;
    }
    return movs;
  }
}

/* ---------------- Solana · RPC público ---------------- */

export class ImportadorSol implements Importador {
  static readonly RPC = 'https://api.mainnet-beta.solana.com';

  async movimientos(direccion: string, limite: number): Promise<Movimiento[]> {
    // 1) Últimas firmas de la dirección
    const firmas: any[] = [];
    let antes: string | null = null;
    while (firmas.length < limite) {
      const opts: Record<string, unknown> = { limit: Math.min(1000, limite - firmas.length) };
      if (antes !== null) opts.before = antes;
      const json = await this.rpc('getSignaturesForAddress', [direccion, opts]);
      const lote = json?.result;
      if (!Array.isArray(lote) || lote.length === 0) break;
      for (const f of lote) {
        if ((f?.err ?? null) === null && (f?.blockTime ?? null) !== null) firmas.push(f);
        antes = String(f?.signature ?? '');
        if (firmas.length >= limite) break;
      }
      if (lote.length < Math.min(1000, limite)) break;
    }

    // 2) Detalle de cada transacción (saldo previo/posterior de la dirección)
    const movs: Movimiento[] = [];
    for (const f of firmas) {
      await esperar(120); // cortesía con el RPC público
      const json = await this.rpc('getTransaction', [
        String(f.signature),
        { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'confirmed' },
      ]);
      const r = json?.result;
      if (!r || !Array.isArray(r?.meta?.preBalances) || !Array.isArray(r?.meta?.postBalances)) continue;
      const idx = this.indiceCuenta(r, direccion);
      if (idx < 0) continue;
      const delta = Number(r.meta.postBalances[idx]) - Number(r.meta.preBalances[idx]);
      if (!delta) continue;
      const sol = delta / 1e9;
      movs.push({
        ref: 'sol:' + String(f.signature) + ':' + (sol > 0 ? 'in' : 'out'),
        fecha: fechaDesdeEpoch(Number(f.blockTime)),
        tipo: sol > 0 ? 'BUY' : 'SELL',
        cantidad: Math.abs(sol),
      });
    }
    return movs;
  }

  indiceCuenta(tx: any, direccion: string): number {
    const keys = tx?.transaction?.message?.accountKeys ?? [];
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const pub = typeof k === 'object' && k !== null ? String(k.pubkey ?? '') : String(k);
      if (pub === direccion) return i;
    }
    // Cuentas cargadas (transacciones versionadas): van tras las estáticas
    let base = keys.length;
    for (const grupo of ['writable', 'readonly']) {
      const lista = tx?.meta?.loadedAddresses?.[grupo] ?? [];
      for (let j = 0; j < lista.length; j++) {
        if (String(lista[j]) === direccion) return base + j;
      }
      base += lista.length;
    }
    return -1;
  }

  private rpc(metodo: string, params: unknown[]) {
    return httpPostJson(ImportadorSol.RPC, { jsonrpc: '2.0', id: 1, method: metodo, params });
  }
}

/* ---------------- Tron · TronGrid ---------------- */

export class ImportadorTrx implements Importador {
  static readonly BASE = 'https://api.trongrid.io';

  async movimientos(direccion: string, limite: number): Promise<Movimiento[]> {
    const clave = leerAjuste('trongrid_api_key').trim();
    const cabeceras: Record<string, string> = clave !== '' ? { 'TRON-PRO-API-KEY': clave } : {};
    const movs: Movimiento[] = [];
    let url: string | null = ImportadorTrx.BASE + '/v1/accounts/' + encodeURIComponent(direccion)
      + '/transactions?limit=' + Math.min(200, limite);

    while (url !== null && movs.length < limite) {
      let json: any;
      try {
        json = await httpGetJson(url, cabeceras);
      } catch (e) {
        if (e instanceof ErrorHttp && e.codigo === 429 && clave === '') {
          throw new Error('TronGrid ha limitado las peticiones (HTTP 429). Consigue una clave gratuita en trongrid.io'
            + ' y configúrala en Ajustes, o reinténtalo en unos minutos.');
        }
        throw e;
      }
      if (json?.success !== true) break;
      for (const tx of Array.isArray(json.data) ? json.data : []) {
        const m = await this.parseTx(tx, direccion);
        if (m) movs.push(m);
        if (movs.length >= limite) break;
      }
      url = json?.meta?.links?.next ?? null;
    }
    return movs;
  }

  async parseTx(tx: any, direccion: string): Promise<Movimiento | null> {
    if (tx?.ret?.[0]?.contract_ret !== 'SUCCESS') return null;
    const ts = Number(tx?.block_timestamp ?? 0);
    for (const c of tx?.raw_data?.contract ?? []) {
      if (c?.type !== 'TransferContract') continue; // solo TRX nativo
      const v = c?.parameter?.value ?? {};
      const de = await tronHexABase58(String(v.owner_address ?? ''));
      const a = await tronHexABase58(String(v.to_address ?? ''));
      const cantidad = unidadesDesdeMinimas(String(v.amount ?? '0'), 6);
      if (cantidad <= 0) continue;
      let tipo: 'BUY' | 'SELL';
      if (a === direccion) tipo = 'BUY';
      else if (de === direccion) tipo = 'SELL';
      else continue;
      return {
        ref: 'trx:' + (tx?.txID ?? aleatorio()) + ':' + (tipo === 'BUY' ? 'in' : 'out'),
        fecha: ts > 0 ? fechaDesdeEpoch(Math.floor(ts / 1000)) : ahoraLocal(),
        tipo,
        cantidad,
      };
    }
    return null;
  }
}

/* ---------------- Cardano · Koios ---------------- */

export class ImportadorAda implements Importador {
  static readonly BASE = 'https://api.koios.rest/api/v1';

  async movimientos(direccion: string, limite: number): Promise<Movimiento[]> {
    const filas = await httpPostJson(ImportadorAda.BASE + '/address_txs', { _addresses: [direccion] });
    if (!Array.isArray(filas) || filas.length === 0) return [];
    filas.sort((a, b) => Number(b?.block_height ?? 0) - Number(a?.block_height ?? 0));
    const hashes = filas.map(r => String(r?.tx_hash ?? '')).slice(0, limite).filter(Boolean);

    const movs: Movimiento[] = [];
    for (let i = 0; i < hashes.length; i += 20) {
      const detalles = await httpPostJson(ImportadorAda.BASE + '/tx_info', { _tx_hashes: hashes.slice(i, i + 20) }, {}, 30);
      for (const tx of Array.isArray(detalles) ? detalles : []) {
        const m = this.parseTx(tx, direccion);
        if (m) movs.push(m);
      }
    }
    return movs;
  }

  /**
   * NOTA: la versión PHP dividía el neto entre 1e6 una segunda vez (los
   * importes ya venían convertidos de lovelace a ADA), con lo que las
   * cantidades salían un millón de veces menores y se descartaban. Corregido.
   */
  parseTx(tx: any, direccion: string): Movimiento | null {
    const ts = tx?.tx_timestamp;
    if (ts === null || ts === undefined || ts === '' || !Number.isFinite(Number(ts))) {
      return null; // sin fecha fiable: no se puede valorar
    }
    let recibido = 0;
    let enviado = 0;
    let nosotros = false;
    for (const o of tx?.outputs ?? []) {
      if (o?.payment_addr?.bech32 === direccion) {
        recibido += unidadesDesdeMinimas(String(o.value ?? '0'), 6);
        nosotros = true;
      }
    }
    for (const i of tx?.inputs ?? []) {
      if (i?.payment_addr?.bech32 === direccion) {
        enviado += unidadesDesdeMinimas(String(i.value ?? '0'), 6);
        nosotros = true;
      }
    }
    if (!nosotros) return null;
    const neto = recibido - enviado; // ya en ADA
    if (Math.abs(neto) < 1e-6) return null;
    return {
      ref: 'ada:' + String(tx?.tx_hash ?? aleatorio()) + ':' + (neto > 0 ? 'in' : 'out'),
      fecha: fechaDesdeEpoch(Number(ts)),
      tipo: neto > 0 ? 'BUY' : 'SELL',
      cantidad: Math.abs(neto),
    };
  }
}

/* ---------------- Fábrica y utilidades de cadenas ---------------- */

export function importadorDe(chain: string): Importador | null {
  switch (chain) {
    case 'btc': return new ImportadorBtc();
    case 'eth': return new ImportadorEth();
    case 'bnb': return new ImportadorBnb();
    case 'sol': return new ImportadorSol();
    case 'trx': return new ImportadorTrx();
    case 'ada': return new ImportadorAda();
    default: return null;
  }
}

const NOMBRES: Record<string, string> = {
  btc: 'Bitcoin', eth: 'Ethereum', bnb: 'BNB Chain', sol: 'Solana', trx: 'Tron', ada: 'Cardano',
};

export function nombreCadena(chain: string): string {
  return NOMBRES[chain] ?? chain;
}

const PATRONES: Record<string, RegExp> = {
  btc: /^(?:[13][a-km-zA-HJ-NP-Z1-9]{25,34}|bc1[023456789ac-hj-np-z]{11,71})$/i,
  eth: /^0x[a-fA-F0-9]{40}$/,
  bnb: /^0x[a-fA-F0-9]{40}$/,
  sol: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/,
  trx: /^T[1-9A-HJ-NP-Za-km-z]{33}$/,
  ada: /^addr1[023456789ac-hj-np-z]{20,100}$/,
};

export function validaDireccion(chain: string, address: string): boolean {
  const p = PATRONES[chain];
  return p !== undefined && p.test(String(address).trim());
}

const EXPLORADORES: Record<string, string> = {
  btc: 'https://blockstream.info/address/',
  eth: 'https://etherscan.io/address/',
  bnb: 'https://bscscan.com/address/',
  sol: 'https://solscan.io/account/',
  trx: 'https://tronscan.org/#/address/',
  ada: 'https://cardanoscan.io/address/',
};

export function exploradorUrl(chain: string, address: string): string {
  return (EXPLORADORES[chain] ?? '') + encodeURIComponent(address);
}
