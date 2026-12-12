/** Detalle de moneda: posición, movimientos, desglose FIFO y alta/edición (port de moneda.php). */
import { refrescarPrecios } from '../../core/binance';
import { ErrorValidacion, estado } from '../../core/estado';
import { aInputFecha, ahoraLocal, fechaCorta } from '../../core/fechas';
import {
  FIFO_EPSILON, beneficioFiscalVenta, beneficioLote, cantidadDisponible, cantidadTraspasable, desgloseBeneficioDivisa, lotesDeVentas, lotesDisponibles, obtenerPosicion, realizadoFiscal, simularVenta,
  type LoteVenta, type Operacion, type Posicion, type TipoOp,
} from '../../core/fifo';
import { claseSigno, e, fmtCantidad, fmtDinero, fmtDineroSigno, fmtNumeroInput, fmtPorcentaje, fmtPrecio, fmtPrecioOperacion, numberFormat, numero, OCULTO } from '../../core/formato';
import { nombreCadena } from '../../core/importadores';
import { numeroCsv } from '../../core/importarCsv';
import {
  borrarOperacion, crearEntradaExterna, crearOperacion, crearTransferenciaCartera, editarOperacion, precioEnFecha, recalcularMoneda,
} from '../../core/operaciones';
import {
  attrTituloAgregado, attrTituloCambio, carteraActual, CARTERA_TODAS, factorDisplay, factorEurFecha, monedaDisplay, prepararCambios,
} from '../../core/preferencias';
import { q, q1, valor as valorSql } from '../../db/sqlite';
import { refrescar, type Pagina, type Ruta } from '../app';
import { aplicarPrecios, iniciarRefrescoPrecios, marcarActualizado } from '../precios';
import { confirmar } from '../dialogo';
import { toast } from '../toast';

interface Coin {
  id: number;
  symbol: string;
  name: string;
  binance_pair: string;
  chain: string | null;
  last_price: number | null;
}

export async function paginaMoneda(ruta: Ruta): Promise<Pagina> {
  const cartera = carteraActual();
  const todas = cartera.id === CARTERA_TODAS;
  const coinId = ruta.id;
  const moneda = q1<Coin>('SELECT * FROM coins WHERE id = ?', [coinId]);
  if (!moneda) {
    return {
      titulo: 'Moneda no encontrada',
      html: '<div class="alert alert-error">La moneda solicitada no existe.</div><p><a class="btn btn-primary" href="#/">← Volver a la cartera</a></p>',
    };
  }

  const [info] = await Promise.all([refrescarPrecios(), prepararCambios()]);
  const factor = factorDisplay();
  // Vista «Todas las carteras»: posición y disponible agregados de todas las carteras
  const posicionGlobal = (): Posicion => {
    let cantidad = 0;
    let costeBase = 0;
    let costeDisplay = 0;
    for (const c of q<{ id: number }>('SELECT id FROM carteras')) {
      const p = obtenerPosicion(Number(c.id), coinId);
      cantidad += p.cantidad;
      costeBase += p.costeBase;
      costeDisplay += p.costeDisplay;
    }
    return { cantidad, costeBase, precioMedio: cantidad > FIFO_EPSILON ? costeBase / cantidad : 0, costeDisplay };
  };
  const pos = todas ? posicionGlobal() : obtenerPosicion(cartera.id, coinId);
  // Total vendible en TODAS las carteras (opción «liquidar en todas las carteras» del simulador)
  const disponibleGlobal = lotesDisponibles(null, coinId).reduce((s, l) => s + l.restante, 0);
  // Lo realmente vendible son los lotes FIFO: una entrada por transferencia no es vendible vía FIFO
  const disponible = todas ? disponibleGlobal : cantidadDisponible(cartera.id, coinId);
  const traspasable = todas ? 0 : cantidadTraspasable(cartera.id, coinId);
  const otrasCarteras = todas
    ? []
    : q<{ id: number; nombre: string }>('SELECT id, nombre FROM carteras WHERE id <> ? ORDER BY nombre', [cartera.id]);
  const nombreCartera = new Map(q<{ id: number; nombre: string }>('SELECT id, nombre FROM carteras').map(c => [Number(c.id), c.nombre]));
  const usdt = info.preciosUsdt[coinId] ?? (moneda.last_price !== null ? Number(moneda.last_price) : null);
  const precio = usdt !== null ? usdt / factor : null;
  const valor = precio !== null ? pos.cantidad * precio : null;
  const pl = valor !== null ? valor - pos.costeDisplay : null;
  const pct = pl !== null && pos.costeDisplay > 0 ? (pl / pos.costeDisplay) * 100 : null;
  const { beneficio: realizado, pct: realizadoPct } = realizadoFiscal(cartera.id, coinId); // id 0 = todas

  const ops = q<Operacion & { cartera: string }>(
    // Las compras creadas por un traspaso son lotes internos del FIFO: se muestran como una sola «TRANSFERENCIA ←»
    // (en la vista «Todas» el traspaso ya se ve una vez desde el origen, así que no hace falta fila aparte)
    `SELECT o.*, w.nombre AS cartera FROM operations o JOIN carteras w ON w.id = o.cartera_id
     WHERE ${todas ? '' : 'o.cartera_id = ? AND '}o.coin_id = ?
       AND NOT EXISTS (SELECT 1 FROM operations t WHERE t.id = o.transfer_id AND t.cartera_destino_id IS NOT NULL)
     ORDER BY o.operation_date DESC, o.id DESC`,
    todas ? [coinId] : [cartera.id, coinId],
  );
  const recibidas = todas ? [] : q<{ id: number; origen: number; operation_date: string; notes: string | null; cantidad: number; coste: number; n: number }>(
    `SELECT t.id, t.cartera_id AS origen, t.operation_date, t.notes, SUM(h.quantity) AS cantidad,
            SUM(h.quantity * h.unit_price) AS coste, SUM(h.type = 'BUY') AS n
     FROM operations t JOIN operations h ON h.transfer_id = t.id
     WHERE t.type = 'TRANSFER' AND t.cartera_destino_id = ? AND t.coin_id = ? GROUP BY t.id`,
    [cartera.id, coinId],
  );
  const nMovimientos = ops.length + recibidas.length;
  const lotsMap = lotesDeVentas(ops.map(o => Number(o.id)));
  // Compras que cuelgan de cada transferencia (entrada externa o traspaso): total y nº de lotes
  const hijasDe = new Map(q<{ t: number; s: number; n: number }>(
    `SELECT transfer_id AS t, SUM(quantity) AS s, COUNT(*) AS n FROM operations
     WHERE transfer_id IN (SELECT id FROM operations WHERE ${todas ? '' : 'cartera_id = ? AND '}coin_id = ?) GROUP BY transfer_id`,
    todas ? [coinId] : [cartera.id, coinId],
  ).map(h => [Number(h.t), h]));
  const conLotesConsumidos = new Set(q<{ t: number }>(
    `SELECT DISTINCT transfer_id AS t FROM transfer_lots WHERE transfer_id IN (SELECT id FROM operations WHERE ${todas ? '' : 'cartera_id = ? AND '}coin_id = ?)`,
    todas ? [coinId] : [cartera.id, coinId],
  ).map(r => Number(r.t)));
  const nVentas = ops.filter(o => o.type === 'SELL').length;
  const md = monedaDisplay();

  const tarjetas = `
<section class="cards">
  <div class="card">
    <div class="card-label">Posición actual</div>
    <div class="card-value">${fmtCantidad(pos.cantidad)} <span class="card-unit">${e(moneda.symbol)}</span></div>
    <div class="card-sub">Coste: ${fmtDinero(pos.costeDisplay)} · Precio medio: ${pos.cantidad > 0 ? fmtPrecioOperacion(pos.costeDisplay / pos.cantidad) : '—'}</div>
  </div>
  <div class="card" data-coin="${coinId}" data-qty="${pos.cantidad}" data-coste="${pos.costeDisplay}">
    <div class="card-label">Valoración en mercado</div>
    <div class="card-value js-valor">${valor !== null ? fmtDinero(valor) : '—'}</div>
    <div class="card-sub">
      Precio: <span class="js-precio">${precio !== null ? fmtPrecio(precio) : '—'}</span><br>
      <span class="js-pl ${pl !== null ? claseSigno(pl) : ''}">${pl !== null ? fmtDineroSigno(pl) : '—'}</span>
      <span class="js-pct js-pct-paren ${pct !== null ? claseSigno(pct) : ''}">${pct !== null ? '(' + fmtPorcentaje(pct) + ')' : ''}</span> teórico
    </div>
  </div>
  <div class="card">
    <div class="card-label">Realizado con ventas (FIFO)</div>
    <div class="card-value ${claseSigno(realizado)}">${fmtDineroSigno(realizado)}</div>
    ${realizadoPct !== null ? `<div class="card-sub ${claseSigno(realizadoPct)}">${fmtPorcentaje(realizadoPct)} s/ coste de lo vendido</div>` : ''}
    <div class="card-sub"${attrTituloAgregado()}>${nVentas} venta(s) cerrada(s) · cambio de cada fecha</div>
  </div>
  <div class="card">
    <div class="card-label">Operaciones totales</div>
    <div class="card-value">${nMovimientos}</div>
    <div class="card-sub">Par Binance: ${e(moneda.binance_pair)}
      ${moneda.chain !== null ? ` · <a href="#/wallets">Importar wallet de ${e(nombreCadena(moneda.chain))} →</a>` : ''}</div>
  </div>
</section>`;

  const formulario = `
<details class="panel panel-plegable" id="panel-operacion"${nMovimientos === 0 && !todas ? ' open' : ''}>
  <summary class="panel-head">
    <h2 id="titulo-operacion">Nueva operación</h2>
    <span class="muted small">Compra, venta o transferencia</span>
  </summary>
  ${todas ? `<p class="muted small">Vista agregada de todas las carteras: el alta de operaciones requiere elegir una
    cartera concreta en el selector de la cabecera. Desde la tabla sí puedes editar o borrar movimientos existentes.</p>` : ''}
  <div class="tabs">
    <button type="button" id="tab-compra" class="tab tab-buy active" aria-pressed="true">Compra</button>
    <button type="button" id="tab-venta" class="tab tab-sell" aria-pressed="false">Venta</button>
    <button type="button" id="tab-transfer" class="tab tab-transfer" aria-pressed="false" title="Traslado entre wallets, a otra cartera o entrada externa: no cuenta como compra ni venta">Transferencia</button>
  </div>
  <p class="muted small">Disponible para vender (FIFO global): <b>${fmtCantidad(disponible)} ${e(moneda.symbol)}</b>
    · posición con transferencias: ${fmtCantidad(pos.cantidad)}</p>
  <p class="muted small" id="pista-transfer" hidden>Cantidad negativa = salida de la cartera (resta posición) · positiva = entrada.</p>
  <form id="form-operacion" class="form-grid" autocomplete="off" novalidate>
    <input type="hidden" name="type" id="tipo" value="BUY">
    <label class="span-2" id="lbl-destino" style="display: none">Mover a
      <select id="destino">
        <option value="EXT">Entrada externa (de fuera de la app, indicando los lotes de origen)</option>
        <option value="OUT">Salida externa (a fuera de la app)</option>
        ${otrasCarteras.map(c => `<option value="${Number(c.id)}">A la cartera «${e(c.nombre)}» (conserva las fechas de compra)</option>`).join('')}
      </select>
    </label>
    <label>Fecha y hora
      <input type="datetime-local" name="operation_date" id="fecha_op" value="${aInputFecha(ahoraLocal())}" required>
    </label>
    <label id="lbl-precio">Precio unitario (${md})
      <span class="input-group">
        <input type="text" inputmode="decimal" id="unit_price" name="unit_price" required placeholder="—">
        <button type="button" class="btn btn-mini" id="btn-precio-fecha"
                title="Busca en Binance el precio de esta moneda en la fecha y hora indicadas">Precio de la fecha</button>
      </span>
    </label>
    <label id="lbl-cantidad">Cantidad
      <span class="input-group">
        <input type="text" inputmode="decimal" id="cantidad" name="quantity" required placeholder="0,00">
        <button type="button" class="btn btn-mini" id="btn-todo" style="display: none"
                title="Traspasar todo lo que se puede mover (${estado.privado ? OCULTO : e(fmtNumeroInput(traspasable))} ${e(moneda.symbol)})">Todo</button>
      </span>
    </label>
    <label id="lbl-comision"><span id="txt-comision">Comisión (${md})</span>
      <input type="text" inputmode="decimal" name="fees" value="0">
    </label>
    <label class="span-2" id="lbl-fee-moneda" style="display: none; flex-direction: row; align-items: center; gap: 8px">
      <input type="checkbox" id="fee-moneda" style="width: auto">
      La comisión se pagó en ${e(moneda.symbol)} (llegan menos unidades y el coste total no cambia)
    </label>
    <div class="span-2" id="bloque-lotes" style="display: none">
      <p class="muted small">Lotes de origen: cada uno se guarda como una compra con su fecha y precio originales,
        así el FIFO posterior usa la fecha fiscal correcta. La fecha de arriba es solo cuándo llegó el saldo.</p>
      <div id="lista-lotes"></div>
      <button type="button" class="btn btn-mini" id="btn-add-lote">＋ Añadir lote</button>
    </div>
    <label class="span-2">Notas
      <input type="text" name="notes" maxlength="255" placeholder="Opcional">
    </label>
    <div class="span-2 form-actions">
      <button type="submit" class="btn btn-primary" id="btn-enviar">Registrar compra</button>
      <button type="button" class="btn" id="btn-cancelar-edicion" hidden>Cancelar edición</button>
    </div>
  </form>
  <p class="muted small">«Precio de la fecha» busca el cierre horario de esta moneda en Binance para la fecha
  y hora seleccionadas, convertido a ${md} (en EUR, con el cambio de esa misma fecha).</p>
  <div class="alert alert-error" id="form-error" hidden></div>
</details>`;

  const filaOps = (op: Operacion & { cartera: string }): string => {
    const esVenta = op.type === 'SELL';
    const claseTipo = esVenta ? 'badge-sell' : op.type === 'TRANSFER' ? 'badge-transfer' : 'badge-buy';
    const opId = Number(op.id);
    const hijas = hijasDe.get(opId);
    const entradaExterna = op.type === 'TRANSFER' && op.cartera_destino_id === null && hijas !== undefined;
    const etiquetaTipo = esVenta ? 'VENTA'
      : entradaExterna ? 'ENTRADA EXTERNA'
      : op.type === 'TRANSFER' && op.cartera_destino_id !== null ? 'TRANSFERENCIA → ' + (nombreCartera.get(Number(op.cartera_destino_id)) ?? '')
      : op.type === 'TRANSFER' && conLotesConsumidos.has(opId) ? 'SALIDA EXTERNA'
      : op.type === 'TRANSFER' ? 'TRANSFERENCIA'
      : 'COMPRA';
    const cantidadOp = entradaExterna ? Number(hijas!.s) : Number(op.quantity);
    const fOp = factorEurFecha(op.operation_date);
    const tc = attrTituloCambio(op.operation_date);
    const lotes = lotsMap.get(opId) ?? [];
    let fila = `
      <tr>
        <td>${e(fechaCorta(op.operation_date))}${op.external_ref !== null ? ' <span class="badge badge-import" title="Importado de wallet">⤓</span>' : ''}
          ${op.notes ? `<div class="muted small nota-op">${e(op.notes)}</div>` : ''}</td>
        ${todas ? `<td class="muted small">${e(op.cartera)}</td>` : ''}
        <td><span class="badge ${claseTipo}">${e(etiquetaTipo)}</span>${entradaExterna ? ` <span class="muted small">${Number(hijas!.n)} lote(s)</span>` : ''}</td>
        <td class="num">${fmtCantidad(cantidadOp)}</td>
        <td class="num"${tc}>${fmtPrecioOperacion(Number(op.unit_price) / fOp)}</td>
        <td class="num"${tc}>${fmtDinero((cantidadOp * Number(op.unit_price)) / fOp)}</td>
        <td class="num muted"${tc}>${Number(op.fees) > 0 ? fmtDinero(Number(op.fees) / fOp) : '—'}</td>
        <td class="num"${tc}>${esVenta ? '—' : fmtDinero((cantidadOp * Number(op.unit_price) + Number(op.fees)) / fOp)}</td>
        <td class="num">${esVenta ? (() => {
          const b = beneficioFiscalVenta(op, lotes);
          return `<b class="${claseSigno(b)}">${fmtDineroSigno(b)}</b>`;
        })() : '—'}</td>
        <td class="num acciones-op">
          <button type="button" class="btn btn-mini js-editar" data-id="${opId}" data-tipo="${e(op.type)}"
                  data-fecha="${e(aInputFecha(op.operation_date))}"
                  data-cantidad="${e(fmtNumeroInput(op.quantity))}"
                  data-precio="${e(fmtNumeroInput(Number(op.unit_price) / fOp))}"
                  data-comision="${e(fmtNumeroInput(Number(op.fees) / fOp))}"
                  data-notas="${e(op.notes ?? '')}" title="Editar operación" aria-label="Editar operación #${opId}">✎</button>
          <button type="button" class="btn btn-mini btn-danger js-borrar" data-id="${opId}" title="Borrar operación" aria-label="Borrar operación #${opId}">✕</button>
        </td>
      </tr>`;
    if (esVenta && lotes.length > 0) {
      fila += `
      <tr class="fila-fifo"><td colspan="${todas ? 10 : 9}"><details>
        <summary>Desglose FIFO (${lotes.length} lote(s) consumido(s))</summary>
        <ul class="fifo-list">
        ${lotes.map(l => {
          const fLote = factorEurFecha(l.operation_date);
          const beneLote = beneficioLote(Number(op.unit_price), fOp, l);
          return `<li>${fmtCantidad(l.quantity)} de la compra #${Number(l.buy_id)}${deOtraCartera(l, cartera.id)}
            (<span${attrTituloCambio(l.operation_date)}>${e(fechaCorta(l.operation_date))} · ${fmtPrecioOperacion(Number(l.buy_price) / fLote)}</span>)
            → <span class="${claseSigno(beneLote)}">${fmtDineroSigno(beneLote)}</span></li>`;
        }).join('')}
        </ul></details></td></tr>`;
    }
    return fila;
  };
  const filaRecibida = (r: (typeof recibidas)[number]): string => {
    const fOp = factorEurFecha(r.operation_date);
    const tc = attrTituloCambio(r.operation_date);
    const cantidad = Number(r.cantidad);
    return `
      <tr>
        <td>${e(fechaCorta(r.operation_date))}
          <div class="muted small nota-op">${e('Recibido por traspaso desde «' + (nombreCartera.get(Number(r.origen)) ?? '') + '» (op #' + Number(r.id) + ')')}${r.notes ? ' · ' + e(r.notes) : ''}</div></td>
        <td><span class="badge badge-transfer">${e('TRANSFERENCIA ← ' + (nombreCartera.get(Number(r.origen)) ?? ''))}</span> <span class="muted small">${Number(r.n) > 0 ? Number(r.n) + ' lote(s)' : 'sin lote'}</span></td>
        <td class="num">${fmtCantidad(cantidad)}</td>
        <td class="num"${tc}>${fmtPrecioOperacion(Number(r.coste) / cantidad / fOp)}</td>
        <td class="num"${tc}>${fmtDinero(Number(r.coste) / fOp)}</td>
        <td class="num muted">—</td>
        <td class="num"${tc}>${fmtDinero(Number(r.coste) / fOp)}</td>
        <td class="num">—</td>
        <td class="num acciones-op">
          <button type="button" class="btn btn-mini btn-danger js-borrar" data-id="${Number(r.id)}" title="Borrar el traspaso (origen y destino)" aria-label="Borrar traspaso #${Number(r.id)}">✕</button>
        </td>
      </tr>`;
  };
  const filasOps = [
    ...ops.map(o => ({ fecha: String(o.operation_date), id: Number(o.id), html: filaOps(o) })),
    ...recibidas.map(r => ({ fecha: String(r.operation_date), id: Number(r.id), html: filaRecibida(r) })),
  ].sort((a, b) => (a.fecha === b.fecha ? b.id - a.id : a.fecha < b.fecha ? 1 : -1)).map(f => f.html).join('');

  const movimientos = `
<section class="panel">
  <div class="panel-head">
    <h2>Movimientos (${nMovimientos})</h2>
    <span class="acciones-cartera">
    <button type="button" class="btn btn-mini" id="btn-simular"
            title="Calcula el resultado FIFO de una venta hecha ahora, sin registrarla">🧮 Simular venta</button>
    <button type="button" class="btn btn-mini" id="btn-recalcular"
            title="Reasignar los lotes FIFO de todas las ventas de esta moneda según el orden cronológico (FIFO global: en todas las carteras)">⟳ Recalcular FIFO</button>
    </span>
  </div>
  ${nMovimientos === 0
    ? `<p class="muted">Todavía no hay operaciones para esta moneda${todas ? ' en ninguna cartera' : ` en la cartera «${e(cartera.nombre)}»`}.</p>`
    : `<div class="table-wrap"><table class="tabla">
    <thead><tr>
      <th>Fecha</th>${todas ? '<th>Cartera</th>' : ''}<th>Tipo</th><th class="num">Cantidad</th><th class="num">Precio unit.</th>
      <th class="num">Total</th><th class="num">Comisión</th><th class="num">Total coste</th><th class="num">Beneficio FIFO</th><th></th>
    </tr></thead>
    <tbody>${filasOps}</tbody></table></div>`}
</section>`;

  return {
    titulo: moneda.symbol + ' · ' + moneda.name,
    subtitulo: (todas ? 'Todas las carteras' : 'Cartera: ' + cartera.nombre) + ' · Compras, ventas y transferencias con FIFO',
    html: '<p><a class="link-back" href="#/">← Volver a la cartera</a></p>' + tarjetas + formulario + movimientos,
    montar(raiz) {
      const aviso = document.getElementById('aviso-stale');
      if (aviso) aviso.hidden = !info.stale;
      marcarActualizado(info.actualizado);
      if (precio !== null) aplicarPrecios(raiz, { [coinId]: precio });
      montarFormulario(raiz, coinId, moneda.symbol, disponible, traspasable);
      montarMovimientos(raiz, coinId);
      raiz.querySelector('#btn-simular')!.addEventListener('click', () => {
        // Precio más reciente que haya pintado el refresco automático
        const actual = numero(raiz.querySelector<HTMLElement>('.js-precio')?.dataset.valor ?? '') || precio;
        abrirSimulacion(cartera.id, coinId, moneda.symbol, disponible, disponibleGlobal, actual);
      });
      return iniciarRefrescoPrecios(raiz);
    },
  };
}

function montarFormulario(raiz: HTMLElement, coinId: number, symbol: string, disponible: number, traspasable: number): void {
  const form = raiz.querySelector<HTMLFormElement>('#form-operacion')!;
  const inputTipo = form.querySelector<HTMLInputElement>('#tipo')!;
  const btnCompra = raiz.querySelector<HTMLButtonElement>('#tab-compra')!;
  const btnVenta = raiz.querySelector<HTMLButtonElement>('#tab-venta')!;
  const btnTransfer = raiz.querySelector<HTMLButtonElement>('#tab-transfer')!;
  const btnEnviar = form.querySelector<HTMLButtonElement>('#btn-enviar')!;
  const btnCancelar = form.querySelector<HTMLButtonElement>('#btn-cancelar-edicion')!;
  const inputFecha = form.querySelector<HTMLInputElement>('#fecha_op')!;
  const inputPrecio = form.querySelector<HTMLInputElement>('#unit_price')!;
  const inputQty = form.querySelector<HTMLInputElement>('#cantidad')!;
  const inputFees = form.querySelector<HTMLInputElement>('input[name="fees"]')!;
  const inputNotas = form.querySelector<HTMLInputElement>('input[name="notes"]')!;
  const titulo = raiz.querySelector('#titulo-operacion')!;
  const errorBox = raiz.querySelector<HTMLElement>('#form-error')!;
  const pistaTransfer = raiz.querySelector<HTMLElement>('#pista-transfer')!;
  const selDestino = form.querySelector<HTMLSelectElement>('#destino')!;
  const listaLotes = form.querySelector<HTMLElement>('#lista-lotes')!;
  const chkFeeMoneda = form.querySelector<HTMLInputElement>('#fee-moneda')!;
  const textoComision = form.querySelector<HTMLElement>('#txt-comision')!;
  const mostrar = (id: string, on: boolean) => {
    form.querySelector<HTMLElement>('#' + id)!.style.display = on ? '' : 'none';
  };
  let opEditando: number | null = null;

  const mostrarError = (msg: string) => {
    errorBox.textContent = msg;
    errorBox.hidden = false;
  };

  /**
   * Campos según el tipo y, en transferencias nuevas, el destino: entrada externa, salida externa o
   * otra cartera. Editar una transferencia antigua (cantidad con signo) no muestra el selector.
   */
  function aplicarModo(): void {
    const transfer = inputTipo.value === 'TRANSFER' && opEditando === null;
    const d = transfer ? selDestino.value : '';
    const entrada = d === 'EXT';
    const conLotes = d !== '' && !entrada;
    mostrar('lbl-destino', transfer);
    mostrar('lbl-precio', !entrada && !conLotes);
    mostrar('lbl-cantidad', !entrada);
    mostrar('lbl-comision', !entrada);
    // Comisión en la misma moneda: compras nuevas y traspasos a otra cartera (no salida externa ni edición)
    const feeMonedaPosible = opEditando === null && (inputTipo.value === 'BUY' || (d !== '' && d !== 'EXT' && d !== 'OUT'));
    if (!feeMonedaPosible) chkFeeMoneda.checked = false;
    mostrar('lbl-fee-moneda', feeMonedaPosible);
    textoComision.textContent = chkFeeMoneda.checked ? 'Comisión (' + symbol + ')' : 'Comisión (' + monedaDisplay() + ')';
    mostrar('btn-todo', conLotes);
    mostrar('bloque-lotes', entrada);
    if (entrada && listaLotes.children.length === 0) añadirLote();
    pistaTransfer.hidden = inputTipo.value !== 'TRANSFER';
    pistaTransfer.textContent = entrada
      ? 'Entrada externa: indica cada lote de origen. La fecha de arriba es cuándo llegó el saldo.'
      : d === 'OUT'
        ? 'Salida externa: descuenta los lotes más antiguos (FIFO) sin generar beneficio. La comisión es la de red (informativa).'
        : conLotes
          ? 'Traspaso a otra cartera: cada compra de origen que se mueva llega con su fecha y precio originales. La comisión es la de red (informativa).'
          : 'Transferencia antigua: cantidad negativa = salida (resta posición) · positiva = entrada.';
  }
  selDestino.addEventListener('change', aplicarModo);
  chkFeeMoneda.addEventListener('change', aplicarModo);

  function añadirLote(): void {
    const fila = document.createElement('div');
    fila.className = 'fila-lote';
    fila.style.cssText = 'display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 8px; align-items: end; margin-bottom: 8px';
    fila.innerHTML = `
      <label>Fecha de compra<input type="datetime-local" data-c="fecha"></label>
      <label>Cantidad<input type="text" inputmode="decimal" data-c="cantidad" placeholder="0,00"></label>
      <label>Precio (${monedaDisplay()})<input type="text" inputmode="decimal" data-c="precio" placeholder="—"></label>
      <label>Comisión<input type="text" inputmode="decimal" data-c="comision" value="0"></label>
      <button type="button" class="btn btn-mini btn-danger" data-quitar title="Quitar lote" aria-label="Quitar lote">✕</button>`;
    fila.querySelector('[data-quitar]')!.addEventListener('click', () => {
      if (listaLotes.children.length > 1) fila.remove();
    });
    listaLotes.appendChild(fila);
  }
  form.querySelector('#btn-add-lote')!.addEventListener('click', añadirLote);
  form.querySelector('#btn-todo')!.addEventListener('click', () => {
    inputQty.value = fmtNumeroInput(traspasable);
  });

  /** Traspaso a otra cartera o entrada externa (solo alta nueva). */
  async function enviarTraspaso(destino: string): Promise<void> {
    if (!inputFecha.value) return mostrarError('Fecha no válida.');
    const com = inputFees.value.trim() === '' ? 0 : numeroCsv(inputFees.value);
    btnEnviar.disabled = true;
    try {
      if (destino === 'EXT') {
        const lotes = [...listaLotes.querySelectorAll<HTMLElement>('.fila-lote')].map(f => {
          const v = (c: string) => f.querySelector<HTMLInputElement>(`[data-c="${c}"]`)!.value;
          return { fecha: v('fecha'), quantity: numeroCsv(v('cantidad')), unit_price: numeroCsv(v('precio')), fees: v('comision').trim() === '' ? 0 : numeroCsv(v('comision')) };
        });
        for (const l of lotes) {
          if (!l.fecha) throw new ErrorValidacion('Indica la fecha de compra de cada lote.');
          if (l.quantity === null || !(l.quantity > 0)) throw new ErrorValidacion('La cantidad de cada lote debe ser un número mayor que cero.');
          if (l.unit_price === null || l.unit_price < 0) throw new ErrorValidacion('El precio de cada lote debe ser un número igual o mayor que cero.');
          if (l.fees === null || l.fees < 0) throw new ErrorValidacion('La comisión de cada lote debe ser un número igual o mayor que cero.');
        }
        await crearEntradaExterna({ coin_id: coinId, operation_date: inputFecha.value, notes: inputNotas.value, lotes });
      } else {
        const cant = numeroCsv(inputQty.value);
        if (cant === null || !(cant > 0)) throw new ErrorValidacion('La cantidad debe ser un número mayor que cero.');
        if (cant > traspasable + 1e-8) throw new ErrorValidacion('Solo puedes traspasar ' + fmtNumeroInput(traspasable) + ' ' + symbol + '.');
        if (com === null || com < 0) throw new ErrorValidacion('La comisión debe ser un número igual o mayor que cero.');
        await crearTransferenciaCartera({
          coin_id: coinId, cartera_destino_id: destino === 'OUT' ? null : parseInt(destino, 10), operation_date: inputFecha.value,
          quantity: cant, fees: com, notes: inputNotas.value, fee_en_moneda: chkFeeMoneda.checked,
        });
      }
      await refrescar();
    } catch (err) {
      btnEnviar.disabled = false;
      mostrarError(err instanceof ErrorValidacion ? err.message : 'Error al guardar la operación: ' + (err as Error).message);
    }
  }

  function marcarTipo(t: TipoOp): void {
    inputTipo.value = t;
    btnCompra.classList.toggle('active', t === 'BUY');
    btnVenta.classList.toggle('active', t === 'SELL');
    btnTransfer.classList.toggle('active', t === 'TRANSFER');
    btnCompra.setAttribute('aria-pressed', String(t === 'BUY'));
    btnVenta.setAttribute('aria-pressed', String(t === 'SELL'));
    btnTransfer.setAttribute('aria-pressed', String(t === 'TRANSFER'));
    btnEnviar.textContent = opEditando !== null ? 'Guardar cambios'
      : t === 'BUY' ? 'Registrar compra' : t === 'SELL' ? 'Registrar venta' : 'Registrar transferencia';
    aplicarModo();
  }
  btnCompra.addEventListener('click', () => marcarTipo('BUY'));
  btnVenta.addEventListener('click', () => marcarTipo('SELL'));
  btnTransfer.addEventListener('click', () => marcarTipo('TRANSFER'));

  const btnPrecio = raiz.querySelector<HTMLButtonElement>('#btn-precio-fecha')!;
  const textoPrecio = btnPrecio.textContent ?? '';
  btnPrecio.addEventListener('click', async () => {
    errorBox.hidden = true;
    if (!inputFecha.value) {
      mostrarError('Selecciona primero la fecha y hora.');
      return;
    }
    btnPrecio.disabled = true;
    btnPrecio.textContent = '⏳ Buscando…';
    try {
      const r = await precioEnFecha(coinId, inputFecha.value);
      inputPrecio.value = fmtNumeroInput(r.precio);
    } catch (err) {
      mostrarError((err as Error).message);
    } finally {
      btnPrecio.disabled = false;
      btnPrecio.textContent = textoPrecio;
    }
  });

  form.addEventListener('submit', async ev => {
    ev.preventDefault();
    errorBox.hidden = true;
    if (inputTipo.value === 'TRANSFER' && opEditando === null) {
      return enviarTraspaso(selDestino.value);
    }
    // Validación estricta: «1.234,56» = 1234,56; «1,2,3» es un error (parseFloat lo truncaría sin avisar)
    const cant = numeroCsv(inputQty.value);
    const pre = numeroCsv(inputPrecio.value);
    const com = inputFees.value.trim() === '' ? 0 : numeroCsv(inputFees.value);
    if (!inputFecha.value) return mostrarError('Fecha no válida.');
    if (cant === null) return mostrarError('La cantidad no es un número válido.');
    if (inputTipo.value === 'TRANSFER') {
      // Entrada o salida: la cantidad puede ser negativa, nunca cero
      if (!cant) return mostrarError('La cantidad no puede ser cero. Negativa = salida, positiva = entrada.');
    } else if (!(cant > 0)) {
      return mostrarError('La cantidad debe ser mayor que cero.');
    }
    if (pre === null || pre < 0 || (pre === 0 && inputTipo.value !== 'BUY')) return mostrarError('El precio debe ser un número mayor que cero (solo una compra puede tener coste 0: fork, airdrop…).');
    if (com === null || com < 0) return mostrarError('La comisión debe ser un número igual o mayor que cero.');
    // En edición no se limita por el disponible: el recálculo FIFO avisará si algo no cuadra
    if (opEditando === null && inputTipo.value === 'SELL' && cant > disponible + 1e-8) {
      return mostrarError('Solo tienes ' + numberFormat(disponible, 8).replace(/0+$/, '').replace(/,$/, '') + ' ' + symbol + ' disponibles.');
    }

    btnEnviar.disabled = true;
    const datos = {
      coin_id: coinId,
      type: inputTipo.value,
      operation_date: inputFecha.value,
      quantity: cant,
      unit_price: pre,
      fees: com,
      notes: inputNotas.value,
      fee_en_moneda: chkFeeMoneda.checked,
    };
    try {
      if (opEditando !== null) {
        const r = await editarOperacion({ ...datos, id: opEditando });
        if (r.avisos.length) toast('Avisos FIFO:\n' + r.avisos.join('\n'), 'warn');
      } else {
        await crearOperacion(datos);
      }
      await refrescar();
    } catch (err) {
      btnEnviar.disabled = false;
      mostrarError(err instanceof ErrorValidacion ? err.message : 'Error al guardar la operación: ' + (err as Error).message);
    }
  });

  function cancelarEdicion(): void {
    opEditando = null;
    form.reset();
    inputFecha.value = aInputFecha(ahoraLocal());
    marcarTipo('BUY');
    titulo.textContent = 'Nueva operación';
    btnCancelar.hidden = true;
    errorBox.hidden = true;
  }
  btnCancelar.addEventListener('click', cancelarEdicion);

  raiz.querySelectorAll<HTMLButtonElement>('.js-editar').forEach(btn => {
    btn.addEventListener('click', () => {
      const d = btn.dataset;
      opEditando = parseInt(d.id ?? '0', 10);
      marcarTipo(d.tipo === 'SELL' ? 'SELL' : d.tipo === 'TRANSFER' ? 'TRANSFER' : 'BUY');
      inputFecha.value = d.fecha ?? '';
      inputQty.value = d.cantidad ?? '';
      inputPrecio.value = d.precio ?? '';
      inputFees.value = d.comision ?? '0';
      inputNotas.value = d.notas ?? '';
      btnEnviar.textContent = 'Guardar cambios';
      titulo.textContent = 'Editar operación #' + opEditando;
      btnCancelar.hidden = false;
      errorBox.hidden = true;
      const panel = raiz.querySelector('#panel-operacion') as HTMLDetailsElement;
      panel.open = true;
      window.scrollTo({ top: Math.max(0, panel.getBoundingClientRect().top + window.scrollY - 72), behavior: 'smooth' });
    });
  });
  aplicarModo();
}

/**
 * Ventana de simulación: resultado FIFO de vender ahora, sin guardar nada.
 * Para registrar la venta hay que cerrarla y usar la pestaña Venta.
 */
function abrirSimulacion(carteraId: number, coinId: number, symbol: string, disponible: number, disponibleGlobal: number, precio: number | null): void {
  const md = monedaDisplay();
  const dlg = document.createElement('dialog');
  dlg.className = 'dialogo';
  // Solo ofrece liquidar en todas las carteras si hay más moneda fuera de la activa
  const hayGlobal = disponibleGlobal > disponible + FIFO_EPSILON;
  dlg.innerHTML = `<form class="form-grid" novalidate autocomplete="off">
    <h2 class="span-2">Simular venta de ${e(symbol)}</h2>
    <p class="muted small span-2">Resultado FIFO si vendieras <b>ahora</b>. No se guarda nada: para registrar la venta,
      cierra esta ventana y usa la pestaña «Venta».</p>
    <div style="display: flex; flex-direction: column; gap: 8px">
      <label for="sim-cantidad">Cantidad a vender (${e(symbol)})</label>
      <div class="input-group">
        <input type="text" inputmode="decimal" id="sim-cantidad" name="cantidad"
               placeholder="Máx. ${estado.privado ? OCULTO : e(fmtNumeroInput(disponible))}">
        <button type="button" class="btn btn-mini" data-todo title="Vender todo lo disponible">Todo</button>
      </div>
    </div>
    <label>Precio unitario (${md})
      <input type="text" inputmode="decimal" name="precio" value="${precio !== null ? e(fmtNumeroInput(precio)) : ''}" placeholder="—">
    </label>
    <label>Comisión (${md})
      <input type="text" inputmode="decimal" name="comision" value="0">
    </label>
    <p class="muted small" data-disp>Disponible (lotes FIFO):<br><b>${fmtCantidad(disponible)} ${e(symbol)}</b></p>
    <label class="span-2" style="flex-direction: row; align-items: center; gap: 8px"${hayGlobal ? '' : ' hidden'}>
      <input type="checkbox" name="global" style="width: auto">
      Liquidar en todas las carteras: empieza con todo el ${e(symbol)} disponible (${fmtCantidad(disponibleGlobal)})
      y puedes bajar la cantidad para ajustar el beneficio; FIFO global y beneficio por cartera
    </label>
    <div class="span-2" data-resultado></div>
    <div class="span-2 form-actions">
      <button type="submit" class="btn btn-primary">Calcular</button>
      <button type="button" class="btn" data-cerrar>Cerrar</button>
    </div>
  </form>`;
  document.body.appendChild(dlg);
  const form = dlg.querySelector('form')!;
  const inCant = form.querySelector<HTMLInputElement>('input[name="cantidad"]')!;
  const inPrecio = form.querySelector<HTMLInputElement>('input[name="precio"]')!;
  const inCom = form.querySelector<HTMLInputElement>('input[name="comision"]')!;
  const chkGlobal = form.querySelector<HTMLInputElement>('input[name="global"]')!;
  const txtDisp = form.querySelector<HTMLElement>('[data-disp]')!;
  const salida = form.querySelector<HTMLElement>('[data-resultado]')!;
  const modoGlobal = () => chkGlobal.checked;
  const maxVendible = () => (modoGlobal() ? disponibleGlobal : disponible);
  const nombreCartera = (id: number): string => String(valorSql('SELECT nombre FROM carteras WHERE id = ?', [id]) ?? '#' + id);

  const error = (msg: string) => {
    salida.innerHTML = `<div class="alert alert-error">${msg}</div>`;
  };

  const calcular = () => {
    if (inCant.value.trim() === '' || inPrecio.value.trim() === '') {
      salida.innerHTML = '<p class="muted small">Escribe la cantidad a vender (o pulsa «Todo») y el precio para ver el resultado.</p>';
      return;
    }
    // Validación estricta: «1.234,5» o «0,5» sí; «1,2,3» no (parseFloat lo truncaría sin avisar)
    const cant = numeroCsv(inCant.value);
    const pre = numeroCsv(inPrecio.value);
    const com = inCom.value.trim() === '' ? 0 : numeroCsv(inCom.value);
    if (cant === null || !(cant > 0)) return error('La cantidad a vender debe ser un número mayor que cero.');
    if (pre === null || !(pre > 0)) return error('El precio debe ser un número mayor que cero.');
    if (com === null || com < 0) return error('La comisión debe ser un número igual o mayor que cero.');
    const max = maxVendible();
    if (cant > max + FIFO_EPSILON) {
      return error(`No puedes vender ${fmtCantidad(cant)} ${e(symbol)}: solo tienes <b>${fmtCantidad(max)} ${e(symbol)}</b>
        disponibles en lotes FIFO.`);
    }
    const ahora = ahoraLocal();
    const fVenta = factorEurFecha(ahora);
    const sim = simularVenta(coinId, cant, pre * fVenta, com * fVenta);
    if (sim.faltan > 0) {
      return error(`No puedes vender ${fmtCantidad(cant)} ${e(symbol)}: solo tienes <b>${fmtCantidad(max)} ${e(symbol)}</b> disponibles.`);
    }
    const venta = { unit_price: pre * fVenta, fees: com * fVenta, operation_date: ahora };
    const beneficio = beneficioFiscalVenta(venta, sim.lotes);
    // En EUR, cuánto del beneficio viene del precio de la moneda y cuánto del EUR/USD
    const divisa = monedaDisplay() === 'EUR' ? desgloseBeneficioDivisa(venta, sim.lotes) : null;
    // Liquidación global: beneficio agrupado por la cartera de origen de cada lote
    let resumenCarteras = '';
    if (modoGlobal()) {
      const grupos = new Map<number, { cantidad: number; beneficio: number }>();
      for (const l of sim.lotes) {
        const cid = Number(l.buy_cartera ?? carteraId);
        const g = grupos.get(cid) ?? { cantidad: 0, beneficio: 0 };
        g.cantidad += Number(l.quantity);
        g.beneficio += beneficioLote(venta.unit_price, fVenta, l);
        grupos.set(cid, g);
      }
      resumenCarteras = `
      <details open>
        <summary>Beneficio por cartera (origen de los lotes)</summary>
        <table class="tabla">
          <tbody>
            ${[...grupos].map(([cid, g]) => `
            <tr><td>«${e(nombreCartera(cid))}»</td>
              <td class="num">${fmtCantidad(g.cantidad)} ${e(symbol)}</td>
              <td class="num ${claseSigno(g.beneficio)}">${fmtDineroSigno(g.beneficio)}</td></tr>`).join('')}
            ${com > 0 ? `
            <tr><td class="muted small">Comisión de venta</td><td class="num muted">—</td>
              <td class="num ${claseSigno(-com)}">${fmtDineroSigno(-com)}</td></tr>` : ''}
            <tr><td><b>Total</b></td>
              <td class="num"><b>${fmtCantidad(cant)} ${e(symbol)}</b></td>
              <td class="num"><b class="${claseSigno(beneficio)}">${fmtDineroSigno(beneficio)}</b></td></tr>
          </tbody>
        </table>
      </details>`;
    }
    const importe = cant * pre;
    const coste = importe - com - beneficio;
    const pct = coste > 0 ? (beneficio / coste) * 100 : null;
    salida.innerHTML = `
      <table class="tabla">
        <tbody>
          <tr><td>Importe de la venta</td><td class="num">${fmtDinero(importe)}</td></tr>
          <tr><td>Coste de adquisición (FIFO)</td><td class="num"${attrTituloAgregado()}>${fmtDinero(coste)}</td></tr>
          <tr><td>Comisión de venta</td><td class="num">${com > 0 ? fmtDinero(com) : '—'}</td></tr>
          <tr><td><b>Beneficio/Pérdida FIFO</b></td>
            <td class="num"><b class="${claseSigno(beneficio)}">${fmtDineroSigno(beneficio)}</b>
              ${pct !== null ? `<span class="small ${claseSigno(pct)}">(${fmtPorcentaje(pct)})</span>` : ''}</td></tr>
          ${divisa ? `
          <tr><td class="muted small">↳ por precio de la moneda</td>
            <td class="num small ${claseSigno(divisa.precio)}">${fmtDineroSigno(divisa.precio)}</td></tr>
          <tr><td class="muted small">↳ por tipo de cambio EUR/USD</td>
            <td class="num small ${claseSigno(divisa.cambio)}">${fmtDineroSigno(divisa.cambio)}</td></tr>` : ''}
          <tr><td>Quedarían disponibles</td><td class="num">${fmtCantidad(Math.max(0, max - cant))} ${e(symbol)}</td></tr>
        </tbody>
      </table>
      <details open>
        <summary>Desglose FIFO (${sim.lotes.length} lote(s) consumido(s))</summary>
        <ul class="fifo-list">
        ${sim.lotes.map(l => {
          const fLote = factorEurFecha(l.operation_date);
          const beneLote = beneficioLote(venta.unit_price, fVenta, l);
          // En liquidación global, cada lote indica siempre de qué cartera proviene
          const origen = modoGlobal() && l.buy_cartera !== undefined
            ? ' de «' + e(nombreCartera(Number(l.buy_cartera))) + '»'
            : deOtraCartera(l, carteraId);
          return `<li>${fmtCantidad(l.quantity)} de la compra #${l.buy_id}${origen}
            (<span${attrTituloCambio(l.operation_date)}>${e(fechaCorta(l.operation_date))} · ${fmtPrecioOperacion(l.buy_price / fLote)}</span>)
            → <span class="${claseSigno(beneLote)}">${fmtDineroSigno(beneLote)}</span></li>`;
        }).join('')}
        </ul>
      </details>
      ${resumenCarteras}`;
  };

  const btnTodo = form.querySelector<HTMLButtonElement>('[data-todo]')!;
  chkGlobal.addEventListener('change', () => {
    const g = modoGlobal();
    // Liquidación global: empieza con todo lo disponible, pero se puede bajar la cantidad para ajustar el beneficio
    if (g) {
      inCant.value = fmtNumeroInput(disponibleGlobal);
    }
    txtDisp.innerHTML = g
      ? `Disponible en <b>todas las carteras</b> (lotes FIFO):<br><b>${fmtCantidad(disponibleGlobal)} ${e(symbol)}</b>`
      : `Disponible (lotes FIFO):<br><b>${fmtCantidad(disponible)} ${e(symbol)}</b>`;
    calcular();
  });
  btnTodo.addEventListener('click', () => {
    inCant.value = fmtNumeroInput(maxVendible());
    calcular();
  });
  form.addEventListener('input', calcular);
  // Calcular (o Intro) recalcula; la ventana solo se cierra con Cerrar o Esc
  form.addEventListener('submit', ev => {
    ev.preventDefault();
    calcular();
  });
  form.querySelector('[data-cerrar]')!.addEventListener('click', () => dlg.close());
  dlg.addEventListener('close', () => dlg.remove());
  calcular();
  dlg.showModal();
  inCant.focus();
}

/** « de «Exchange»» si el lote viene de otra cartera. */
function deOtraCartera(l: LoteVenta, carteraId: number): string {
  if (l.buy_cartera === undefined || Number(l.buy_cartera) === carteraId) return '';
  const nombre = l.buy_cartera_nombre ?? String(valorSql('SELECT nombre FROM carteras WHERE id = ?', [l.buy_cartera]) ?? '');
  return ' de «' + e(nombre) + '»';
}

function montarMovimientos(raiz: HTMLElement, coinId: number): void {
  raiz.querySelectorAll<HTMLButtonElement>('.js-borrar').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = parseInt(btn.dataset.id ?? '0', 10);
      if (!(await confirmar('¿Borrar la operación #' + id + '?\n\nSi es una venta, sus lotes FIFO volverán a estar disponibles.', 'Borrar', true))) return;
      try {
        borrarOperacion(id);
        await refrescar();
      } catch (err) {
        toast((err as Error).message, 'error');
      }
    });
  });

  const btn = raiz.querySelector<HTMLButtonElement>('#btn-recalcular');
  btn?.addEventListener('click', async () => {
    if (!(await confirmar('¿Recalcular el FIFO de todas las ventas de esta moneda en TODAS las carteras?\n\n'
      + 'Se reasignarán los lotes consumidos según el orden cronológico de las operaciones.', 'Recalcular'))) return;
    try {
      const r = recalcularMoneda(coinId);
      const avisos = r.avisos.length ? '\n\nAvisos:\n' + r.avisos.join('\n') : '';
      toast('FIFO recalculado: ' + r.ventas + ' operación(es) procesadas.' + avisos, r.avisos.length ? 'warn' : 'ok');
      await refrescar();
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  });
}
