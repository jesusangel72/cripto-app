/** Direcciones públicas de wallets e importación de movimientos (port de direcciones.php). */
import { leerAjuste } from '../../db/ajustes';
import { q, q1, run } from '../../db/sqlite';
import { ErrorValidacion, estado } from '../../core/estado';
import { fechaCorta } from '../../core/fechas';
import { e, OCULTO } from '../../core/formato';
import { exploradorUrl, nombreCadena, validaDireccion } from '../../core/importadores';
import { sincronizarDireccion, sincronizarTodas, type ResultadoSync } from '../../core/importar';
import { csvEjemplo, importarCsv } from '../../core/importarCsv';
import { carteraActual, CARTERA_TODAS, monedaDisplay } from '../../core/preferencias';
import { abrirExterno, elegirArchivoTexto, entregarArchivo } from '../../plataforma';
import { refrescar, type Pagina } from '../app';
import { confirmar } from '../dialogo';
import { toast } from '../toast';

interface Direccion {
  id: number;
  address: string;
  etiqueta: string | null;
  ultima_sincronizacion: string | null;
  resultado_ultima: string | null;
  symbol: string;
  chain: string;
}

function guardarDireccion(carteraId: number, coinId: number, address: string, etiqueta: string | null): void {
  if (!(coinId > 0)) throw new ErrorValidacion('Selecciona una moneda soportada.');
  if (address === '') throw new ErrorValidacion('Introduce la dirección pública de la wallet.');
  const coin = q1<{ chain: string }>('SELECT chain FROM coins WHERE id = ? AND active = 1 AND chain IS NOT NULL', [coinId]);
  if (!coin) throw new ErrorValidacion('Moneda no soportada para importación.');
  if (!validaDireccion(coin.chain, address)) {
    throw new ErrorValidacion('La dirección no tiene el formato válido de ' + nombreCadena(coin.chain) + '.');
  }
  if (q1('SELECT id FROM direcciones WHERE cartera_id = ? AND address = ?', [carteraId, address])) {
    throw new ErrorValidacion('Esa dirección ya está guardada en esta cartera.');
  }
  run('INSERT INTO direcciones (cartera_id, coin_id, address, etiqueta) VALUES (?, ?, ?, ?)', [carteraId, coinId, address, etiqueta]);
}

export async function paginaDirecciones(): Promise<Pagina> {
  const cartera = carteraActual();
  if (cartera.id === CARTERA_TODAS) {
    return {
      titulo: 'Wallets y direcciones',
      subtitulo: 'Importación desde wallets públicas',
      html: `<section class="panel"><h2>Wallets y direcciones</h2>
        <p class="muted">Estás viendo <b>todas las carteras</b>. Las wallets y direcciones se gestionan por cartera:
        elige una cartera concreta en el selector de la cabecera.</p></section>`,
    };
  }
  const monedas = q<{ id: number; symbol: string; chain: string }>(
    'SELECT id, symbol, chain FROM coins WHERE active = 1 AND chain IS NOT NULL ORDER BY sort_order',
  );
  const dirs = q<Direccion>(
    `SELECT d.*, c.symbol, c.chain FROM direcciones d JOIN coins c ON c.id = d.coin_id
     WHERE d.cartera_id = ? ORDER BY d.id DESC`,
    [cartera.id],
  );
  const sinClaveBnb = leerAjuste('etherscan_api_key').trim() === '';

  const html = `
<section class="panel">
  <h2>Añadir dirección</h2>
  <form id="form-direccion" class="form-grid" autocomplete="off">
    <label>Red / moneda
      <select name="coin_id" required>
        <option value="">— Elige una red —</option>
        ${monedas.map(m => `<option value="${m.id}">${e(m.symbol + ' · ' + nombreCadena(m.chain))}</option>`).join('')}
      </select>
    </label>
    <label>Etiqueta
      <input type="text" name="etiqueta" maxlength="60" placeholder="p. ej. Cold wallet (opcional)">
    </label>
    <label class="span-2">Dirección pública
      <input type="text" name="address" maxlength="120" required placeholder="Dirección de la wallet" autocapitalize="off" spellcheck="false">
    </label>
    <div class="span-2 form-actions">
      <button type="submit" class="btn btn-primary">Guardar dirección</button>
      <span class="muted small">Podrás sincronizar sus movimientos cuando quieras.</span>
    </div>
  </form>
  <div class="alert alert-error" id="dir-error" hidden></div>
  <p class="muted small">
    Redes soportadas: Bitcoin, Ethereum, BNB Chain¹, Solana, Tron y Cardano (transferencias de la moneda nativa;
    tokens y staking no se importan). Precios valorados con el cierre diario de Binance.
    <br>¹ BNB requiere clave gratuita de Etherscan en <a href="#/ajustes">Ajustes</a>${sinClaveBnb ? ' <span class="badge badge-warn">sin configurar</span>' : ''}.
    <br>Tras cada sincronización se <b>recalcula el FIFO de toda la cartera</b> para esa moneda:
    las ventas se reasignan a los lotes más antiguos disponibles en la cartera, con independencia
    de la wallet u exchange de procedencia.
  </p>
</section>

<section class="panel">
  <h2>Direcciones (${dirs.length})</h2>
  ${dirs.length === 0 ? '<p class="muted">Aún no has guardado direcciones en esta cartera.</p>' : `
  <div class="table-wrap">
  <table class="tabla">
    <thead><tr><th>Red</th><th>Etiqueta</th><th>Dirección</th><th>Última sincronización</th><th>Resultado</th><th></th></tr></thead>
    <tbody>
    ${dirs.map(d => `
      <tr>
        <td><b>${e(d.symbol)}</b> <span class="muted">${e(nombreCadena(d.chain))}</span></td>
        <td>${e(d.etiqueta ?? '—')}</td>
        <td><a class="mono js-explorador" href="${e(exploradorUrl(d.chain, d.address))}" title="Ver en el explorador">${estado.privado ? OCULTO : e(d.address.slice(0, 10) + '…' + d.address.slice(-6))}</a></td>
        <td class="muted">${d.ultima_sincronizacion !== null ? e(fechaCorta(d.ultima_sincronizacion)) : 'nunca'}</td>
        <td class="muted small">${e(d.resultado_ultima ?? '')}</td>
        <td class="num acciones-op">
          <button type="button" class="btn btn-mini js-sincroniza" data-id="${d.id}">⟳ Sincronizar</button>
          <button type="button" class="btn btn-mini btn-danger js-borra-dir" data-id="${d.id}" title="Eliminar dirección">✕</button>
        </td>
      </tr>`).join('')}
    </tbody>
  </table>
  </div>
  <div class="form-actions"><button type="button" class="btn" id="btn-sync-todas">⟳ Sincronizar todas</button></div>`}
  <div class="alert alert-ok" id="sync-ok" hidden></div>
  <div class="alert alert-error" id="sync-error" hidden></div>
</section>`;

  const panelImportar = `
<section class="panel" id="importar-csv">
  <h2>Importar movimientos (CSV)</h2>
  <p class="muted small">Añade compras, ventas y transferencias desde un archivo CSV a la cartera «${e(cartera.nombre)}».
    <a href="#" id="csv-ejemplo">Descargar archivo de ejemplo</a></p>
  <details>
    <summary>Qué rellenar en cada campo</summary>
    <div class="table-wrap"><table class="tabla">
      <thead><tr><th>Columna</th><th>Contenido</th></tr></thead>
      <tbody>
        <tr><td><b>fecha</b></td><td>Fecha y hora local: <code>2025-01-15 10:30</code> o <code>15/01/2025 10:30</code>. Sin hora = 00:00.</td></tr>
        <tr><td><b>moneda</b></td><td>Símbolo tal como aparece en <a href="#/monedas">Monedas</a> (BTC, ETH, SOL…). Debe existir y estar activa.</td></tr>
        <tr><td><b>tipo</b></td><td><code>COMPRA</code>, <code>VENTA</code> o <code>TRANSFERENCIA</code> (traslado entre wallets de la misma cartera).</td></tr>
        <tr><td><b>cantidad</b></td><td>Unidades de la moneda. En una transferencia: positiva = entrada, negativa = salida.</td></tr>
        <tr><td><b>precio_unitario</b></td><td>Precio de 1 unidad en la divisa de la fila.</td></tr>
        <tr><td><b>comision</b></td><td>Opcional. Importe total de la comisión en la divisa de la fila (vacío = 0).</td></tr>
        <tr><td><b>divisa</b></td><td>Opcional. <code>EUR</code> o <code>USD</code>; vacío = ${monedaDisplay()} (la moneda de visualización). Los EUR se convierten con el cambio del día de cada operación.</td></tr>
        <tr><td><b>notas</b></td><td>Opcional. Texto libre.</td></tr>
      </tbody>
    </table></div>
    <p class="muted small">Primera fila con los nombres de las columnas, separadas por «;» (lo que usa Excel en español).
      Con «;» los decimales pueden ir con coma o punto, sin separador de miles. Si el archivo usa «,» como separador,
      los decimales deben ir con punto (<code>0.05</code>) o el número entre comillas (<code>"0,05"</code>). Las líneas que empiezan por <code>#</code> se ignoran. Si alguna fila tiene errores no se importa
      nada; las filas ya importadas antes se omiten, así que puedes reimportar el mismo archivo sin duplicar. Las ventas
      necesitan compras anteriores suficientes en la cartera o en el propio archivo.</p>
  </details>
  <div class="form-actions"><button type="button" class="btn btn-primary" id="btn-importar-csv">⤒ Importar CSV</button></div>
  <div class="alert alert-error" id="csv-error" hidden style="white-space: pre-line"></div>
</section>`;

  return {
    titulo: 'Direcciones de wallets',
    subtitulo: 'Cartera: ' + cartera.nombre + ' · Importa movimientos desde tus wallets públicas o desde un archivo CSV',
    html: html + panelImportar,
    montar(raiz) {
      const form = raiz.querySelector<HTMLFormElement>('#form-direccion')!;
      const errDir = raiz.querySelector<HTMLElement>('#dir-error')!;
      form.addEventListener('submit', async ev => {
        ev.preventDefault();
        errDir.hidden = true;
        const fd = new FormData(form);
        try {
          guardarDireccion(
            cartera.id,
            parseInt(String(fd.get('coin_id') ?? '0'), 10),
            String(fd.get('address') ?? '').trim(),
            String(fd.get('etiqueta') ?? '').trim() || null,
          );
          await refrescar();
        } catch (err) {
          errDir.textContent = (err as Error).message;
          errDir.hidden = false;
        }
      });

      const okBox = raiz.querySelector<HTMLElement>('#sync-ok')!;
      const errBox = raiz.querySelector<HTMLElement>('#sync-error')!;
      const botones = () => raiz.querySelectorAll<HTMLButtonElement>('.js-sincroniza, #btn-sync-todas');

      async function sincronizar(id: number | null, btn: HTMLButtonElement): Promise<void> {
        okBox.hidden = true;
        errBox.hidden = true;
        botones().forEach(b => { b.disabled = true; });
        btn.textContent = '⏳ Sincronizando…';
        try {
          const r: ResultadoSync = id === null ? await sincronizarTodas(cartera.id) : await sincronizarDireccion(id);
          okBox.textContent = ['Sincronización completada:', r.importadas + ' nuevas,', r.duplicadas + ' duplicadas,', r.errores + ' errores.']
            .concat(r.recalculadas !== undefined ? [r.recalculadas + ' ventas recalculadas (FIFO de la cartera).'] : [])
            .concat(r.mensajes)
            .join(' ');
          okBox.hidden = false;
          setTimeout(() => void refrescar(), 2500);
        } catch (err) {
          errBox.textContent = (err as Error).message;
          errBox.hidden = false;
          botones().forEach(b => { b.disabled = false; });
          btn.textContent = '⟳ Reintentar';
        }
      }

      raiz.querySelectorAll<HTMLButtonElement>('.js-sincroniza').forEach(b =>
        b.addEventListener('click', () => void sincronizar(parseInt(b.dataset.id ?? '0', 10), b)));
      const todas = raiz.querySelector<HTMLButtonElement>('#btn-sync-todas');
      todas?.addEventListener('click', () => void sincronizar(null, todas));

      raiz.querySelectorAll<HTMLButtonElement>('.js-borra-dir').forEach(b => b.addEventListener('click', async () => {
        if (!(await confirmar('¿Eliminar esta dirección? Las operaciones ya importadas se mantienen.', 'Eliminar', true))) return;
        run('DELETE FROM direcciones WHERE id = ? AND cartera_id = ?', [parseInt(b.dataset.id ?? '0', 10), cartera.id]);
        await refrescar();
      }));

      raiz.querySelectorAll<HTMLAnchorElement>('.js-explorador').forEach(a => a.addEventListener('click', ev => {
        ev.preventDefault();
        abrirExterno(a.href);
      }));

      const errorCsv = raiz.querySelector<HTMLElement>('#csv-error')!;
      raiz.querySelector('#csv-ejemplo')!.addEventListener('click', async ev => {
        ev.preventDefault();
        try {
          await entregarArchivo('cripto-cartera_ejemplo_movimientos.csv', csvEjemplo(), 'text/csv;charset=utf-8');
        } catch (err) {
          toast('No se pudo descargar el ejemplo: ' + (err as Error).message, 'error');
        }
      });
      raiz.querySelector('#btn-importar-csv')!.addEventListener('click', async () => {
        let texto: string | null;
        try {
          texto = await elegirArchivoTexto('.csv,text/csv,text/plain');
        } catch (err) {
          toast((err as Error).message, 'error');
          return;
        }
        if (texto === null) return;
        errorCsv.hidden = true;
        try {
          const r = await importarCsv(texto);
          toast(r.importadas + ' movimiento(s) importado(s) en «' + cartera.nombre + '»'
            + (r.monedas.length ? ' (' + r.monedas.join(', ') + ')' : '')
            + (r.duplicadas ? '\n' + r.duplicadas + ' ya estaban importado(s) y se omitieron.' : ''), 'ok');
          if (r.importadas > 0) await refrescar();
        } catch (err) {
          errorCsv.textContent = err instanceof ErrorValidacion
            ? 'No se importó nada. Corrige el archivo:\n' + err.message
            : 'Error al importar: ' + (err as Error).message;
          errorCsv.hidden = false;
        }
      });
    },
  };
}
