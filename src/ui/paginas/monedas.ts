/** Gestión del catálogo de monedas: añadir por ticker, editar, activar, ordenar y eliminar. */
import { e, fmtPrecio } from '../../core/formato';
import { nombreCadena } from '../../core/importadores';
import {
  actualizarMoneda, cambiarActiva, CADENAS_IMPORTABLES, crearMoneda, eliminarMoneda, listarMonedas, moverMoneda,
  normalizarTicker, parPorDefecto, type Moneda,
} from '../../core/monedas';
import { factorDisplay, prepararCambios } from '../../core/preferencias';
import { refrescar, type Pagina } from '../app';
import { confirmar, dialogoFormulario } from '../dialogo';

function selectorRed(nombre: string, actual: string | null): string {
  return `<select name="${nombre}">
    <option value="">— Ninguna —</option>
    ${CADENAS_IMPORTABLES.map(c => `<option value="${c}"${c === actual ? ' selected' : ''}>${e(nombreCadena(c))}</option>`).join('')}
  </select>`;
}

function camposMoneda(m: Partial<Moneda>): string {
  return `
    <label>Ticker <input type="text" name="symbol" maxlength="15" required value="${e(m.symbol ?? '')}"
      placeholder="p. ej. PEPE" autocapitalize="characters" spellcheck="false"></label>
    <label>Nombre <input type="text" name="name" maxlength="50" value="${e(m.name ?? '')}" placeholder="p. ej. Pepe"></label>
    <label>Par en Binance <input type="text" name="binance_pair" maxlength="20" value="${e(m.binance_pair ?? '')}"
      placeholder="se rellena solo: TICKER + USDT" autocapitalize="characters" spellcheck="false"></label>
    <label>Red para importar wallets ${selectorRed('chain', m.chain ?? null)}</label>`;
}

/** Autocompletar el par a partir del ticker mientras el usuario no lo toque. */
function enlazarPar(raiz: ParentNode): void {
  const ticker = raiz.querySelector<HTMLInputElement>('input[name="symbol"]');
  const par = raiz.querySelector<HTMLInputElement>('input[name="binance_pair"]');
  if (!ticker || !par) return;
  let automatico = par.value === '' || par.value === parPorDefecto(ticker.value);
  par.addEventListener('input', () => { automatico = par.value.trim() === ''; });
  ticker.addEventListener('input', () => {
    ticker.value = normalizarTicker(ticker.value).replace(/[^A-Z0-9]/g, '');
    if (automatico) par.value = ticker.value ? parPorDefecto(ticker.value) : '';
  });
  par.addEventListener('blur', () => { par.value = normalizarTicker(par.value); });
}

function datosDe(fd: FormData) {
  return {
    symbol: String(fd.get('symbol') ?? ''),
    name: String(fd.get('name') ?? ''),
    binance_pair: String(fd.get('binance_pair') ?? ''),
    chain: String(fd.get('chain') ?? '') || null,
  };
}

export async function paginaMonedas(): Promise<Pagina> {
  await prepararCambios([]);
  const factor = factorDisplay();
  const monedas = listarMonedas();
  const activas = monedas.filter(m => m.active);

  const filas = monedas.map(m => {
    const pos = activas.findIndex(a => a.id === m.id);
    return `<tr class="${m.active ? '' : 'fila-inactiva'}">
      <td class="acciones-op">${m.active ? `
        <button type="button" class="btn btn-mini js-mover" data-id="${m.id}" data-dir="-1" title="Subir"${pos === 0 ? ' disabled' : ''}>▲</button>
        <button type="button" class="btn btn-mini js-mover" data-id="${m.id}" data-dir="1" title="Bajar"${pos === activas.length - 1 ? ' disabled' : ''}>▼</button>` : ''}</td>
      <td><b>${e(m.symbol)}</b> <span class="muted">${e(m.name)}</span>
        <div class="solo-movil muted small">${e(m.binance_pair)}${m.chain ? " · " + e(nombreCadena(m.chain)) : ""}${m.active ? "" : " · inactiva"}</div></td>
      <td class="mono col-opt">${e(m.binance_pair)}</td>
      <td class="muted col-opt">${m.chain ? e(nombreCadena(m.chain)) : "—"}</td>
      <td class="num">${m.last_price !== null ? fmtPrecio(Number(m.last_price) / factor) : '—'}</td>
      <td class="num col-opt">${m.n_ops}</td>
      <td class="col-opt">${m.active ? "<span class=\"badge badge-buy\">ACTIVA</span>" : "<span class=\"badge badge-warn\">INACTIVA</span>"}</td>
      <td class="num acciones-op">
        <button type="button" class="btn btn-mini js-editar" data-id="${m.id}" title="Editar">✎</button>
        <button type="button" class="btn btn-mini js-activa" data-id="${m.id}" data-activa="${m.active ? 0 : 1}">${m.active ? 'Desactivar' : 'Activar'}</button>
        <button type="button" class="btn btn-mini btn-danger js-elimina" data-id="${m.id}" title="Eliminar"
          ${m.n_ops > 0 || m.n_dirs > 0 ? 'disabled' : ''}>✕</button>
      </td>
    </tr>`;
  }).join('');

  const html = `
<div class="alert alert-ok" id="mon-ok" hidden></div>
<div class="alert alert-error" id="mon-error" hidden></div>

<section class="panel">
  <h2>Añadir moneda</h2>
  <form id="form-moneda" class="form-grid" autocomplete="off" novalidate>
    ${camposMoneda({})}
    <div class="span-2 form-actions">
      <button type="submit" class="btn btn-primary" id="btn-anadir">Comprobar en Binance y añadir</button>
    </div>
  </form>
  <p class="muted small">Escribe el ticker (p. ej. <b>PEPE</b>, <b>ARB</b>, <b>SUI</b>) y se propone el par <b>TICKERUSDT</b>.
  Antes de guardarla se comprueba que el par existe en Binance. Los importes de la app están en USD, así que el par
  debe cotizar en USDT. La red solo hace falta si quieres importar movimientos de wallets de esa cadena.</p>
</section>

<section class="panel">
  <h2>Catálogo (${activas.length} activas de ${monedas.length})</h2>
  <div class="table-wrap">
  <table class="tabla">
    <thead><tr><th>Orden</th><th>Moneda</th><th class="col-opt">Par Binance</th><th class="col-opt">Red wallet</th><th class="num">Precio</th>
      <th class="num col-opt">Ops</th><th class="col-opt">Estado</th><th></th></tr></thead>
    <tbody>${filas}</tbody>
  </table>
  </div>
  <p class="muted small">Las monedas inactivas no aparecen en la cartera, el mercado ni los precios, pero conservan su historial
  (el resumen fiscal las sigue incluyendo). Solo se pueden eliminar las monedas sin operaciones ni wallets.</p>
</section>`;

  return {
    titulo: 'Monedas',
    subtitulo: 'Catálogo de criptomonedas con las que trabajas',
    html,
    montar(raiz) {
      const ok = raiz.querySelector<HTMLElement>('#mon-ok')!;
      const ko = raiz.querySelector<HTMLElement>('#mon-error')!;
      const avisar = (msg: string, error = false) => {
        ok.hidden = error;
        ko.hidden = !error;
        (error ? ko : ok).textContent = msg;
        window.scrollTo(0, 0);
      };
      const accion = async (fn: () => void | Promise<void>) => {
        try {
          await fn();
          await refrescar();
        } catch (err) {
          avisar((err as Error).message, true);
        }
      };

      const form = raiz.querySelector<HTMLFormElement>('#form-moneda')!;
      enlazarPar(form);
      const btn = raiz.querySelector<HTMLButtonElement>('#btn-anadir')!;
      form.addEventListener('submit', async ev => {
        ev.preventDefault();
        ok.hidden = true;
        ko.hidden = true;
        btn.disabled = true;
        btn.textContent = '⏳ Comprobando…';
        try {
          const d = datosDe(new FormData(form));
          const r = await crearMoneda(d);
          await refrescar();
          const ticker = normalizarTicker(d.symbol);
          const okNuevo = document.querySelector<HTMLElement>('#mon-ok');
          if (okNuevo) {
            okNuevo.textContent = ticker + ' añadida · precio actual ' + fmtPrecio(r.precio / factorDisplay())
              + '. Ya puedes registrar operaciones desde la cartera (Mercado).';
            okNuevo.hidden = false;
          }
        } catch (err) {
          avisar((err as Error).message, true);
          btn.disabled = false;
          btn.textContent = 'Comprobar en Binance y añadir';
        }
      });

      raiz.querySelectorAll<HTMLButtonElement>('.js-editar').forEach(b => b.addEventListener('click', async () => {
        const m = monedas.find(x => x.id === Number(b.dataset.id));
        if (!m) return;
        const guardado = await dialogoFormulario('Editar ' + m.symbol,
          camposMoneda(m) + '<p class="muted small span-2">Si cambias el par se comprobará en Binance.</p>',
          fd => actualizarMoneda(m.id, { ...datosDe(fd), sort_order: m.sort_order }),
          'Guardar', enlazarPar);
        if (guardado) await refrescar();
      }));

      raiz.querySelectorAll<HTMLButtonElement>('.js-activa').forEach(b => b.addEventListener('click', () =>
        void accion(() => cambiarActiva(Number(b.dataset.id), b.dataset.activa === '1'))));
      raiz.querySelectorAll<HTMLButtonElement>('.js-mover').forEach(b => b.addEventListener('click', () =>
        void accion(() => moverMoneda(Number(b.dataset.id), b.dataset.dir === '-1' ? -1 : 1))));
      raiz.querySelectorAll<HTMLButtonElement>('.js-elimina').forEach(b => b.addEventListener('click', async () => {
        const m = monedas.find(x => x.id === Number(b.dataset.id));
        if (!m || !(await confirmar('¿Eliminar ' + m.symbol + ' del catálogo?', 'Eliminar', true))) return;
        void accion(() => eliminarMoneda(m.id));
      }));
    },
  };
}
