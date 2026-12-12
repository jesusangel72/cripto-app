/**
 * Paridad con la versión PHP sobre datos REALES (opcional, ver README → Tests).
 *
 *   CRIPTO_MYSQL_JSON=datos.json [CRIPTO_REF_JSON=referencia.json] npm test
 *
 * Comprueba que el FIFO recalculado en TypeScript asigna exactamente los
 * mismos lotes y beneficios que guardó PHP en MySQL y, con el archivo de
 * referencia, que posiciones y beneficio fiscal (USD y EUR) coinciden.
 */
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { estado } from '../src/core/estado';
import { obtenerPosicion, recalcularFifo, sumarRealizadoFiscal } from '../src/core/fifo';
import { prepararCambios } from '../src/core/preferencias';
import { importarRespaldo } from '../src/db/respaldo';
import { q } from '../src/db/sqlite';
import { bdNueva } from './bd';

const DATOS = process.env.CRIPTO_MYSQL_JSON ?? '';
const REF = process.env.CRIPTO_REF_JSON ?? '';

interface RefCartera {
  total: number;
  monedas: Record<string, { qty: number; coste: number; fiscal: number }>;
}

describe.skipIf(!DATOS || !existsSync(DATOS))('Paridad con PHP/MySQL (datos reales)', () => {
  it('el FIFO recalculado coincide con el guardado por PHP', async () => {
    await bdNueva();
    importarRespaldo(JSON.parse(readFileSync(DATOS, 'utf8')));
    const lotes = () => q('SELECT sale_id, buy_id, quantity FROM sale_lots ORDER BY sale_id, buy_id');
    const beneficios = () => q("SELECT id, realized_profit FROM operations WHERE type = 'SELL' ORDER BY id");
    const lotesPhp = lotes();
    const benePhp = beneficios();
    expect(lotesPhp.length).toBeGreaterThan(0);

    for (const p of q<{ cartera_id: number; coin_id: number }>('SELECT DISTINCT cartera_id, coin_id FROM operations')) {
      recalcularFifo(p.coin_id);
    }
    expect(lotes()).toEqual(lotesPhp);
    expect(beneficios()).toEqual(benePhp);
  });

  it.skipIf(!REF || !existsSync(REF))('posiciones y beneficio fiscal coinciden (USD y EUR)', { timeout: 60000 }, async () => {
    const ref = JSON.parse(readFileSync(REF, 'utf8')) as Record<'USD' | 'EUR', Record<string, RefCartera>>;
    for (const moneda of ['USD', 'EUR'] as const) {
      estado.moneda = moneda;
      await prepararCambios();
      for (const [cid, r] of Object.entries(ref[moneda])) {
        expect(sumarRealizadoFiscal(Number(cid)), `${moneda} cartera ${cid}`).toBeCloseTo(r.total, 6);
        for (const [coin, m] of Object.entries(r.monedas)) {
          const pos = obtenerPosicion(Number(cid), Number(coin));
          expect(pos.cantidad).toBeCloseTo(m.qty, 8);
          expect(pos.costeBase).toBeCloseTo(m.coste, 6);
          expect(sumarRealizadoFiscal(Number(cid), Number(coin)), `${moneda} ${cid}/${coin}`).toBeCloseTo(m.fiscal, 6);
        }
      }
    }
  });
});
