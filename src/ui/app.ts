/**
 * Enrutador (hash) y maquetación común: cabecera con selector de cartera,
 * navegación y conmutador EUR/USD; pie de página.
 *
 * Cada página es una función async que devuelve su HTML y, opcionalmente,
 * una función `montar` que engancha los eventos (y puede devolver una
 * función de limpieza que se ejecuta al salir de la página).
 */
import { q } from '../db/sqlite';
import { estado } from '../core/estado';
import { e } from '../core/formato';
import { cambiarCartera, cambiarMoneda, carteraActual, monedaDisplay } from '../core/preferencias';
import { paginaAjustes } from './paginas/ajustes';
import { paginaCartera } from './paginas/cartera';
import { paginaCarteras } from './paginas/carteras';
import { paginaDirecciones } from './paginas/direcciones';
import { paginaFiscal } from './paginas/fiscal';
import { paginaMoneda } from './paginas/moneda';
import { paginaMonedas } from './paginas/monedas';
import { paginaPlanificacion } from './paginas/planificacion';

export interface Ruta {
  nombre: string;
  id: number;
  params: URLSearchParams;
}

export interface Pagina {
  titulo: string;
  subtitulo?: string;
  html: string;
  montar?: (raiz: HTMLElement) => void | (() => void);
}

type Render = (ruta: Ruta) => Promise<Pagina>;

const RUTAS: Record<string, Render> = {
  '': paginaCartera,
  moneda: paginaMoneda,
  wallets: paginaDirecciones,
  fiscal: paginaFiscal,
  planificacion: paginaPlanificacion,
  carteras: paginaCarteras,
  monedas: paginaMonedas,
  ajustes: paginaAjustes,
};

const NAV: [string, string][] = [
  ['', 'Cartera'],
  ['fiscal', 'Fiscal'],
  ['planificacion', 'Planificar'],
  ['carteras', 'Carteras'],
  ['monedas', 'Monedas'],
  ['wallets', 'Wallets'],
  ['ajustes', 'Ajustes'],
];

/** Iconos SVG (trazo 24×24, coloreados con currentColor desde el CSS). */
const ICONOS: Record<string, string> = {
  '': '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21.21 15.89A10 10 0 1 1 8 2.83"/><path d="M22 12A10 10 0 0 0 12 2v10z"/></svg>',
  wallets: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>',
  fiscal: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
  planificacion: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>',
  carteras: '<svg viewBox="0 0 24 24" aria-hidden="true"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>',
  monedas: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8"/><path d="M12 18V6"/></svg>',
  ajustes: '<svg viewBox="0 0 24 24" aria-hidden="true"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>',
};

const OJO = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
const OJO_TACHADO = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';

function rutaActual(): Ruta {
  const hash = location.hash.replace(/^#\/?/, '');
  const [camino, query = ''] = hash.split('?');
  const [nombre = '', id = '0'] = camino.split('/');
  return { nombre: RUTAS[nombre] ? nombre : '', id: parseInt(id, 10) || 0, params: new URLSearchParams(query) };
}

/** Navega a una ruta: ir('moneda/3'), ir('fiscal?anio=2026'). */
export function ir(destino: string): void {
  const nuevo = '#/' + destino.replace(/^#?\/?/, '');
  if (location.hash === nuevo) {
    void refrescar();
  } else {
    location.hash = nuevo;
  }
}

let limpieza: (() => void) | null = null;
let pintando = 0;
let rutaPintada = '';

function cabecera(nombreRuta: string): string {
  const moneda = monedaDisplay();
  let selector = '';
  try {
    const actual = carteraActual();
    const opciones = q<{ id: number; nombre: string }>('SELECT id, nombre FROM carteras ORDER BY nombre')
      .map(c => `<option value="${c.id}"${c.id === actual.id ? ' selected' : ''}>${e(c.nombre)}</option>`)
      .join('')
      + `<option value="0"${actual.id === 0 ? ' selected' : ''}>Todas las carteras</option>`;
    selector = `<label class="cartera-select" title="Cartera activa"><select id="sel-cartera" aria-label="Cartera activa">${opciones}</select></label>`;
  } catch {
    selector = '';
  }
  const nav = NAV.map(([r, t]) =>
    `<a class="nav-link${r === nombreRuta || (r === '' && nombreRuta === 'moneda') ? ' active' : ''}" href="#/${r}">${ICONOS[r] ?? ''}<span class="nav-txt">${t}</span></a>`,
  ).join('');

  return `<header class="topbar">
  <div class="wrap topbar-inner">
    <a class="brand" href="#/"><img class="brand-icon" src="icono.png" alt="" width="30" height="30"><span class="brand-txt">Cripto Cartera Fiscal FIFO</span></a>
    ${selector}
    <nav class="nav">${nav}</nav>
    <span class="moneda-switch" title="Moneda de visualización">
      <button type="button" data-moneda="EUR" class="${moneda === 'EUR' ? 'active' : ''}">EUR</button><span class="sep">/</span><button type="button" data-moneda="USD" class="${moneda === 'USD' ? 'active' : ''}">USD</button>
    </span>
    <button type="button" class="btn-privado${estado.privado ? ' active' : ''}" id="btn-privado" aria-pressed="${estado.privado}"
      title="${estado.privado ? 'Mostrar saldos' : 'Ocultar saldos (para enseñar la app o hacer capturas)'}">${estado.privado ? OJO_TACHADO : OJO}</button>
    <span class="badge badge-warn" id="aviso-stale" title="Sin conexión · precios en caché" hidden>⚠<span class="txt-largo"> Sin conexión · precios en caché</span></span>
    <span class="muted small" id="estado-precios"></span>
  </div>
</header>`;
}

const PIE = `<footer class="footer"><div class="wrap muted small">
Precios: API pública de Binance (USDT) · En EUR, cada operación se muestra con el cambio de su propia fecha;
las posiciones abiertas, al cambio actual · Beneficios de ventas: método FIFO · Datos guardados solo en este dispositivo
</div></footer>`;

function montarCabecera(): void {
  document.getElementById('btn-privado')?.addEventListener('click', () => {
    estado.privado = !estado.privado;
    try {
      localStorage.setItem('cripto-privado', estado.privado ? '1' : '0');
    } catch {
      // sin almacenamiento: dura hasta cerrar la app
    }
    void refrescar();
  });
  document.getElementById('sel-cartera')?.addEventListener('change', ev => {
    cambiarCartera(parseInt((ev.target as HTMLSelectElement).value, 10));
    void refrescar();
  });
  document.querySelectorAll<HTMLButtonElement>('.moneda-switch [data-moneda]').forEach(b => {
    b.addEventListener('click', () => {
      if (b.dataset.moneda !== monedaDisplay()) {
        cambiarMoneda(b.dataset.moneda ?? 'EUR');
        void refrescar();
      }
    });
  });
}

/** Vuelve a pintar la página actual (conservando el scroll). */
export function refrescar(): Promise<void> {
  return pintar(true);
}

async function pintar(mantenerScroll = false): Promise<void> {
  const turno = ++pintando;
  const ruta = rutaActual();
  const clave = location.hash;
  const scroll = mantenerScroll && clave === rutaPintada ? window.scrollY : 0;
  document.body.classList.add('cargando');

  let pagina: Pagina;
  try {
    pagina = await RUTAS[ruta.nombre](ruta);
  } catch (err) {
    console.error(err);
    pagina = {
      titulo: 'Error',
      html: `<div class="alert alert-error">${e((err as Error)?.message ?? err)}</div>
             <p><a class="btn btn-primary" href="#/">← Volver a la cartera</a></p>`,
    };
  }
  if (turno !== pintando) {
    return; // otra navegación más reciente ha tomado el relevo
  }

  limpieza?.();
  limpieza = null;
  const app = document.getElementById('app')!;
  app.innerHTML = cabecera(ruta.nombre)
    + `<main class="wrap"><div class="page-head"><h1>${e(pagina.titulo)}</h1>`
    + (pagina.subtitulo ? `<p class="muted">${e(pagina.subtitulo)}</p>` : '')
    + `</div>${pagina.html}</main>` + PIE;
  document.title = pagina.titulo + ' · Cripto Cartera Fiscal FIFO';
  montarCabecera();
  const main = app.querySelector('main') as HTMLElement;
  limpieza = pagina.montar?.(main) ?? null;
  rutaPintada = clave;
  document.body.classList.remove('cargando');
  window.scrollTo(0, scroll);
}

export function iniciarRouter(): void {
  window.addEventListener('hashchange', () => void pintar(false));
  void pintar(false);
}
