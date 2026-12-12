import { beforeEach, describe, expect, it, vi } from 'vitest';

const guardarBaseDatos = vi.fn<(bytes: Uint8Array) => Promise<void>>();
vi.mock('../src/plataforma', () => ({ guardarBaseDatos: (b: Uint8Array) => guardarBaseDatos(b) }));
vi.mock('../src/db/sqlite', () => ({ exportarBytes: () => new Uint8Array([1]) }));

describe('Guardado automático', () => {
  beforeEach(() => {
    guardarBaseDatos.mockReset();
    vi.stubGlobal('window', globalThis);
  });

  it('sigue guardando después de un guardado fallido', async () => {
    const { guardarAhora, marcarCambio } = await import('../src/persistencia');
    guardarBaseDatos.mockRejectedValueOnce(new Error('disco lleno'));
    marcarCambio();
    await guardarAhora(); // falla: el cambio queda pendiente
    guardarBaseDatos.mockResolvedValueOnce(undefined);
    marcarCambio();
    await guardarAhora();
    expect(guardarBaseDatos).toHaveBeenCalledTimes(2);
  });
});
