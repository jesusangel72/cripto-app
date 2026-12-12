import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { binancePreciosPares } from '../src/core/binance';
import { registrarCompra, registrarVenta } from '../src/core/fifo';
import {
  actualizarMoneda, cambiarActiva, crearMoneda, eliminarMoneda, listarMonedas, moverMoneda,
} from '../src/core/monedas';
import { carteraActual } from '../src/core/preferencias';
import { aplicarEsquema, MONEDAS_INICIALES } from '../src/db/esquema';
import { q1, run, valor } from '../src/db/sqlite';
import { bdNueva, idMoneda } from './bd';

/** Binance simulado: conoce BTCUSDT, ETHUSDT y PEPEUSDT. */
const PRECIOS: Record<string, string> = { BTCUSDT: '65000.1', ETHUSDT: '3000', PEPEUSDT: '0.00001234' };
function binanceFalso(url: string): Response {
  const u = new URL(url);
  const json = (cuerpo: unknown, status = 200) => new Response(JSON.stringify(cuerpo), { status });
  const symbol = u.searchParams.get('symbol');
  const symbols = u.searchParams.get('symbols');
  if (symbol) {
    return PRECIOS[symbol] ? json({ symbol, price: PRECIOS[symbol] }) : json({ code: -1121, msg: 'Invalid symbol.' }, 400);
  }
  if (symbols) {
    const lista = JSON.parse(symbols) as string[];
    if (lista.some(s => !PRECIOS[s])) return json({ code: -1121, msg: 'Invalid symbol.' }, 400);
    return json(lista.map(s => ({ symbol: s, price: PRECIOS[s] })));
  }
  return json(Object.entries(PRECIOS).map(([s, price]) => ({ symbol: s, price })));
}

describe('Gestión de monedas', () => {
  beforeEach(async () => {
    await bdNueva();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => binanceFalso(url)));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('añade una moneda por ticker, con el par por defecto verificado en Binance', async () => {
    const r = await crearMoneda({ symbol: ' pepe ', name: 'Pepe' });
    expect(r.precio).toBe(0.00001234);
    const m = q1<{ symbol: string; binance_pair: string; active: number; last_price: number }>(
      'SELECT symbol, binance_pair, active, last_price FROM coins WHERE id = ?', [r.id]);
    expect(m).toEqual({ symbol: 'PEPE', binance_pair: 'PEPEUSDT', active: 1, last_price: 0.00001234 });
  });

  it('rechaza pares inexistentes, no USDT, tickers repetidos y redes ya asignadas', async () => {
    await expect(crearMoneda({ symbol: 'NOEXISTE', name: '' })).rejects.toThrow(/no existe en Binance/);
    await expect(crearMoneda({ symbol: 'PEPE', name: '', binance_pair: 'PEPEBTC' })).rejects.toThrow(/USDT/);
    await expect(crearMoneda({ symbol: 'BTC', name: 'otra' })).rejects.toThrow(/Ya existe/);
    await expect(crearMoneda({ symbol: 'PEPE', name: '', chain: 'eth' })).rejects.toThrow(/ya está asignada a ETH/);
    await expect(crearMoneda({ symbol: 'PE-PE', name: '' })).rejects.toThrow(/letras y números/);
    expect(Number(valor("SELECT COUNT(*) FROM coins WHERE symbol LIKE 'PE%'"))).toBe(0);
  });

  it('sin conexión no se añade y se explica el motivo', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    await expect(crearMoneda({ symbol: 'PEPE', name: '' })).rejects.toThrow(/No se pudo contactar con Binance/);
  });

  it('edita y solo revalida en Binance si cambia el par', async () => {
    const btc = idMoneda('BTC');
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockClear();
    await actualizarMoneda(btc, { symbol: 'BTC', name: 'Bitcoin (cold)', binance_pair: 'BTCUSDT', chain: 'btc' });
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(actualizarMoneda(btc, { symbol: 'BTC', name: 'x', binance_pair: 'XXXUSDT', chain: 'btc' }))
      .rejects.toThrow(/no existe/);
    expect(q1('SELECT name, binance_pair FROM coins WHERE id = ?', [btc])).toEqual({ name: 'Bitcoin (cold)', binance_pair: 'BTCUSDT' });
  });

  it('no desactiva con posición abierta ni elimina con historial', () => {
    const c = carteraActual().id;
    const eth = idMoneda('ETH');
    registrarCompra(c, eth, 1, 2000, 0, '2026-01-01 00:00:00');
    expect(() => cambiarActiva(eth, false)).toThrow(/posición abierta en Principal/);
    expect(() => eliminarMoneda(eth)).toThrow(/1 operación/);

    registrarVenta(c, eth, 1, 2500, 0, '2026-02-01 00:00:00');
    cambiarActiva(eth, false); // posición cerrada: ya se puede
    expect(Number(valor('SELECT active FROM coins WHERE id = ?', [eth]))).toBe(0);
    expect(() => eliminarMoneda(eth)).toThrow(/Puedes desactivarla/);

    const apt = idMoneda('APT');
    eliminarMoneda(apt);
    expect(q1('SELECT id FROM coins WHERE id = ?', [apt])).toBeNull();
  });

  it('una moneda eliminada no reaparece al reiniciar (catálogo sembrado una vez)', () => {
    eliminarMoneda(idMoneda('APT'));
    aplicarEsquema();
    expect(q1("SELECT id FROM coins WHERE symbol = 'APT'")).toBeNull();
    expect(Number(valor('SELECT COUNT(*) FROM coins'))).toBe(MONEDAS_INICIALES.length - 1);
  });

  it('reordena intercambiando con la vecina', () => {
    const [primera, segunda] = listarMonedas();
    moverMoneda(segunda.id, -1);
    const [n1, n2] = listarMonedas();
    expect([n1.symbol, n2.symbol]).toEqual([segunda.symbol, primera.symbol]);
    moverMoneda(n1.id, -1); // ya es la primera: no hace nada
    expect(listarMonedas()[0].symbol).toBe(segunda.symbol);
  });

  it('navegador: el 400 de Binance llega sin CORS (error de red) y aun así se distingue de "sin conexión"', async () => {
    // Simula Chromium: las respuestas 400 de Binance no traen Access-Control-Allow-Origin
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const r = binanceFalso(url);
      if (r.status === 400) throw new TypeError('Failed to fetch');
      return r;
    }));
    await expect(crearMoneda({ symbol: 'NOEXISTE', name: '' })).rejects.toThrow(/no existe en Binance/);
    expect((await crearMoneda({ symbol: 'PEPE', name: '' })).precio).toBe(0.00001234);
    run("UPDATE coins SET binance_pair = 'RETIRADOUSDT' WHERE symbol = 'DOGE'");
    expect(await binancePreciosPares(['BTCUSDT', 'RETIRADOUSDT'])).toEqual({ BTCUSDT: 65000.1 });
  });

  it('un par retirado no deja sin precios al resto', async () => {
    run("UPDATE coins SET binance_pair = 'RETIRADOUSDT' WHERE symbol = 'DOGE'");
    const p = await binancePreciosPares(['BTCUSDT', 'RETIRADOUSDT', 'ETHUSDT']);
    expect(p).toEqual({ BTCUSDT: 65000.1, ETHUSDT: 3000 });
  });
});
