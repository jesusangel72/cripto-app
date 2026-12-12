/**
 * Pantalla de bloqueo: tapa toda la app hasta introducir el PIN (o la
 * huella en Android). Se muestra al arrancar y al volver a la app tras
 * pasar en segundo plano más minutos de los configurados.
 */
import { App } from '@capacitor/app';
import { run } from '../db/sqlite';
import { aplicarEsquema } from '../db/esquema';
import { e } from '../core/formato';
import { esperaRestante, hayPin, huellaActivada, minutosBloqueo, verificarPin } from '../core/seguridad';
import { guardarAhora } from '../persistencia';
import { escritorio, esNativo } from '../plataforma';
import { confirmar } from './dialogo';

let abierto: Promise<void> | null = null;
/** Diálogos del sistema (huella) pausan la app: esos pause/resume no cuentan. */
let autenticando = false;
let ocultoDesde: number | null = null;
/** Motivo del último fallo de pedirHuella() (para mostrarlo en Ajustes). */
export let ultimoErrorHuella = '';

/** Motivos de Android (BiometricManager) traducidos. */
const MOTIVOS: [RegExp, string][] = [
  [/not have any biometrics enrolled/i, 'No hay ninguna huella registrada en el móvil. Añádela en los ajustes de seguridad de Android.'],
  [/no biometric hardware/i, 'Este dispositivo no tiene lector de huella.'],
  [/currently unavailable/i, 'El lector de huella no está disponible ahora mismo. Inténtalo más tarde.'],
  [/security update/i, 'Android necesita una actualización de seguridad para usar la huella.'],
  [/not supported|unsupported/i, 'Esta versión de Android no admite la huella para apps.'],
];

/** Desbloqueo biométrico del sistema: huella en Android, Windows Hello en el escritorio (Tauri). */
const hayHello = !!escritorio?.helloVerificar;
export const biometriaSoportada = esNativo || hayHello;
export const nombreBiometria = esNativo ? 'la huella' : 'Windows Hello';

/** ¿Se puede usar la huella / Windows Hello? Si no, el motivo (para explicárselo al usuario). */
export async function estadoHuella(): Promise<{ disponible: boolean; motivo: string }> {
  if (hayHello && escritorio?.helloEstado) {
    try {
      const motivo = await escritorio.helloEstado();
      return { disponible: motivo === '', motivo };
    } catch (err) {
      return { disponible: false, motivo: 'No se pudo consultar Windows Hello: ' + ((err as Error)?.message ?? String(err)) };
    }
  }
  if (!esNativo) return { disponible: false, motivo: 'El desbloqueo biométrico no está disponible en esta versión.' };
  try {
    const { BiometricAuth } = await import('@aparajita/capacitor-biometric-auth');
    const r = await BiometricAuth.checkBiometry();
    if (r.isAvailable) return { disponible: true, motivo: '' };
    const motivo = MOTIVOS.find(([re]) => re.test(r.reason))?.[1]
      ?? ('No se puede usar la huella' + (r.reason ? ': ' + r.reason : '.'));
    return { disponible: false, motivo };
  } catch (err) {
    return { disponible: false, motivo: 'No se pudo consultar el lector de huella: ' + ((err as Error)?.message ?? String(err)) };
  }
}

export async function huellaDisponible(): Promise<boolean> {
  return (await estadoHuella()).disponible;
}

/** Pide la huella. true si se reconoce; false si se cancela o falla. */
export async function pedirHuella(motivo = 'Desbloquear Cripto Cartera Fiscal FIFO'): Promise<boolean> {
  if (hayHello && escritorio?.helloVerificar) {
    autenticando = true;
    try {
      const ok = await escritorio.helloVerificar(motivo);
      ultimoErrorHuella = ok ? '' : 'cancelado';
      return ok;
    } catch (err) {
      ultimoErrorHuella = (err as Error)?.message ?? String(err);
      return false;
    } finally {
      autenticando = false;
    }
  }
  if (!esNativo) return false;
  autenticando = true;
  try {
    const { BiometricAuth } = await import('@aparajita/capacitor-biometric-auth');
    // Un único texto: Android ya muestra el nombre de la app encima del diálogo
    // (título = androidTitle; subtítulo y descripción = androidSubtitle y reason).
    await BiometricAuth.authenticate({
      androidTitle: motivo,
      cancelTitle: 'Usar PIN',
      allowDeviceCredential: false,
    });
    ultimoErrorHuella = '';
    return true;
  } catch (err) {
    ultimoErrorHuella = (err as Error)?.message ?? String(err);
    return false;
  } finally {
    autenticando = false;
  }
}

/** Muestra la pantalla de bloqueo (si hay PIN) y resuelve al desbloquear. */
export function bloquear(): Promise<void> {
  if (!hayPin()) return Promise.resolve();
  abierto ??= mostrar().finally(() => {
    abierto = null;
  });
  return abierto;
}

function mostrar(): Promise<void> {
  return new Promise(resolver => {
    const capa = document.createElement('div');
    capa.className = 'bloqueo';
    capa.setAttribute('role', 'dialog');
    capa.setAttribute('aria-modal', 'true');
    capa.setAttribute('aria-label', 'App bloqueada');
    const huella = biometriaSoportada && huellaActivada();
    capa.innerHTML = `
      <div class="bloqueo-caja">
        <div class="bloqueo-marca"><img class="brand-icon" src="icono.png" alt="" width="30" height="30"> Cripto Cartera Fiscal FIFO</div>
        <p class="bloqueo-titulo">Introduce tu PIN</p>
        <div class="bloqueo-puntos" aria-live="polite"></div>
        <p class="bloqueo-error" role="alert"></p>
        <div class="bloqueo-teclado">
          ${[1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => `<button type="button" data-tecla="${n}">${n}</button>`).join('')}
          <button type="button" data-tecla="borrar" aria-label="Borrar">⌫</button>
          <button type="button" data-tecla="0">0</button>
          <button type="button" data-tecla="ok" class="bloqueo-ok" aria-label="Desbloquear">✓</button>
        </div>
        ${huella ? '<button type="button" class="btn bloqueo-huella" data-huella>' + (esNativo ? '☝ Usar huella' : '🔑 Usar Windows Hello') + '</button>' : ''}
        <button type="button" class="bloqueo-olvido" data-olvido>¿Olvidaste el PIN?</button>
      </div>`;
    // Lo que ya estaba en pantalla queda inerte (Tab + Espacio no llega detrás de la capa) y los
    // <dialog> modales, que van en la capa superior por encima de cualquier z-index, se ocultan
    const tapados = [...document.body.children] as HTMLElement[];
    for (const el of tapados) {
      el.inert = true;
      if (el instanceof HTMLDialogElement) el.style.visibility = 'hidden';
    }
    document.body.appendChild(capa);
    document.body.classList.add('bloqueada');

    const puntos = capa.querySelector<HTMLElement>('.bloqueo-puntos')!;
    const error = capa.querySelector<HTMLElement>('.bloqueo-error')!;
    let pin = '';
    let comprobando = false;
    let reloj: number | null = null;

    const pintarPuntos = () => {
      puntos.innerHTML = pin.length
        ? Array.from({ length: pin.length }, () => '<span class="punto"></span>').join('')
        : '<span class="muted small">4 a 8 dígitos</span>';
    };
    const mostrarEspera = () => {
      const ms = esperaRestante();
      if (reloj !== null) window.clearInterval(reloj);
      reloj = null;
      if (ms <= 0) return;
      const pintar = () => {
        const s = Math.ceil(esperaRestante() / 1000);
        error.textContent = s > 0 ? 'Demasiados intentos. Espera ' + s + ' s.' : '';
        if (s <= 0 && reloj !== null) {
          window.clearInterval(reloj);
          reloj = null;
        }
      };
      pintar();
      reloj = window.setInterval(pintar, 1000);
    };
    const cerrar = () => {
      if (reloj !== null) window.clearInterval(reloj);
      document.removeEventListener('keydown', teclado, true);
      for (const el of tapados) {
        el.inert = false;
        if (el instanceof HTMLDialogElement) el.style.visibility = '';
      }
      capa.remove();
      document.body.classList.remove('bloqueada');
      resolver();
    };

    const comprobar = async () => {
      if (comprobando || pin.length < 4) {
        if (pin.length < 4) error.textContent = 'El PIN tiene al menos 4 dígitos.';
        return;
      }
      comprobando = true;
      const r = await verificarPin(pin);
      comprobando = false;
      if (r.ok) return cerrar();
      pin = '';
      pintarPuntos();
      capa.querySelector('.bloqueo-caja')!.classList.remove('temblor');
      void (capa.querySelector('.bloqueo-caja') as HTMLElement).offsetWidth; // reinicia la animación
      capa.querySelector('.bloqueo-caja')!.classList.add('temblor');
      if (r.esperaMs > 0) mostrarEspera();
      else error.textContent = 'PIN incorrecto.';
    };

    const pulsar = (tecla: string) => {
      if (esperaRestante() > 0) return mostrarEspera();
      if (tecla === 'ok') return void comprobar();
      if (tecla === 'borrar') pin = pin.slice(0, -1);
      else if (pin.length < 8) pin += tecla;
      if (!comprobando) error.textContent = '';
      pintarPuntos();
    };

    // Teclado físico (escritorio): dígitos, retroceso e Intro
    function teclado(ev: KeyboardEvent): void {
      if ((ev.target as Element | null)?.closest?.('dialog')) return; // confirmaciones de «¿Olvidaste el PIN?»
      if (/^\d$/.test(ev.key)) pulsar(ev.key);
      else if (ev.key === 'Backspace') pulsar('borrar');
      else if (ev.key === 'Enter') pulsar('ok');
      else return;
      ev.preventDefault();
      ev.stopPropagation();
    }
    document.addEventListener('keydown', teclado, true);

    capa.querySelectorAll<HTMLButtonElement>('[data-tecla]').forEach(b =>
      b.addEventListener('click', () => pulsar(b.dataset.tecla!)));

    capa.querySelector('[data-huella]')?.addEventListener('click', async () => {
      if (await pedirHuella()) cerrar();
    });

    capa.querySelector('[data-olvido]')!.addEventListener('click', () => void olvidoPin());

    pintarPuntos();
    mostrarEspera();
    if (huella && esperaRestante() === 0) {
      void pedirHuella().then(ok => {
        if (ok) cerrar();
      });
    }
  });
}

/** Sin PIN no hay forma de entrar: la única salida es borrar todos los datos. */
async function olvidoPin(): Promise<void> {
  if (!(await confirmar('El PIN no se puede recuperar ni saltar.\n\nLa única forma de volver a usar la app es BORRAR TODOS LOS DATOS '
    + 'de este dispositivo (carteras, operaciones, wallets y ajustes). Después podrás importar una copia de seguridad '
    + 'exportada antes.\n\n¿Quieres borrar todos los datos?', 'Borrar datos', true))) return;
  if (!(await confirmar('Última confirmación: se borrará todo y no se puede deshacer. ¿Borrar definitivamente?', 'Borrar definitivamente', true))) return;
  for (const t of ['transfer_lots', 'sale_lots', 'direcciones', 'operations', 'carteras', 'precio_historico', 'coins', 'ajustes']) {
    run(`DELETE FROM ${t}`);
  }
  aplicarEsquema();
  await guardarAhora();
  location.reload();
}

/** Vuelve a bloquear al regresar a la app tras `bloqueo_tras` minutos en segundo plano. */
export function vigilarSegundoPlano(): void {
  const alOcultar = () => {
    if (!autenticando && !abierto) ocultoDesde = Date.now();
  };
  const alVolver = () => {
    if (autenticando || ocultoDesde === null) return;
    const fuera = Date.now() - ocultoDesde;
    ocultoDesde = null;
    if (hayPin() && fuera >= minutosBloqueo() * 60_000) void bloquear();
  };
  if (esNativo) {
    void App.addListener('pause', alOcultar);
    void App.addListener('resume', alVolver);
  } else {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') alOcultar();
      else alVolver();
    });
  }
}

/** Texto de ayuda común para Ajustes. */
export const AVISO_PIN = e('El PIN impide abrir la app, pero no cifra la base de datos ni las copias exportadas.');
