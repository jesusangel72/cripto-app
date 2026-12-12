/**
 * Avisos no bloqueantes (sustituyen a window.alert, que corta la interacción
 * y no existe en algunos entornos). Se apilan en la esquina inferior y se
 * cierran solos; el usuario puede cerrarlos antes o fijarlos con el ratón.
 */
export type TipoToast = 'ok' | 'error' | 'warn' | 'info';

/** Duración automática en ms; error no se cierra solo (puede ser largo). */
const DURACION: Record<TipoToast, number> = { ok: 4500, info: 4500, warn: 8000, error: 0 };

let caja: HTMLElement | null = null;

function contenedor(): HTMLElement {
  if (!caja || !caja.isConnected) {
    caja = document.createElement('div');
    caja.className = 'toasts';
    caja.setAttribute('aria-live', 'polite');
    document.body.append(caja);
  }
  return caja;
}

/** Muestra un aviso. `ms` sobreescribe la duración por tipo (0 = fijo). */
export function toast(mensaje: string, tipo: TipoToast = 'info', ms?: number): void {
  const padre = contenedor();
  const t = document.createElement('div');
  t.className = 'toast toast-' + tipo;
  t.setAttribute('role', tipo === 'error' ? 'alert' : 'status');

  const txt = document.createElement('span');
  txt.textContent = mensaje; // texto plano: nunca HTML inyectado
  txt.className = 'toast-txt';

  const cerrar = document.createElement('button');
  cerrar.type = 'button';
  cerrar.className = 'toast-cerrar';
  cerrar.setAttribute('aria-label', 'Cerrar aviso');
  cerrar.textContent = '×';

  t.append(txt, cerrar);
  padre.append(t);
  requestAnimationFrame(() => t.classList.add('visible'));

  let temporizador = 0;
  const quitar = () => {
    window.clearTimeout(temporizador);
    t.classList.remove('visible');
    window.setTimeout(() => t.remove(), 250);
  };
  cerrar.addEventListener('click', quitar);
  t.addEventListener('mouseenter', () => window.clearTimeout(temporizador));
  t.addEventListener('mouseleave', () => {
    const dur = ms ?? DURACION[tipo];
    if (dur > 0) temporizador = window.setTimeout(quitar, dur);
  });

  const dur = ms ?? DURACION[tipo];
  if (dur > 0) temporizador = window.setTimeout(quitar, dur);
}
