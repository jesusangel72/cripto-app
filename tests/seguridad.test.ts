import { beforeEach, describe, expect, it } from 'vitest';
import { comprobarHash, establecerPin, hashPin, hayPin, quitarPin, verificarPin } from '../src/core/seguridad';
import { guardarAjuste, leerAjuste } from '../src/db/ajustes';
import { exportarRespaldo, importarRespaldo } from '../src/db/respaldo';
import { bdNueva } from './bd';

describe('PIN de bloqueo', () => {
  beforeEach(async () => {
    await bdNueva();
  });

  it('guarda un hash con sal, nunca el PIN', async () => {
    const h1 = await hashPin('1234');
    const h2 = await hashPin('1234');
    expect(h1).not.toContain('1234');
    expect(h1).not.toBe(h2); // sal distinta
    expect(await comprobarHash('1234', h1)).toBe(true);
    expect(await comprobarHash('4321', h1)).toBe(false);
  });

  it('rechaza formatos no válidos', async () => {
    await expect(hashPin('12')).rejects.toThrow(/4 y 8/);
    await expect(hashPin('12ab')).rejects.toThrow(/4 y 8/);
    await expect(hashPin('123456789')).rejects.toThrow(/4 y 8/);
  });

  it('verifica y, tras 5 fallos seguidos, obliga a esperar', async () => {
    await establecerPin('2468');
    expect(hayPin()).toBe(true);
    const t0 = 1_000_000;
    for (let i = 1; i <= 4; i++) {
      expect(await verificarPin('0000', t0)).toEqual({ ok: false, esperaMs: 0 });
    }
    expect(await verificarPin('0000', t0)).toEqual({ ok: false, esperaMs: 30_000 });
    // Durante la espera ni siquiera el PIN correcto entra
    expect((await verificarPin('2468', t0 + 1000)).ok).toBe(false);
    // Pasada la espera, el correcto entra y reinicia el contador
    expect(await verificarPin('2468', t0 + 31_000)).toEqual({ ok: true, esperaMs: 0 });
    expect(await verificarPin('0000', t0 + 32_000)).toEqual({ ok: false, esperaMs: 0 });
    expect((await verificarPin('2468', t0 + 33_000)).ok).toBe(true);
  });

  it('las copias de seguridad no llevan el PIN ni lo pisan al importarlas', async () => {
    await establecerPin('2468');
    guardarAjuste('bloqueo_tras', '5');
    const copia = exportarRespaldo();
    const claves = copia.tablas.ajustes.map(f => f.clave);
    expect(claves).not.toContain('pin_hash');
    expect(claves).not.toContain('bloqueo_tras');

    const hash = leerAjuste('pin_hash');
    importarRespaldo(copia);
    expect(leerAjuste('pin_hash')).toBe(hash);

    quitarPin();
    importarRespaldo({ ...copia, tablas: { ...copia.tablas, ajustes: [...copia.tablas.ajustes, { clave: 'pin_hash', valor: 'x' }] } });
    expect(hayPin()).toBe(false);
  });
});
