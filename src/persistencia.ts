/**
 * Guardado automático de la base de datos: cada modificación programa un
 * volcado (agrupando ráfagas de cambios) y se fuerza al pasar la app a
 * segundo plano.
 */
import { exportarBytes } from './db/sqlite';
import { guardarBaseDatos } from './plataforma';

const RETARDO_MS = 400;
let temporizador: number | null = null;
let sucio = false;
let enCurso: Promise<void> = Promise.resolve();

export function marcarCambio(): void {
  sucio = true;
  if (temporizador !== null) return;
  temporizador = window.setTimeout(() => {
    temporizador = null;
    void guardarAhora();
  }, RETARDO_MS);
}

/** Guarda ya si hay cambios pendientes (serializado: nunca dos guardados a la vez). */
export function guardarAhora(): Promise<void> {
  if (temporizador !== null) {
    window.clearTimeout(temporizador);
    temporizador = null;
  }
  // La cadena nunca queda rechazada: si no, un fallo bloquearía todos los guardados siguientes
  enCurso = enCurso.then(async () => {
    if (!sucio) return;
    sucio = false;
    try {
      await guardarBaseDatos(exportarBytes());
    } catch (e) {
      sucio = true;
      console.error('No se pudo guardar la base de datos', e);
    }
  });
  return enCurso;
}
