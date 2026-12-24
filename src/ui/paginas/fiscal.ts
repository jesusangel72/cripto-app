/** Resumen fiscal: ganancias y pérdidas patrimoniales por año natural (port de fiscal.php). */
import { fechaCorta, hoyYmd } from '../../core/fechas';
import { beneficioFiscalVenta, beneficioLote } from '../../core/fifo';
import { aniosConActividad, cantidadConSigno, creditosFiscales, csvFiscal, guardarCreditoFiscal, resultadosAnteriores, resumenFiscal, saldoFinAnio, type OpFiscal } from '../../core/fiscal';
import { estado } from '../../core/estado';
import { claseSigno, e, fmtCantidad, fmtDinero, fmtDineroSigno, fmtPrecioOperacion, numberFormat } from '../../core/formato';
import { numeroCsv } from '../../core/importarCsv';
import { attrTituloAgregado, attrTituloCambio, factorEurFecha, forzarEur, prepararCambios } from '../../core/preferencias';
import { entregarArchivo } from '../../plataforma';
import { ir, refrescar, type Pagina, type Ruta } from '../app';
import { toast } from '../toast';

/** La página fiscal se muestra SIEMPRE en EUR (criterio de Hacienda), sin cambiar la preferencia global. */
export async function paginaFiscal(ruta: Ruta): Promise<Pagina> {
  forzarEur(true);
  try {
    return await construirPaginaFiscal(ruta);
  } finally {
    forzarEur(false);
  }
}

async function construirPaginaFiscal(ruta: Ruta): Promise<Pagina> {
  const anios = aniosConActividad();
  let anio = parseInt(ruta.params.get('anio') ?? '', 10) || anios[0] || parseInt(hoyYmd().slice(0, 4), 10);
  if (anio <= 0) anio = parseInt(hoyYmd().slice(0, 4), 10);

  await prepararCambios();
  const r = resumenFiscal(anio);
  const t = r.totales;
  const colspan = 10;

  const filtros = `
<section class="panel">
  <form class="filtros-fiscal" id="filtros-fiscal">
    <label>Año
      <select name="anio">${(anios.length ? anios : [anio]).map(a => `<option value="${a}"${a === anio ? ' selected' : ''}>${a}</option>`).join('')}</select>
    </label>
  </form>
  <p class="muted small">Criterio FIFO global: las ventas consumen las compras más antiguas de <b>cualquier</b> cartera (criterio de Hacienda).</p>
  ${r.avisos.length ? `<div class="alert alert-error" style="white-space: pre-line">${e(r.avisos.join('\n'))}</div>` : ''}
</section>`;

  // Resultados de los 4 ejercicios anteriores: las pérdidas se pueden compensar con las ganancias de los 4 años siguientes
  const anteriores = resultadosAnteriores(anio);
  const creditos = creditosFiscales();
  // Crédito de cada año: el guardado por el usuario o, si nunca lo ha tocado, la pérdida del año
  const creditoDe = (a: { anio: number; resultado: number }): number =>
    (a.resultado < 0 ? creditos.get(a.anio) ?? -a.resultado : 0);
  // El resultado positivo del ejercicio se reparte entre los créditos del más antiguo al más reciente
  let restantePorCompensar = Math.max(0, t.resultado);
  const aplicable = new Map<number, number>();
  for (const a of anteriores) {
    const apl = Math.min(creditoDe(a), restantePorCompensar);
    aplicable.set(a.anio, apl);
    restantePorCompensar -= apl;
  }
  const totalCredito = anteriores.reduce((s, a) => s + creditoDe(a), 0);
  const totalAplicable = [...aplicable.values()].reduce((s, v) => s + v, 0);
  const panelAnteriores = `
<section class="panel">
  <h2>Resultados de los 4 ejercicios anteriores (${anio - 4}–${anio - 1})</h2>
  <p class="muted small">Las pérdidas patrimoniales de un ejercicio se pueden compensar con las ganancias de los 4 ejercicios
    siguientes. En <b>Crédito restante</b> guarda lo que queda por compensar de cada año (se actualiza tras cada declaración);
    <b>Aplicable en ${anio}</b> reparte el resultado positivo de este ejercicio empezando por el crédito más antiguo.
    El crédito se consume en orden, del ejercicio más antiguo al más reciente: solo puedes reducir el de un año cuando
    los anteriores están a 0 (subirlo siempre se permite). Pulsa un año para ver su detalle.</p>
  <div class="table-wrap">
  <table class="tabla">
    <thead><tr><th>Ejercicio</th><th class="num">Ventas</th><th class="num">Ganancias</th>
      <th class="num">Pérdidas</th><th class="num">Resultado neto</th>
      <th class="num"${attrTituloAgregado()}>Crédito restante</th><th class="num"${attrTituloAgregado()}>Aplicable en ${anio}</th></tr></thead>
    <tbody>
    ${anteriores.map(a => `<tr>
      <td><a href="#/fiscal?anio=${a.anio}">${a.anio}</a></td>
      <td class="num muted">${a.n_ventas > 0 ? a.n_ventas : '—'}</td>
      <td class="num pos">${a.ganancia > 0 ? '+' + fmtDinero(a.ganancia) : '—'}</td>
      <td class="num neg"${attrTituloAgregado()}>${a.perdida < 0 ? fmtDinero(a.perdida) : '—'}</td>
      <td class="num"${attrTituloAgregado()}><b class="${claseSigno(a.resultado)}">${a.n_ventas > 0 ? fmtDineroSigno(a.resultado) : '—'}</b></td>
      <td class="num">${a.resultado < 0 && estado.privado ? fmtDinero(creditoDe(a)) : a.resultado < 0
        ? `<input type="text" inputmode="decimal" class="js-credito" data-anio="${a.anio}" data-defecto="${-a.resultado}"
            value="${e(numberFormat(creditoDe(a), 2, ',', '.'))}" style="width: 110px; text-align: right"
            title="Crédito fiscal de ${a.anio} que queda por compensar (puede ser mayor que la pérdida del año si declaraste pérdidas no registradas en la app)">`
        : '—'}</td>
      <td class="num">${aplicable.get(a.anio)! > 0 ? fmtDinero(aplicable.get(a.anio)!) : '—'}</td>
    </tr>`).join('')}
    </tbody>
    ${totalCredito > 0 ? `<tfoot><tr>
      <td colspan="5"${attrTituloAgregado()}><b>Crédito total pendiente</b>${t.resultado > 0
        ? ` <span class="muted small">· aplicable en ${anio} (resultado del ejercicio: ${fmtDineroSigno(t.resultado)})</span>`
        : ''}</td>
      <td class="num"${attrTituloAgregado()}><b>${fmtDinero(totalCredito)}</b></td>
      <td class="num"${attrTituloAgregado()}><b>${t.resultado > 0 ? fmtDinero(totalAplicable) : '—'}</b></td>
    </tr></tfoot>` : ''}
  </table>
  </div>
</section>`;

  const renta = r.monedas.filter(m => m.n_ventas > 0);
  const panelRenta = `
<section class="panel">
  <h2>Datos para la declaración · ejercicio ${anio}</h2>
  <p class="muted small">Ganancias y pérdidas patrimoniales por transmisión de monedas virtuales: una fila por moneda, como las pide
    Renta Web. Valor de transmisión = importe de venta − comisión de venta. Valor de adquisición = coste de los lotes FIFO
    vendidos más sus comisiones. Todos los importes se muestran siempre en <b>EUR</b>, con el cambio de la fecha de cada operación.</p>
  ${renta.length === 0 ? `<p class="muted">Sin ventas en ${anio}.</p>` : `
  <div class="table-wrap">
  <table class="tabla">
    <thead><tr><th>Moneda</th><th class="num">Valor de transmisión</th><th class="num">Valor de adquisición</th><th class="num">Ganancia / pérdida</th></tr></thead>
    <tbody>
    ${renta.map(m => `<tr>
      <td><b>${e(m.symbol)}</b> <span class="muted">${e(m.name)}</span></td>
      <td class="num"${attrTituloAgregado()}>${fmtDinero(m.valor_transmision)}</td>
      <td class="num"${attrTituloAgregado()}>${fmtDinero(m.valor_adquisicion)}</td>
      <td class="num"><b class="${claseSigno(m.resultado)}">${fmtDineroSigno(m.resultado)}</b></td>
    </tr>`).join('')}
    </tbody>
    <tfoot><tr>
      <td><b>Total</b></td>
      <td class="num">${fmtDinero(t.valor_transmision)}</td>
      <td class="num">${fmtDinero(t.valor_adquisicion)}</td>
      <td class="num"><b class="${claseSigno(t.resultado)}">${fmtDineroSigno(t.resultado)}</b></td>
    </tr></tfoot>
  </table>
  </div>`}
  <div id="panel-721"></div>
</section>`;

  const tarjetas = `
<section class="cards">
  <div class="card"><div class="card-label">Resultado neto del año</div>
    <div class="card-value ${claseSigno(t.resultado)}">${fmtDineroSigno(t.resultado)}</div>
    <div class="card-sub">Ganancias − pérdidas (FIFO)</div></div>
  <div class="card"><div class="card-label">Ganancias</div>
    <div class="card-value pos">+${fmtDinero(t.ganancia)}</div>
    <div class="card-sub">${t.n_ventas} venta(s) en ${anio}</div></div>
  <div class="card"><div class="card-label">Pérdidas</div>
    <div class="card-value neg">${fmtDinero(t.perdida)}</div>
    <div class="card-sub">Ventas con pérdida</div></div>
  <div class="card"><div class="card-label">Adquisiciones del año</div>
    <div class="card-value">${fmtDinero(t.importe_compras)}</div>
    <div class="card-sub">${t.n_compras} compra(s)</div></div>
</section>`;

  const porMoneda = `
<section class="panel">
  <h2>Detalle por moneda · ejercicio ${anio}</h2>
  ${r.monedas.length === 0 ? `<p class="muted">Sin operaciones en ${anio}.</p>` : `
  <div class="table-wrap">
  <table class="tabla">
    <thead>
      <tr><th rowspan="2">Moneda</th><th colspan="3" class="grupo">Adquisiciones</th>
          <th colspan="4" class="grupo">Disposiciones (ventas FIFO)</th><th rowspan="2" class="num">Resultado</th></tr>
      <tr><th class="num">Nº</th><th class="num">Cantidad</th><th class="num">Importe</th><th class="num">Nº</th>
          <th class="num"${attrTituloAgregado()}>Importe venta</th><th class="num"${attrTituloAgregado()}>Ganancia</th>
          <th class="num"${attrTituloAgregado()}>Pérdida</th></tr>
    </thead>
    <tbody>
    ${r.monedas.map(v => `<tr>
        <td><b>${e(v.symbol)}</b> <span class="muted">${e(v.name)}</span></td>
        <td class="num muted">${v.n_compras > 0 ? v.n_compras : '—'}</td>
        <td class="num muted">${v.n_compras > 0 ? fmtCantidad(v.qty_comprada) : '—'}</td>
        <td class="num muted">${v.n_compras > 0 ? fmtDinero(v.importe_compras) : '—'}</td>
        <td class="num">${v.n_ventas > 0 ? v.n_ventas : '—'}</td>
        <td class="num">${v.n_ventas > 0 ? fmtDinero(v.importe_ventas) : '—'}</td>
        <td class="num pos">${v.ganancia > 0 ? '+' + fmtDinero(v.ganancia) : '—'}</td>
        <td class="num neg">${v.perdida < 0 ? fmtDinero(v.perdida) : '—'}</td>
        <td class="num"><b class="${claseSigno(v.resultado)}">${fmtDineroSigno(v.resultado)}</b></td>
      </tr>`).join('')}
    </tbody>
    <tfoot><tr>
      <td><b>Total</b></td><td class="num">${t.n_compras}</td><td></td><td class="num">${fmtDinero(t.importe_compras)}</td>
      <td class="num">${t.n_ventas}</td><td class="num">${fmtDinero(t.importe_ventas)}</td>
      <td class="num pos">+${fmtDinero(t.ganancia)}</td><td class="num neg">${fmtDinero(t.perdida)}</td>
      <td class="num"><b class="${claseSigno(t.resultado)}">${fmtDineroSigno(t.resultado)}</b></td>
    </tr></tfoot>
  </table>
  </div>
  <p class="muted small">Importe venta = cantidad × precio de venta. El resultado FIFO ya descuenta el coste de adquisición de los
  lotes vendidos y las comisiones. En EUR, cada operación se convierte con el cambio USD/EUR de su propia
  fecha (cotización diaria de Binance); las posiciones abiertas se valoran al cambio actual.</p>`}
</section>`;

  // Agrupación por moneda conservando el orden cronológico
  const grupos = new Map<number, { symbol: string; nombre: string; ops: OpFiscal[] }>();
  for (const o of r.ops) {
    const cid = Number(o.coin_id);
    if (!grupos.has(cid)) grupos.set(cid, { symbol: o.symbol, nombre: o.name, ops: [] });
    grupos.get(cid)!.ops.push(o);
  }
  const listaGrupos = [...grupos.values()].sort((a, b) => a.symbol.localeCompare(b.symbol));

  const detalle = listaGrupos.map(g => {
    let subCompras = 0, subVentas = 0, subPl = 0, subFees = 0;
    const filas = g.ops.map(o => {
      const esVenta = o.type === 'SELL';
      const opId = Number(o.id);
      const fOp = factorEurFecha(o.operation_date);
      const tc = attrTituloCambio(o.operation_date);
      const importe = (Number(o.quantity) * Number(o.unit_price)) / fOp;
      const lotes = r.lotes.get(opId) ?? [];
      const bene = esVenta ? beneficioFiscalVenta(o, lotes) : 0;
      if (esVenta) {
        subVentas += importe;
        subPl += bene;
        subFees += Number(o.fees) / fOp;
      } else if (o.type !== 'TRANSFER') {
        subCompras += importe + Number(o.fees) / fOp;
      }
      let html = `<tr>
        <td>${e(fechaCorta(o.operation_date))}</td>
        <td class="muted">${e(o.cartera)}</td>
        <td class="muted">${e(o.symbol)}</td>
        <td><span class="badge ${esVenta ? 'badge-sell' : o.type === 'TRANSFER' ? 'badge-transfer' : 'badge-buy'}">${esVenta ? 'VENTA' : o.type === 'TRANSFER' ? 'TRANSFERENCIA' : 'COMPRA'}</span></td>
        <td class="num">${fmtCantidad(cantidadConSigno(o))}</td>
        <td class="num"${tc}>${o.type === 'TRANSFER' ? '—' : fmtPrecioOperacion(Number(o.unit_price) / fOp)}</td>
        <td class="num"${tc}>${o.type === 'TRANSFER' ? '—' : fmtDinero(importe)}</td>
        <td class="num muted"${tc}>${Number(o.fees) > 0 ? fmtDinero(Number(o.fees) / fOp) : '—'}</td>
        <td class="num">${esVenta ? `<b class="${claseSigno(bene)}">${fmtDineroSigno(bene)}</b>` : '—'}</td>
        <td class="muted small">${o.external_ref !== null ? `<span class="badge badge-import" title="${e(o.external_ref)}">⤓ Importada</span> ` : ''}${e(o.notes ?? '')}</td>
      </tr>`;
      if (esVenta && lotes.length > 0) {
        let sumLotes = 0;
        const items = lotes.map(l => {
          const qn = Number(l.quantity);
          const feeLote = Number(l.buy_qty) > 0 ? Number(l.buy_fees) * (qn / Number(l.buy_qty)) : 0;
          const fLote = factorEurFecha(l.operation_date);
          const beneLote = beneficioLote(Number(o.unit_price), fOp, l);
          sumLotes += beneLote;
          return `<li>${fmtCantidad(qn)} de la compra #${Number(l.buy_id)}${l.buy_cartera !== undefined && Number(l.buy_cartera) !== Number(o.cartera_id) ? ' de «' + e(l.buy_cartera_nombre ?? '') + '»' : ''}
            (<span${attrTituloCambio(l.operation_date)}>${e(fechaCorta(l.operation_date))} · ${fmtPrecioOperacion(Number(l.buy_price) / fLote)}
            · comisión lote ${fmtDinero(feeLote / fLote)}</span>)
            → <span class="${claseSigno(beneLote)}">${fmtDineroSigno(beneLote)}</span></li>`;
        }).join('');
        html += `<tr class="fila-fifo"><td colspan="${colspan}"><details>
          <summary>Desglose FIFO de la venta #${opId} (${lotes.length} lote(s) consumido(s))</summary>
          <ul class="fifo-list">${items}
            ${Number(o.fees) > 0 ? `<li>Comisión de venta → <span class="neg"${tc}>−${fmtDinero(Number(o.fees) / fOp)}</span></li>` : ''}
            <li><b>Total de la venta → <span class="${claseSigno(bene)}">${fmtDineroSigno(bene)}</span></b>
              <span class="muted">(lotes ${fmtDineroSigno(sumLotes)} − comisión ${fmtDinero(Number(o.fees) / fOp)})</span></li>
          </ul></details></td></tr>`;
      }
      return html;
    }).join('');

    return `<tr class="fila-grupo"><td colspan="${colspan}"><b>${e(g.symbol)}</b> <span class="muted">${e(g.nombre)}</span>
        <span class="muted small">· ${g.ops.length} operación(es)</span></td></tr>
      ${filas}
      <tr class="fila-subtotal">
        <td colspan="${colspan - 4}"><b>Subtotal ${e(g.symbol)}</b> <span class="muted small">· ${g.ops.length} op.</span></td>
        <td class="num"${attrTituloAgregado()}><b>${fmtDinero(subVentas)}</b> <span class="muted small">en ventas</span><br>
          <span class="muted small">compras: ${fmtDinero(subCompras)}</span></td>
        <td class="num muted"${attrTituloAgregado()}>${subFees > 0 ? fmtDinero(subFees) : '—'} <span class="muted small">fees venta</span></td>
        <td class="num"${attrTituloAgregado()}><b class="${claseSigno(subPl)}">${fmtDineroSigno(subPl)}</b> <span class="muted small">P/L</span></td>
        <td></td>
      </tr>`;
  }).join('');

  const panelDetalle = `
<section class="panel">
  <h2>Detalle de operaciones (${r.ops.length}) · ejercicio ${anio}</h2>
  <p class="muted small">Listado completo para justificación operativa, agrupado por moneda y ordenado por fecha.
  Despliega cada venta para ver los lotes FIFO consumidos y su beneficio exacto.</p>
  <div class="form-actions"><button type="button" class="btn" id="btn-csv">⤓ Exportar CSV</button></div>
  ${r.ops.length === 0 ? `<p class="muted">Sin operaciones en ${anio}.</p>` : `
  <div class="table-wrap">
  <table class="tabla">
    <thead><tr>
      <th>Fecha</th><th>Cartera</th><th>Moneda</th><th>Tipo</th><th class="num">Cantidad</th>
      <th class="num">Precio unit.</th><th class="num">Importe</th><th class="num">Comisión</th><th class="num">P/L FIFO</th><th>Origen / notas</th>
    </tr></thead>
    <tbody>${detalle}</tbody>
    <tfoot><tr>
      <td colspan="6"><b>Totales del ejercicio</b></td>
      <td class="num"><b>${fmtDinero(r.sumCompras)}</b> <span class="muted small">en compras</span></td>
      <td class="num"><b>${fmtDinero(r.sumVentas)}</b> <span class="muted small">en ventas</span></td>
      <td class="num"><b class="${claseSigno(r.sumPl)}">${fmtDineroSigno(r.sumPl)}</b> <span class="muted small">P/L FIFO</span></td>
      <td></td>
    </tr></tfoot>
  </table>
  </div>`}
</section>`;

  return {
    titulo: 'Resumen fiscal ' + anio,
    subtitulo: 'Ganancias y pérdidas patrimoniales por método FIFO',
    html: filtros + panelAnteriores + tarjetas + panelRenta + porMoneda + panelDetalle,
    montar(raiz) {
      void pintar721(raiz, anio);
      const form = raiz.querySelector<HTMLFormElement>('#filtros-fiscal')!;
      form.querySelectorAll('select').forEach(s => s.addEventListener('change', () => {
        const fd = new FormData(form);
        ir('fiscal?anio=' + fd.get('anio'));
      }));
      raiz.querySelector('#btn-csv')?.addEventListener('click', async () => {
        try {
          // El CSV es el documento para Hacienda: también siempre en EUR
          forzarEur(true);
          let csv: string;
          try {
            csv = csvFiscal(r);
          } finally {
            forzarEur(false);
          }
          await entregarArchivo('fiscal_' + anio + '.csv', csv, 'text/csv;charset=utf-8');
        } catch (err) {
          toast('No se pudo exportar: ' + (err as Error).message, 'error');
        }
      });
      // Crédito fiscal restante de cada ejercicio con pérdidas: se guarda al salir del campo.
      // El crédito se consume en orden, del ejercicio más antiguo al más reciente.
      const negativos = anteriores.filter(a => a.resultado < 0);
      raiz.querySelectorAll<HTMLInputElement>('.js-credito').forEach(inp => {
        inp.addEventListener('change', async () => {
          const anioCredito = parseInt(inp.dataset.anio ?? '0', 10);
          const v = numeroCsv(inp.value);
          const restaurar = () => {
            inp.value = numberFormat(creditos.get(anioCredito) ?? Number(inp.dataset.defecto ?? '0'), 2, ',', '.');
          };
          // Sin tope superior: puede incluir pérdidas declaradas que no están registradas en la app
          if (v === null || v < 0) {
            toast('El crédito de ' + anioCredito + ' debe ser un número igual o mayor que cero (formato: 1.234,56).', 'error');
            restaurar();
            return;
          }
          const idx = negativos.findIndex(a => a.anio === anioCredito);
          const defecto = Number(inp.dataset.defecto ?? '0');
          const actual = creditos.get(anioCredito) ?? defecto;
          // Consumir crédito de un año (bajarlo de la pérdida original) solo con los anteriores liquidados (a 0).
          // Subirlo siempre se permite: es la vía para corregir años anteriores sin caer en un bucle.
          if (v < defecto - 0.005) {
            const pendienteAnterior = negativos.slice(0, Math.max(0, idx)).find(a => creditoDe(a) > 0.005);
            if (pendienteAnterior) {
              toast('No puedes reducir el crédito de ' + anioCredito + ' por debajo de la pérdida del año todavía: el crédito '
                + 'se consume del ejercicio más antiguo al más reciente y ' + pendienteAnterior.anio + ' aún tiene '
                + numberFormat(creditoDe(pendienteAnterior), 2, ',', '.') + ' pendientes. '
                + 'Pon antes a 0 el crédito de los años anteriores y después ajusta este.', 'error');
              restaurar();
              return;
            }
          }
          // Tampoco subir el de un año si ya se consumió crédito de años posteriores: hay que deshacer primero esos
          if (v > actual + 0.005) {
            const posteriorConsumido = negativos.slice(idx + 1)
              .find(a => creditos.has(a.anio) && creditos.get(a.anio)! < -a.resultado - 0.005);
            if (posteriorConsumido) {
              toast('No puedes aumentar el crédito de ' + anioCredito + ': ya consumiste crédito de ejercicios posteriores ('
                + posteriorConsumido.anio + '). Sube primero el crédito de los años posteriores hasta su valor original '
                + 'y después ajusta este.', 'error');
              restaurar();
              return;
            }
          }
          guardarCreditoFiscal(anioCredito, v);
          await refrescar();
        });
      });
    },
  };
}

const UMBRAL_721 = 50000;
const eur = (v: number) => numberFormat(v, 2, ',', '.') + ' €';

/** Aviso del Modelo 721 (saldo a 31/12 de un año ya cerrado), cargado tras pintar la página. */
async function pintar721(raiz: HTMLElement, anio: number): Promise<void> {
  const caja = raiz.querySelector<HTMLElement>('#panel-721');
  // modo privado: el aviso revela si el saldo supera los 50.000 €
  if (!caja || estado.privado || anio >= parseInt(hoyYmd().slice(0, 4), 10)) return;
  caja.innerHTML = '<p class="muted small">Calculando el saldo a 31/12 para el Modelo 721…</p>';
  try {
    const s = await saldoFinAnio(anio);
    const detalle = s.monedas.slice(0, 6).map(m => e(m.symbol) + ' ' + eur(m.valorEur)).join(' · ');
    const faltan = s.sinPrecio.length ? ` Sin precio a 31/12 (no incluidas): ${e(s.sinPrecio.join(', '))}.` : '';
    caja.innerHTML = s.totalEur > UMBRAL_721
      ? `<div class="alert alert-error"><b>Modelo 721:</b> el saldo de todas tus carteras a 31/12/${anio} era de
          <b>${eur(s.totalEur)}</b>, más de ${eur(UMBRAL_721)}. Si esas monedas estaban custodiadas por entidades en el
          extranjero (exchanges fuera de España), puede ser obligatorio presentar el Modelo 721 (de enero a marzo de ${anio + 1}).
          No aplica a las wallets cuyas claves controlas tú.<br><span class="small">${detalle}.${faltan}</span></div>`
      : `<p class="muted small">Modelo 721: saldo de todas las carteras a 31/12/${anio}: ${eur(s.totalEur)}
          (umbral ${eur(UMBRAL_721)}, no se supera).${faltan}</p>`;
  } catch {
    caja.innerHTML = '<p class="muted small">Modelo 721: no se pudo calcular el saldo a 31/12 (sin conexión).</p>';
  }
}
