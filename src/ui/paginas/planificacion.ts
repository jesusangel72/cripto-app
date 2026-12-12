/**
 * Planificación fiscal: crédito fiscal aplicable este ejercicio y simulación de ventas que
 * modifican el resultado del año. Siempre en EUR. El plan solo vive en memoria (se pierde al recargar).
 */
import { refrescarPrecios } from '../../core/binance';
import { ahoraLocal, fechaCorta, hoyYmd } from '../../core/fechas';
import { beneficioLote, FIFO_EPSILON, lotesDisponibles } from '../../core/fifo';
import { estado } from '../../core/estado';
import { claseSigno, e, fmtCantidad, fmtDinero, fmtDineroSigno, fmtNumeroInput, fmtPrecio, fmtPrecioOperacion, numberFormat, OCULTO } from '../../core/formato';
import { numeroCsv } from '../../core/importarCsv';
import {
  guardarOtros, guardarTramos, leerOtros, leerTramos, planFiscal, simularPlan, TIPOS_OTRO, validarTramos,
  type TipoOtro, type Tramo, type VentaPlan,
} from '../../core/planificacion';
import { attrTituloAgregado, attrTituloCambio, factorDisplay, factorEurFecha, forzarEur, prepararCambios } from '../../core/preferencias';
import { q } from '../../db/sqlite';
import { refrescar, type Pagina, type Ruta } from '../app';
import { toast } from '../toast';

/** Porcentaje sin signo: 19,45 %. */
const pct = (n: number) => numberFormat(n, 2, ',', '.') + ' %';
/** Tipo medio/marginal: delata el tramo de ganancias, se oculta en modo privado. */
const pctPropio = (n: number) => (estado.privado ? OCULTO + ' %' : pct(n));

/** Ventas planificadas, en orden: cada una consume los lotes que dejó la anterior. */
let plan: VentaPlan[] = [];

export async function paginaPlanificacion(_ruta: Ruta): Promise<Pagina> {
  forzarEur(true);
  try {
    return await construir();
  } finally {
    forzarEur(false);
  }
}

async function construir(): Promise<Pagina> {
  const anio = parseInt(hoyYmd().slice(0, 4), 10);
  const [info] = await Promise.all([refrescarPrecios(), prepararCambios()]);
  const factor = factorDisplay();
  const fecha = ahoraLocal();
  const fVenta = factorEurFecha(fecha);

  const sims = simularPlan(plan, fecha);
  const totalSim = sims.reduce((s, v) => s + v.beneficio, 0);
  const otros = leerOtros(anio);
  const tramos = leerTramos(anio);
  const pf = planFiscal(anio, totalSim, otros, tramos);

  // Monedas con unidades vendibles tras descontar lo ya planificado
  const planificado = new Map<number, number>();
  for (const v of plan) planificado.set(v.coinId, (planificado.get(v.coinId) ?? 0) + v.cantidad);
  const monedas = q<{ id: number; symbol: string; name: string; last_price: number | null }>(
    'SELECT id, symbol, name, last_price FROM coins ORDER BY symbol',
  ).map(c => {
    const id = Number(c.id);
    const usdt = info.preciosUsdt[id] ?? (c.last_price !== null ? Number(c.last_price) : null);
    return {
      id, symbol: c.symbol, name: c.name,
      disp: lotesDisponibles(null, id).reduce((s, l) => s + l.restante, 0) - (planificado.get(id) ?? 0),
      precio: usdt !== null ? usdt / factor : null,
    };
  }).filter(c => c.disp > FIFO_EPSILON);

  const tarjetas = `
<section class="cards">
  <div class="card"><div class="card-label">Realizado en ${anio}</div>
    <div class="card-value ${claseSigno(pf.resultadoReal)}">${fmtDineroSigno(pf.resultadoReal)}</div>
    <div class="card-sub">Ventas ya registradas (FIFO)</div></div>
  <div class="card"><div class="card-label">Ventas simuladas</div>
    <div class="card-value ${claseSigno(totalSim)}">${fmtDineroSigno(totalSim)}</div>
    <div class="card-sub">${plan.length} venta(s) en el plan</div></div>
  <div class="card"><div class="card-label">Resultado proyectado</div>
    <div class="card-value ${claseSigno(pf.resultadoProyectado)}">${fmtDineroSigno(pf.resultadoProyectado)}</div>
    <div class="card-sub">Realizado + simulado</div></div>
  <div class="card"><div class="card-label">Ganancias tras crédito</div>
    <div class="card-value">${fmtDinero(pf.baseImponible)}</div>
    <div class="card-sub">Compensas ${fmtDinero(pf.totalAplicable)} de crédito</div></div>
  <div class="card"><div class="card-label">Margen sin tributar</div>
    <div class="card-value pos">${fmtDinero(pf.margenLibre)}</div>
    <div class="card-sub">Ganancia que aún podrías realizar</div></div>
  <div class="card"><div class="card-label">Cuota estimada</div>
    <div class="card-value">${fmtDinero(pf.cuota)}</div>
    <div class="card-sub">Tipo medio ${pctPropio(pf.tipoMedio)} · marginal ${pctPropio(pf.tipoMarginal)}</div></div>
  <div class="card"><div class="card-label">Coste fiscal del plan</div>
    <div class="card-value ${pf.cuota - pf.cuotaSinPlan > 0.005 ? 'neg' : 'zero'}">${fmtDinero(pf.cuota - pf.cuotaSinPlan)}</div>
    <div class="card-sub">Cuota con plan − sin plan</div></div>
</section>`;

  const caducable = pf.filas.find(f => f.caduca && f.credito > 0.005);
  const aviso = !caducable ? '' : pf.creditoPerdido > 0.005
    ? `<div class="alert alert-error"><b>Crédito que caduca:</b> las pérdidas de ${caducable.anio} (${fmtDinero(caducable.credito)}) solo se
        pueden compensar hasta este ejercicio. Con el plan actual perderías <b>${fmtDinero(pf.creditoPerdido)}</b>: te faltan
        ${fmtDinero(pf.creditoPerdido)} de ganancia por realizar en ${anio} para aprovecharlo todo.</div>`
    : `<div class="alert alert-ok">El crédito de ${caducable.anio} (${fmtDinero(caducable.credito)}) caduca este ejercicio y, con el plan actual, se aprovecha entero.</div>`;

  const panelCredito = `
<section class="panel">
  <h2>Crédito fiscal aplicable en ${anio}</h2>
  <p class="muted small">Las pérdidas de un ejercicio se compensan con las ganancias de los 4 siguientes, empezando por el crédito más antiguo.
    «Aplicable» usa el resultado <b>proyectado</b> (realizado + ventas simuladas). El crédito restante es el que guardaste en
    <a href="#/fiscal?anio=${anio}">Fiscal</a>, donde puedes editarlo.</p>
  ${aviso}
  <div class="table-wrap">
  <table class="tabla">
    <thead><tr><th>Ejercicio</th><th class="num">Ventas</th><th class="num">Ganancias</th><th class="num">Pérdidas</th>
      <th class="num">Resultado neto</th><th class="num">Crédito restante</th><th class="num">Aplicable en ${anio}</th><th class="num">Sobrante</th></tr></thead>
    <tbody>
    ${pf.filas.map(f => `<tr>
      <td><a href="#/fiscal?anio=${f.anio}">${f.anio}</a>${f.caduca && f.credito > 0.005 ? ' <span class="badge badge-warn" title="Último ejercicio en que se puede compensar">último año</span>' : ''}</td>
      <td class="num muted">${f.n_ventas > 0 ? f.n_ventas : '—'}</td>
      <td class="num pos">${f.ganancia > 0 ? '+' + fmtDinero(f.ganancia) : '—'}</td>
      <td class="num neg"${attrTituloAgregado()}>${f.perdida < 0 ? fmtDinero(f.perdida) : '—'}</td>
      <td class="num"${attrTituloAgregado()}><b class="${claseSigno(f.resultado)}">${f.n_ventas > 0 ? fmtDineroSigno(f.resultado) : '—'}</b></td>
      <td class="num">${f.credito > 0.005 ? fmtDinero(f.credito) : '—'}</td>
      <td class="num">${f.aplicable > 0.005 ? fmtDinero(f.aplicable) : '—'}</td>
      <td class="num ${f.caduca && f.sobrante > 0.005 ? 'neg' : 'muted'}">${f.sobrante > 0.005 ? fmtDinero(f.sobrante) : '—'}</td>
    </tr>`).join('')}
    ${pf.otrosCreditos.credito > 0.005 ? `<tr>
      <td colspan="5">Otros ejercicios (manual: acciones, etc.)</td>
      <td class="num">${fmtDinero(pf.otrosCreditos.credito)}</td>
      <td class="num">${pf.otrosCreditos.aplicable > 0.005 ? fmtDinero(pf.otrosCreditos.aplicable) : '—'}</td>
      <td class="num muted">${pf.otrosCreditos.credito - pf.otrosCreditos.aplicable > 0.005 ? fmtDinero(pf.otrosCreditos.credito - pf.otrosCreditos.aplicable) : '—'}</td>
    </tr>` : ''}
    </tbody>
    <tfoot><tr>
      <td colspan="5"><b>Total</b></td>
      <td class="num"><b>${fmtDinero(pf.totalCredito)}</b></td>
      <td class="num"><b>${fmtDinero(pf.totalAplicable)}</b></td>
      <td class="num">${pf.totalCredito - pf.totalAplicable > 0.005 ? fmtDinero(pf.totalCredito - pf.totalAplicable) : '—'}</td>
    </tr></tfoot>
  </table>
  </div>
</section>`;

  const formulario = monedas.length === 0
    ? '<p class="muted">No hay unidades disponibles para vender (o ya están todas en el plan).</p>'
    : `<form class="form-grid" id="form-plan" novalidate autocomplete="off">
    <label>Moneda
      <select name="coin">${monedas.map(c => `<option value="${c.id}" data-symbol="${e(c.symbol)}" data-max="${c.disp}"
        data-precio="${c.precio ?? ''}">${e(c.symbol)} · ${e(c.name)}</option>`).join('')}</select>
    </label>
    <label>Cantidad a vender
      <div class="input-group">
        <input type="text" inputmode="decimal" name="cantidad" placeholder="0">
        <button type="button" class="btn btn-mini" data-todo title="Vender todo lo disponible">Todo</button>
      </div>
    </label>
    <label>Precio unitario (€)
      <input type="text" inputmode="decimal" name="precio" placeholder="—">
    </label>
    <label>Comisión (€)
      <input type="text" inputmode="decimal" name="comision" value="0">
    </label>
    <p class="muted small span-2" data-disp></p>
    <div class="span-2 form-actions"><button type="submit" class="btn btn-primary">Añadir al plan</button></div>
  </form>`;

  const faltan = sims.filter(v => v.faltan > FIFO_EPSILON);
  const filasPlan = sims.map((v, i) => {
    const items = v.lotes.map(l => {
      const fLote = factorEurFecha(l.operation_date);
      const bene = beneficioLote(v.precio * fVenta, fVenta, l);
      return `<li>${fmtCantidad(l.quantity)} de la compra #${l.buy_id}
        (<span${attrTituloCambio(l.operation_date)}>${e(fechaCorta(l.operation_date))} · ${fmtPrecioOperacion(l.buy_price / fLote)}</span>)
        → <span class="${claseSigno(bene)}">${fmtDineroSigno(bene)}</span></li>`;
    }).join('');
    return `<tr>
      <td><b>${e(v.symbol)}</b></td>
      <td class="num">${fmtCantidad(v.cantidad)}</td>
      <td class="num">${fmtPrecio(v.precio)}</td>
      <td class="num">${fmtDinero(v.cantidad * v.precio)}</td>
      <td class="num"><b class="${claseSigno(v.beneficio)}">${fmtDineroSigno(v.beneficio)}</b></td>
      <td class="num"><button type="button" class="btn btn-mini js-quitar" data-i="${i}" title="Quitar del plan">✕</button></td>
    </tr>
    <tr class="fila-fifo"><td colspan="6"><details>
      <summary>Desglose FIFO (${v.lotes.length} lote(s))${v.comision > 0 ? ' · comisión ' + fmtDinero(v.comision) : ''}</summary>
      <ul class="fifo-list">${items}</ul></details></td></tr>`;
  }).join('');

  const panelPlan = `
<section class="panel">
  <h2>Simular ventas</h2>
  <p class="muted small">Cada venta se valora <b>hoy</b> con FIFO global y consume los lotes que dejaron las anteriores del plan.
    No se guarda nada: para registrarlas, usa la pestaña «Venta» de la moneda. El plan se pierde al recargar la app.</p>
  ${formulario}
  ${faltan.length ? `<div class="alert alert-error">Hay ventas del plan que ya no se pueden cubrir con los lotes actuales (${e(faltan.map(v => v.symbol).join(', '))}). Quítalas del plan.</div>` : ''}
  ${plan.length === 0 ? '<p class="muted small">El plan está vacío.</p>' : `
  <div class="table-wrap">
  <table class="tabla">
    <thead><tr><th>Moneda</th><th class="num">Cantidad</th><th class="num">Precio</th><th class="num">Importe</th><th class="num">Beneficio</th><th></th></tr></thead>
    <tbody>${filasPlan}</tbody>
    <tfoot><tr><td colspan="4"><b>Total simulado</b></td>
      <td class="num"><b class="${claseSigno(totalSim)}">${fmtDineroSigno(totalSim)}</b></td><td></td></tr></tfoot>
  </table>
  </div>
  <div class="form-actions"><button type="button" class="btn" id="btn-vaciar">Vaciar plan</button></div>`}
</section>`;

  const panelOtros = `
<section class="panel">
  <h2>Otros ingresos del ahorro y operaciones (manual)</h2>
  <p class="muted small">Importes de ${anio} que no están en la app y afectan a la cuota: ganancias o pérdidas de acciones y fondos
    (se suman al resultado de las criptomonedas), dividendos e intereses, pérdidas pendientes de otros ejercicios y retenciones ya practicadas.
    En euros. Se guardan en este dispositivo y viajan en las copias de seguridad.</p>
  <form class="form-grid" id="form-otro" novalidate autocomplete="off">
    <label>Tipo
      <select name="tipo">${(Object.keys(TIPOS_OTRO) as TipoOtro[]).map(t => `<option value="${t}">${e(TIPOS_OTRO[t])}</option>`).join('')}</select>
    </label>
    <label>Concepto
      <input type="text" name="concepto" maxlength="80" placeholder="Ej.: venta de acciones, dividendos…">
    </label>
    <label>Importe (€) <span class="small">(negativo = pérdida)</span>
      <input type="text" inputmode="decimal" name="importe" placeholder="0,00">
    </label>
    <div class="form-actions" style="align-self: end"><button type="submit" class="btn btn-primary">Añadir</button></div>
  </form>
  ${otros.length === 0 ? '<p class="muted small">No has añadido ningún importe.</p>' : `
  <div class="table-wrap">
  <table class="tabla">
    <thead><tr><th>Tipo</th><th>Concepto</th><th class="num">Importe</th><th></th></tr></thead>
    <tbody>${otros.map(o => `<tr>
      <td class="muted">${e(TIPOS_OTRO[o.tipo])}</td><td>${e(o.concepto)}</td>
      <td class="num"><b class="${o.tipo === 'gp' || o.tipo === 'rcm' ? claseSigno(o.importe) : ''}">${o.tipo === 'gp' || o.tipo === 'rcm' ? fmtDineroSigno(o.importe) : fmtDinero(o.importe)}</b></td>
      <td class="num"><button type="button" class="btn btn-mini js-quitar-otro" data-id="${o.id}" title="Quitar">✕</button></td>
    </tr>`).join('')}</tbody>
  </table>
  </div>`}
</section>`;

  const fila = (etiqueta: string, v: number, extra = '') =>
    `<tr><td>${etiqueta}${extra}</td><td class="num">${fmtDineroSigno(v)}</td></tr>`;
  const panelCuota = `
<section class="panel">
  <h2>Cuota estimada del ahorro · ${anio}</h2>
  <p class="muted small">Estimación orientativa de la base del ahorro, sin deducciones ni otras rentas, con la escala de abajo
    (por defecto, estatal + autonómica general: revísala para tu comunidad y para ${anio}). No es una liquidación.</p>
  <div class="table-wrap">
  <table class="tabla"><tbody>
    ${fila('Criptomonedas (realizado + simulado)', pf.resultadoProyectado)}
    ${Math.abs(pf.otrasGp) > 0.005 ? fila('Otras ganancias/pérdidas patrimoniales (manual)', pf.otrasGp) : ''}
    ${fila('<b>Saldo de ganancias patrimoniales</b>', pf.saldoGp)}
    ${pf.totalAplicable > 0.005 ? fila('Crédito fiscal compensado', -pf.totalAplicable) : ''}
    ${Math.abs(pf.rcm) > 0.005 ? fila('Rendimientos del capital mobiliario (manual)', pf.rcm) : ''}
    ${pf.compensacionCruzada > 0.005 ? fila('Compensación entre clases (máx. 25 %)', -pf.compensacionCruzada) : ''}
    <tr><td><b>Base liquidable del ahorro</b></td><td class="num"><b>${fmtDinero(pf.baseAhorro)}</b></td></tr>
  </tbody></table>
  </div>
  <div class="table-wrap">
  <table class="tabla">
    <thead><tr><th class="num">Desde</th><th class="num">Hasta</th><th class="num">Tipo</th><th class="num">Base en el tramo</th><th class="num">Cuota</th></tr></thead>
    <tbody>${pf.lineas.map(l => `<tr class="${l.base > 0 || estado.privado ? '' : 'muted'}">
      <td class="num">${fmtDinero(l.desde)}</td><td class="num">${l.hasta === null ? 'sin límite' : fmtDinero(l.hasta)}</td>
      <td class="num">${pct(l.tipo)}</td><td class="num">${l.base > 0 || estado.privado ? fmtDinero(l.base) : '—'}</td>
      <td class="num">${l.base > 0 || estado.privado ? fmtDinero(l.cuota) : '—'}</td></tr>`).join('')}</tbody>
    <tfoot>
      <tr><td colspan="4"><b>Cuota estimada</b> <span class="muted small">· tipo medio ${pctPropio(pf.tipoMedio)}</span></td><td class="num"><b>${fmtDinero(pf.cuota)}</b></td></tr>
      ${pf.retenciones > 0.005 ? `<tr><td colspan="4">Retenciones y pagos a cuenta</td><td class="num">−${fmtDinero(pf.retenciones)}</td></tr>` : ''}
      <tr><td colspan="4"><b>${pf.aIngresar >= 0 ? 'A ingresar' : 'A devolver'} (estimado)</b></td><td class="num"><b class="${pf.aIngresar > 0.005 ? 'neg' : 'pos'}">${fmtDinero(Math.abs(pf.aIngresar))}</b></td></tr>
      <tr><td colspan="4">Cuota sin las ventas simuladas</td><td class="num muted">${fmtDinero(pf.cuotaSinPlan)}</td></tr>
    </tfoot>
  </table>
  </div>
  ${pf.arrastre > 0.005 ? `<p class="muted small">Quedan <b>${fmtDinero(pf.arrastre)}</b> de pérdidas sin compensar este año: se pueden arrastrar 4 ejercicios.
    La app no los guarda; el año que viene regístralos como «Pérdidas pendientes de otros ejercicios».</p>` : ''}
  <details>
    <summary>Editar los tramos de ${anio}</summary>
    <div class="table-wrap">
    <table class="tabla">
      <thead><tr><th class="num">Hasta (€)</th><th class="num">Tipo (%)</th><th></th></tr></thead>
      <tbody id="tbody-tramos">${tramos.map((t, i) => filaTramo(t, i === tramos.length - 1)).join('')}</tbody>
    </table>
    </div>
    <div class="form-actions">
      <button type="button" class="btn" id="btn-tramo-add">Añadir tramo</button>
      <button type="button" class="btn btn-primary" id="btn-tramos-guardar">Guardar tramos</button>
      <button type="button" class="btn" id="btn-tramos-defecto">Restaurar los de por defecto</button>
    </div>
  </details>
</section>`;

  return {
    titulo: 'Planificación fiscal ' + anio,
    subtitulo: 'Crédito fiscal aplicable, ventas simuladas y cuota estimada del ahorro',
    html: tarjetas + panelCredito + panelOtros + panelPlan + panelCuota,
    montar(raiz) {
      // --- Otros ingresos del ahorro (manual) ---
      raiz.querySelectorAll<HTMLButtonElement>('.js-quitar-otro').forEach(b => b.addEventListener('click', () => {
        guardarOtros(anio, leerOtros(anio).filter(o => o.id !== parseInt(b.dataset.id ?? '0', 10)));
        void refrescar();
      }));
      const formOtro = raiz.querySelector<HTMLFormElement>('#form-otro')!;
      formOtro.addEventListener('submit', ev => {
        ev.preventDefault();
        const tipo = (formOtro.elements.namedItem('tipo') as HTMLSelectElement).value as TipoOtro;
        const concepto = (formOtro.elements.namedItem('concepto') as HTMLInputElement).value.trim();
        const importe = numeroCsv((formOtro.elements.namedItem('importe') as HTMLInputElement).value);
        if (importe === null) return void toast('El importe debe ser un número (formato: 1.234,56).', 'error');
        if ((tipo === 'credito' || tipo === 'ret') && importe < 0) return void toast('Ese tipo solo admite importes positivos.', 'error');
        const lista = leerOtros(anio);
        lista.push({ id: Date.now(), tipo, concepto: concepto || TIPOS_OTRO[tipo], importe });
        guardarOtros(anio, lista);
        void refrescar();
      });

      // --- Tramos del ahorro ---
      const tbody = raiz.querySelector<HTMLTableSectionElement>('#tbody-tramos')!;
      tbody.addEventListener('click', ev => {
        const b = (ev.target as HTMLElement).closest('.js-quitar-tramo');
        if (b) b.closest('tr')!.remove();
      });
      raiz.querySelector('#btn-tramo-add')!.addEventListener('click', () => {
        tbody.lastElementChild!.insertAdjacentHTML('beforebegin', filaTramo(null, false));
      });
      raiz.querySelector('#btn-tramos-defecto')!.addEventListener('click', () => {
        guardarTramos(anio, null);
        void refrescar();
      });
      raiz.querySelector('#btn-tramos-guardar')!.addEventListener('click', () => {
        const nuevos: Tramo[] = [];
        const filas = [...tbody.querySelectorAll('tr')];
        for (let i = 0; i < filas.length; i++) {
          const tipo = numeroCsv(filas[i].querySelector<HTMLInputElement>('.js-tipo')!.value);
          const hastaTxt = filas[i].querySelector<HTMLInputElement>('.js-hasta')!.value;
          const hasta = i === filas.length - 1 ? null : numeroCsv(hastaTxt);
          if (tipo === null || (i < filas.length - 1 && hasta === null)) return void toast('Revisa los números de los tramos (formato: 1.234,56).', 'error');
          nuevos.push({ hasta, tipo });
        }
        const motivo = validarTramos(nuevos);
        if (motivo) return void toast(motivo, 'error');
        guardarTramos(anio, nuevos);
        void refrescar();
      });

      raiz.querySelectorAll<HTMLButtonElement>('.js-quitar').forEach(b => b.addEventListener('click', () => {
        plan.splice(parseInt(b.dataset.i ?? '-1', 10), 1);
        void refrescar();
      }));
      raiz.querySelector('#btn-vaciar')?.addEventListener('click', () => {
        plan = [];
        void refrescar();
      });

      const form = raiz.querySelector<HTMLFormElement>('#form-plan');
      if (!form) return;
      const sel = form.elements.namedItem('coin') as HTMLSelectElement;
      const inCant = form.elements.namedItem('cantidad') as HTMLInputElement;
      const inPrecio = form.elements.namedItem('precio') as HTMLInputElement;
      const inCom = form.elements.namedItem('comision') as HTMLInputElement;
      const txtDisp = form.querySelector<HTMLElement>('[data-disp]')!;
      const opcion = () => sel.selectedOptions[0];
      const disponible = () => Number(opcion().dataset.max);
      const alElegir = () => {
        const p = opcion().dataset.precio;
        inPrecio.value = p ? fmtNumeroInput(Number(p)) : '';
        txtDisp.innerHTML = `Disponible (lotes FIFO, tras el plan): <b>${fmtCantidad(disponible())} ${e(opcion().dataset.symbol ?? '')}</b>`;
      };
      sel.addEventListener('change', alElegir);
      alElegir();
      form.querySelector('[data-todo]')!.addEventListener('click', () => {
        inCant.value = fmtNumeroInput(disponible());
      });
      form.addEventListener('submit', ev => {
        ev.preventDefault();
        const cant = numeroCsv(inCant.value);
        const pre = numeroCsv(inPrecio.value);
        const com = inCom.value.trim() === '' ? 0 : numeroCsv(inCom.value);
        if (cant === null || !(cant > 0)) return void toast('La cantidad debe ser un número mayor que cero.', 'error');
        if (pre === null || !(pre > 0)) return void toast('El precio debe ser un número mayor que cero.', 'error');
        if (com === null || com < 0) return void toast('La comisión debe ser un número igual o mayor que cero.', 'error');
        if (cant > disponible() + FIFO_EPSILON) {
          return void toast('Solo quedan ' + fmtCantidad(disponible()) + ' disponibles tras el plan.', 'error');
        }
        plan.push({ coinId: parseInt(sel.value, 10), symbol: opcion().dataset.symbol ?? '', cantidad: cant, precio: pre, comision: com });
        void refrescar();
      });
    },
  };
}

/** Fila editable de la escala del ahorro (`null` = fila nueva vacía). El último tramo no tiene límite. */
function filaTramo(t: Tramo | null, ultimo: boolean): string {
  const estilo = 'style="width: 110px; text-align: right"';
  return `<tr>
    <td class="num"><input type="text" inputmode="decimal" class="js-hasta" ${estilo} ${ultimo ? 'disabled placeholder="sin límite"' : `value="${t ? fmtNumeroInput(t.hasta ?? 0) : ''}"`}></td>
    <td class="num"><input type="text" inputmode="decimal" class="js-tipo" ${estilo} value="${t ? fmtNumeroInput(t.tipo) : ''}"></td>
    <td class="num">${ultimo ? '' : '<button type="button" class="btn btn-mini js-quitar-tramo" title="Quitar tramo">✕</button>'}</td>
  </tr>`;
}
