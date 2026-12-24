/** Dashboard: estado de la cartera activa en tiempo real (port de index.php). */
import { refrescarPrecios } from '../../core/binance';
import { hayOperaciones } from '../../core/demo';
import { FIFO_EPSILON, realizadoFiscal, resumenCartera, type ItemResumen } from '../../core/fifo';
import { claseSigno, e, fmtCantidad, fmtDinero, fmtDineroSigno, fmtPorcentaje, fmtPrecio } from '../../core/formato';
import { serieCartera, type PeriodoCartera } from '../../core/historico';
import { montarGrafico } from '../grafico';
import { attrTituloAgregado, carteraActual, CARTERA_TODAS, factorDisplay, prepararCambios } from '../../core/preferencias';
import { estado } from '../../core/estado';
import { q } from '../../db/sqlite';
import { ir, type Pagina } from '../app';
import { aplicarPrecios, iniciarEvolucion, iniciarRefrescoPrecios, marcarActualizado, type Precios } from '../precios';

interface Fila extends ItemResumen {
  usdt: number | null;
  valor: number | null;
  pl: number | null;
  pct: number | null;
  realizadoConv: number;
  realizadoPct: number | null;
}

const CLAVE_PERIODO = 'cripto-periodo-cartera';

/**
 * Resumen agregado de TODAS las carteras (vista «Todas»): fusiona el
 * resumenCartera() de cada cartera por moneda (misma clave id), sumando
 * cantidades, costes, operaciones y realizado.
 */
function resumenTodas(): { conPosicion: ItemResumen[]; resto: ItemResumen[] } {
  const porMoneda = new Map<number, ItemResumen>();
  for (const c of q<{ id: number }>('SELECT id FROM carteras ORDER BY id')) {
    const r = resumenCartera(Number(c.id));
    for (const item of [...r.conPosicion, ...r.resto]) {
      const prev = porMoneda.get(item.id);
      if (!prev) {
        porMoneda.set(item.id, { ...item });
        continue;
      }
      prev.qty += item.qty;
      prev.costeBase += item.costeBase;
      prev.costeDisplay += item.costeDisplay;
      prev.numOps += item.numOps;
      prev.realizado += item.realizado;
      if (item.precioGuardado !== null) prev.precioGuardado = item.precioGuardado;
    }
  }
  const conPosicion: ItemResumen[] = [];
  const resto: ItemResumen[] = [];
  for (const item of porMoneda.values()) {
    item.precioMedio = item.qty > FIFO_EPSILON ? item.costeBase / item.qty : 0;
    (item.qty > FIFO_EPSILON ? conPosicion : resto).push(item);
  }
  return { conPosicion, resto };
}

function periodoGuardado(): PeriodoCartera {
  try {
    const p = localStorage.getItem(CLAVE_PERIODO);
    if (p === '1S' || p === '1M' || p === '6M' || p === '1A' || p === 'TODO') return p;
  } catch {
    // sin almacenamiento
  }
  return '1A';
}

/** Colores validados (dataviz) sobre el fondo oscuro: azul = valor, ámbar = coste, verde = aportado. */
const COLOR_VALOR = '#4f8cff';
const COLOR_INVERTIDO = '#c47f2a';
const COLOR_APORTADO = '#199e70';

/** Carga y pinta el gráfico de evolución; el selector cambia de periodo sin recargar la página. */
function montarEvolucionCartera(raiz: HTMLElement, carteraId: number, inicial: PeriodoCartera): () => void {
  const caja = raiz.querySelector<HTMLElement>('#grafico-evolucion');
  const selector = raiz.querySelector<HTMLElement>('#selector-evolucion');
  if (!caja || !selector) return () => undefined;
  let limpiar: () => void = () => undefined;
  let turno = 0;
  let vivo = true;

  const cargar = async (periodo: PeriodoCartera) => {
    const mio = ++turno;
    caja.classList.add('recargando'); // conserva el gráfico anterior mientras carga
    let puntos;
    try {
      puntos = await serieCartera(carteraId, periodo);
    } catch (err) {
      if (vivo && mio === turno) {
        caja.classList.remove('recargando');
        caja.innerHTML = `<p class="muted small">No se pudo calcular la evolución: ${e((err as Error).message)}</p>`;
      }
      return;
    }
    if (!vivo || mio !== turno) return;
    caja.classList.remove('recargando');
    limpiar();
    if (puntos.length < 2) {
      limpiar = () => undefined;
      caja.innerHTML = '<p class="muted small">Todavía no hay suficiente historia para dibujar la evolución.</p>';
      return;
    }
    if (estado.privado) {
      // modo privado: solo el P/L en % (valor frente a lo invertido), sin importes
      const pctDe = (p: { valor: number; invertido: number }) => (p.invertido > 0 ? ((p.valor - p.invertido) / p.invertido) * 100 : 0);
      limpiar = montarGrafico(caja, {
        etiqueta: 'Evolución del P/L de la cartera en porcentaje sobre lo invertido',
        fechas: puntos.map(p => p.fecha),
        series: [{ nombre: 'P/L %', color: COLOR_VALOR, valores: puntos.map(pctDe), area: true }],
        formato: fmtPorcentaje,
        formatoEje: v => v.toLocaleString('es-ES', { maximumFractionDigits: 1 }) + ' %',
      });
      return;
    }
    const fmt = (v: number) => fmtDinero(v);
    limpiar = montarGrafico(caja, {
      etiqueta: 'Evolución del valor de la cartera frente a su coste y al dinero aportado',
      fechas: puntos.map(p => p.fecha),
      series: [
        { nombre: 'Valor', color: COLOR_VALOR, valores: puntos.map(p => p.valor), area: true },
        { nombre: 'Coste (FIFO)', color: COLOR_INVERTIDO, valores: puntos.map(p => p.invertido), discontinua: true },
        { nombre: 'Aportado neto', color: COLOR_APORTADO, valores: puntos.map(p => p.aportado) },
      ],
      formato: fmt,
      extraTooltip: i => {
        const pl = puntos[i].valor - puntos[i].invertido;
        const pct = puntos[i].invertido > 0 ? ' (' + fmtPorcentaje((pl / puntos[i].invertido) * 100) + ')' : '';
        return [{ etiqueta: 'P/L', valor: fmtDineroSigno(pl) + pct, clase: claseSigno(pl) }];
      },
    });
  };

  selector.querySelectorAll<HTMLButtonElement>('button[data-periodo]').forEach(b => {
    b.addEventListener('click', () => {
      const p = b.dataset.periodo as PeriodoCartera;
      selector.querySelectorAll('button[data-periodo]').forEach(x => {
        x.classList.toggle('active', x === b);
        x.setAttribute('aria-pressed', String(x === b));
      });
      try {
        localStorage.setItem(CLAVE_PERIODO, p);
      } catch {
        // sin almacenamiento
      }
      void cargar(p);
    });
  });
  void cargar(inicial);
  return () => {
    vivo = false;
    limpiar();
  };
}

export async function paginaCartera(): Promise<Pagina> {
  const cartera = carteraActual();
  const todas = cartera.id === CARTERA_TODAS;
  const [info] = await Promise.all([refrescarPrecios(), prepararCambios()]);
  const factor = factorDisplay();
  const resumen = todas ? resumenTodas() : resumenCartera(cartera.id);
  const realizadoDe = (coinId: number | null = null) => realizadoFiscal(cartera.id, coinId); // id 0 = todas
  const din = (usd: number) => fmtDinero(usd / factor);

  const cerradas = resumen.resto.filter(m => m.numOps > 0);
  const mercado = resumen.resto.filter(m => m.numOps === 0);

  let totalValorUsd = 0;
  let totalCosteUsd = 0;
  const filas: Fila[] = resumen.conPosicion.map(m => {
    const usdt = info.preciosUsdt[m.id] ?? m.precioGuardado;
    const valor = usdt !== null ? m.qty * usdt : null;
    // Coste al cambio del día de cada compra (como la ficha de la moneda), expresado en USD para operar con el valor
    const costeUsd = m.costeDisplay * factor;
    const pl = valor !== null ? valor - costeUsd : null;
    const pct = pl !== null && costeUsd > 0 ? (pl / costeUsd) * 100 : null;
    if (valor !== null) {
      totalValorUsd += valor;
      totalCosteUsd += costeUsd;
    }
    const r = realizadoDe(m.id);
    return { ...m, usdt, valor, pl, pct, realizadoConv: r.beneficio, realizadoPct: r.pct };
  });
  filas.sort((a, b) => (b.valor ?? -1) - (a.valor ?? -1));

  const totalPlUsd = totalValorUsd - totalCosteUsd;
  const totalPct = totalCosteUsd > 0 ? (totalPlUsd / totalCosteUsd) * 100 : 0;
  const { beneficio: totalRealizado, pct: totalRealizadoPct } = realizadoDe();
  const hayValor = totalValorUsd > 0 || totalCosteUsd > 0;

  const tarjetas = `
<section class="cards${filas.length ? ' cards-resumen' : ''}">
  <div class="card">
    <div class="card-label">Valor total · ${e(cartera.nombre)}</div>
    <div class="card-value" id="total-valor">${hayValor ? din(totalValorUsd) : '—'}</div>
    <div class="card-sub">Inversión (coste): <span id="total-coste">${din(totalCosteUsd)}</span></div>
  </div>
  <div class="card">
    <div class="card-label">Beneficio/Pérdida teórico</div>
    <div class="card-value ${claseSigno(totalPlUsd)}" id="total-pl">${hayValor ? fmtDineroSigno(totalPlUsd / factor) : '—'}</div>
    <div class="card-sub ${claseSigno(totalPct)}" id="total-pct">${fmtPorcentaje(totalPct)} s/ inversión</div>
  </div>
  <div class="card">
    <div class="card-label">Beneficio/Pérdida realizado (FIFO)</div>
    <div class="card-value ${claseSigno(totalRealizado)}">${fmtDineroSigno(totalRealizado)}</div>
    <div class="card-sub"${attrTituloAgregado()}>${totalRealizadoPct !== null
      ? `<span class="${claseSigno(totalRealizadoPct)}">${fmtPorcentaje(totalRealizadoPct)}</span> s/ coste de lo vendido · `
      : ''}cambio de cada fecha</div>
  </div>
  <div class="card">
    <div class="card-label">Monedas en cartera</div>
    <div class="card-value">${filas.length}</div>
    <div class="card-sub">${cerradas.length} posición(es) cerrada(s)</div>
  </div>
  ${filas.length ? `
  <div class="card card-composicion">
    <div class="card-label">Composición de la cartera</div>
    <div class="composicion">
      <svg id="donut-composicion" viewBox="0 0 120 120" role="img" aria-label="Composición de la cartera por valor"></svg>
      <ul class="donut-leyenda" id="donut-leyenda"></ul>
    </div>
  </div>` : ''}
</section>`;

  const tabla = filas.length === 0
    ? `<p class="muted">${todas ? 'Ninguna cartera tiene' : 'Esta cartera todavía no tiene'} criptomonedas. Empieza de una de estas formas:</p>
       <div class="acciones-inicio">
         ${mercado.length ? `<button type="button" class="accion-inicio" id="ir-mercado">
           <b>Registrar una compra</b><span class="muted small">Elige la moneda en «Mercado»</span></button>` : ''}
         <a class="accion-inicio" href="#/wallets">
           <b>Importar movimientos</b><span class="muted small">Desde una wallet pública o un archivo CSV</span></a>
         ${!hayOperaciones() ? `<a class="accion-inicio" href="#/ajustes">
           <b>Restaurar o probar</b><span class="muted small">Importa una copia (también de la versión PHP) o carga datos de ejemplo</span></a>` : ''}
       </div>`
    : `<div class="table-wrap table-wrap-cartera">
  <table class="tabla tabla-fija" id="tabla-monedas">
    <thead>
      <tr>
        <th data-ord="sym" tabindex="0" title="Ordenar por símbolo">Moneda<span class="flecha" aria-hidden="true"></span></th>
        <th class="num col-opt" data-ord="qty" tabindex="0" title="Ordenar por cantidad">Cantidad<span class="flecha" aria-hidden="true"></span></th>
        <th class="num col-opt" data-ord="precio" tabindex="0" title="Ordenar por precio actual">Precio<span class="flecha" aria-hidden="true"></span></th>
        <th class="num" data-ord="valor" tabindex="0" title="Ordenar por valor">Valor<span class="flecha" aria-hidden="true"></span></th>
        <th class="num col-opt" data-ord="coste" tabindex="0" title="Ordenar por coste">Coste<span class="flecha" aria-hidden="true"></span></th>
        <th class="num" data-ord="pl" tabindex="0" title="Ordenar por P/L teórico">P/L teórico<span class="flecha" aria-hidden="true"></span></th>
        <th class="num col-opt" data-ord="realizado" tabindex="0"${attrTituloAgregado()}>Realizado<span class="flecha" aria-hidden="true"></span></th>
        <th class="num" data-ord="r1d" tabindex="0" title="Ordenar por rentabilidad en las últimas 24 horas">%1D<span class="flecha" aria-hidden="true"></span></th>
        <th class="num col-opt" data-ord="r1s" tabindex="0" title="Ordenar por rentabilidad en los últimos 7 días">%1S<span class="flecha" aria-hidden="true"></span></th>
        <th class="num col-opt" data-ord="r1m" tabindex="0" title="Ordenar por rentabilidad en los últimos 30 días">%1M<span class="flecha" aria-hidden="true"></span></th>
        <th class="num col-opt" data-ord="r1a" tabindex="0" title="Ordenar por rentabilidad en los últimos 365 días">%1A<span class="flecha" aria-hidden="true"></span></th>
        <th class="th-tendencia col-opt" title="Evolución del precio en el periodo seleccionado">
          Tendencia
          <div class="selector-periodo" id="selector-periodo">
            <button type="button" class="tab active" data-periodo="dia" aria-pressed="true" title="Último día">1D</button>
            <button type="button" class="tab" data-periodo="semana" aria-pressed="false" title="Última semana">1S</button>
            <button type="button" class="tab" data-periodo="mes" aria-pressed="false" title="Último mes">1M</button>
            <button type="button" class="tab" data-periodo="anio" aria-pressed="false" title="Último año">1A</button>
          </div>
        </th>
      </tr>
    </thead>
    <tbody>
    ${filas.map(m => `
      <tr class="fila-moneda" data-coin="${m.id}" data-qty="${m.qty}" data-coste="${m.costeDisplay}"
          data-sym="${e(m.symbol)}" data-nombre="${e(m.nombre)}" data-valor="${m.valor ?? ''}" data-pl="${m.pl ?? ''}"
          data-pct="${m.pct ?? ''}" data-realizado="${m.realizadoConv}" tabindex="0" role="link" aria-label="Gestionar ${e(m.symbol)}">
        <td><a class="coin-link" href="#/moneda/${m.id}"><span class="coin-sym">${e(m.symbol)}</span><span class="muted coin-nombre">${e(m.nombre)}</span></a>
          <div class="solo-movil muted small">${fmtCantidad(m.qty)}</div></td>
        <td class="num col-opt">${fmtCantidad(m.qty)}</td>
        <td class="num js-precio col-opt">${m.usdt !== null ? fmtPrecio(m.usdt / factor) : '—'}</td>
        <td class="num js-valor">${m.valor !== null ? din(m.valor) : '—'}</td>
        <td class="num col-opt">${fmtDinero(m.costeDisplay)}</td>
        <td class="num">
          <span class="js-pl ${m.pl !== null ? claseSigno(m.pl) : ''}">${m.pl !== null ? fmtDineroSigno(m.pl / factor) : '—'}</span><br>
          <span class="small js-pct ${m.pct !== null ? claseSigno(m.pct) : ''}">${m.pct !== null ? fmtPorcentaje(m.pct) : ''}</span>
        </td>
        <td class="num col-opt"><span class="${claseSigno(m.realizadoConv)}">${m.realizadoConv !== 0 ? fmtDineroSigno(m.realizadoConv) : '—'}</span>${m.realizadoPct !== null
          ? `<br><span class="small ${claseSigno(m.realizadoPct)}">${fmtPorcentaje(m.realizadoPct)}</span>` : ''}</td>
        <td class="num js-renta" data-coin="${m.id}" data-periodo="dia"><span class="esqueleto esqueleto-renta" aria-label="Cargando"></span></td>
        <td class="num js-renta col-opt" data-coin="${m.id}" data-periodo="semana"><span class="esqueleto esqueleto-renta" aria-label="Cargando"></span></td>
        <td class="num js-renta col-opt" data-coin="${m.id}" data-periodo="mes"><span class="esqueleto esqueleto-renta" aria-label="Cargando"></span></td>
        <td class="num js-renta col-opt" data-coin="${m.id}" data-periodo="anio"><span class="esqueleto esqueleto-renta" aria-label="Cargando"></span></td>
        <td class="js-spark col-opt" data-coin="${m.id}"><span class="esqueleto esqueleto-spark" aria-label="Cargando"></span></td>
      </tr>`).join('')}
    </tbody>
    <tfoot>
      <tr>
        <td><b>Total</b></td>
        <td class="col-opt"></td>
        <td class="col-opt"></td>
        <td class="num" id="foot-valor">${din(totalValorUsd)}</td>
        <td class="num col-opt" id="foot-coste">${din(totalCosteUsd)}</td>
        <td class="num">
          <span id="foot-pl" class="${claseSigno(totalPlUsd)}">${fmtDineroSigno(totalPlUsd / factor)}</span><br>
          <span class="small ${claseSigno(totalPct)}" id="foot-pct">${fmtPorcentaje(totalPct)}</span>
        </td>
        <td colspan="6"></td>
      </tr>
    </tfoot>
  </table>
  </div>`;

  const panelCerradas = cerradas.length === 0 ? '' : `
<section class="panel">
  <h2>Posiciones cerradas</h2>
  <p class="muted small">Monedas totalmente vendidas. El beneficio FIFO obtenido queda registrado.</p>
  <div class="chips">
    ${cerradas.map(m => {
      const r = realizadoDe(m.id);
      const pct = r.pct !== null ? ' (' + fmtPorcentaje(r.pct) + ')' : '';
      return `<a class="chip" href="#/moneda/${m.id}"><b>${e(m.symbol)}</b><span class="${claseSigno(r.beneficio)}">${fmtDineroSigno(r.beneficio)}${pct} realizado</span></a>`;
    }).join('')}
  </div>
</section>`;

  const panelMercado = mercado.length === 0 ? '' : `
<section class="panel">
  <h2>Mercado</h2>
  <p class="muted small">Monedas disponibles para empezar a operar en esta cartera. ¿No está la tuya? <a href="#/monedas">Añádela en Monedas</a>.
    Para cargar muchos movimientos a la vez, <a href="#/wallets">importa un CSV</a>.</p>
  <form class="ir-moneda" id="form-mercado">
    <select name="id" required>
      <option value="">— Elige una moneda —</option>
      ${mercado.map(m => `<option value="${m.id}">${e(m.symbol + ' · ' + m.nombre)}</option>`).join('')}
    </select>
    <button class="btn btn-primary" type="submit">Gestionar</button>
  </form>
</section>`;

  const periodo = periodoGuardado();
  const panelEvolucion = filas.length === 0 && cerradas.length === 0 ? '' : `
<section class="panel">
  <div class="panel-head">
    <h2>Evolución de la cartera</h2>
    <div class="selector-periodo" id="selector-evolucion" role="group" aria-label="Periodo del gráfico">
      ${(['1S', '1M', '6M', '1A', 'TODO'] as PeriodoCartera[]).map(p => `<button type="button" class="tab${p === periodo ? ' active' : ''}"
        data-periodo="${p}" aria-pressed="${p === periodo}">${p === 'TODO' ? 'Todo' : p}</button>`).join('')}
    </div>
  </div>
  <div id="grafico-evolucion"><div class="esqueleto esqueleto-grafico" aria-label="Cargando gráfico"></div></div>
  <p class="muted small">Valor diario de la cartera (cierre de Binance de cada día, hoy al precio actual) frente a dos
    referencias. Aportado neto: lo pagado en compras menos lo cobrado en ventas, con comisiones. Coste (FIFO): el coste de lo que sigue en cartera con sus comisiones, valorado al cambio del día de cada compra
    (criterio de Hacienda). Ambas usan el cambio de la fecha de cada operación, así que no se mueven con el tipo de cambio diario.</p>
</section>`;

  const preciosIniciales: Precios = {};
  for (const [id, usdt] of Object.entries(info.preciosUsdt)) {
    preciosIniciales[id] = usdt !== null ? usdt / factor : null;
  }

  return {
    titulo: todas ? 'Todas las carteras' : 'Mi cartera',
    subtitulo: todas
      ? 'Vista agregada: posiciones y estadísticas de todas las carteras (para añadir operaciones, elige una cartera concreta en el selector)'
      : 'Valoración en tiempo real según precios de Binance',
    html: tarjetas + panelEvolucion
      + `<section class="panel"><div class="panel-head"><h2>Monedas</h2>${filas.length ? `
      <input type="search" id="buscar-moneda" class="buscador-tabla" placeholder="Filtrar por símbolo o nombre…"
        aria-label="Filtrar monedas de la cartera" autocomplete="off">` : ''}</div>${tabla}</section>`
      + (filas.length ? '<p id="sin-coincidencias" class="muted" hidden>Ninguna moneda coincide con el filtro.</p>' : '')
      + panelCerradas + panelMercado,
    montar(raiz) {
      const aviso = document.getElementById('aviso-stale');
      if (aviso) aviso.hidden = !info.stale;
      marcarActualizado(info.actualizado);
      aplicarPrecios(raiz, preciosIniciales);

      // ---- Ordenación por columnas ----
      const tbody = raiz.querySelector<HTMLElement>('#tabla-monedas tbody');
      const ths = [...raiz.querySelectorAll<HTMLTableCellElement>('#tabla-monedas th[data-ord]')];
      let orden: { clave: string; desc: boolean } = { clave: 'valor', desc: true };

      const valorClave = (tr: HTMLElement, clave: string): number | string => {
        const num = (v: string | undefined) => (v === undefined || v === '' ? NaN : parseFloat(v));
        switch (clave) {
          case 'sym': return (tr.dataset.sym ?? '').toLowerCase();
          case 'qty': return num(tr.dataset.qty);
          case 'precio': return num(tr.querySelector<HTMLElement>('.js-precio')?.dataset.valor);
          case 'valor': return num(tr.dataset.valor);
          case 'coste': return num(tr.dataset.coste);
          case 'pl': return num(tr.dataset.pl);
          case 'pct': return num(tr.dataset.pct);
          case 'realizado': return num(tr.dataset.realizado);
          default: { // rentabilidades r1d/r1s/r1m/r1a → periodo dia/semana/mes/anio
            const periodo = { r1d: 'dia', r1s: 'semana', r1m: 'mes', r1a: 'anio' }[clave] ?? clave;
            const td = tr.querySelector<HTMLElement>(`.js-renta[data-periodo="${periodo}"]`);
            const v = num(td?.dataset.r);
            return Number.isNaN(v) ? -Infinity : v;
          }
        }
      };

      const ordenar = () => {
        if (!tbody) return;
        const mul = orden.desc ? -1 : 1;
        const filasTabla = [...tbody.querySelectorAll<HTMLElement>('tr.fila-moneda')];
        filasTabla.sort((a, b) => {
          const va = valorClave(a, orden.clave);
          const vb = valorClave(b, orden.clave);
          if (typeof va === 'string' || typeof vb === 'string') {
            return mul * String(va).localeCompare(String(vb), 'es');
          }
          return mul * ((Number.isNaN(va) ? -Infinity : va) - (Number.isNaN(vb) ? -Infinity : vb));
        });
        for (const f of filasTabla) tbody.append(f); // mover los nodos los reordena
        ths.forEach(th => {
          const activa = th.dataset.ord === orden.clave;
          th.classList.toggle('ord-activa', activa);
          th.classList.toggle('ord-asc', activa && !orden.desc);
          if (activa) th.setAttribute('aria-sort', orden.desc ? 'descending' : 'ascending');
          else th.removeAttribute('aria-sort');
        });
      };

      ths.forEach(th => {
        th.addEventListener('click', () => {
          const clave = th.dataset.ord ?? '';
          if (orden.clave === clave) orden.desc = !orden.desc;
          else orden = { clave, desc: true };
          ordenar();
        });
        th.addEventListener('keydown', ev => {
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            th.click();
          }
        });
      });
      ordenar(); // pinta el indicador de la columna por defecto (valor ↓)

      // ---- Filtro rápido por símbolo o nombre ----
      const buscador = raiz.querySelector<HTMLInputElement>('#buscar-moneda');
      const sinCoincidencias = raiz.querySelector<HTMLElement>('#sin-coincidencias');
      const tfoot = raiz.querySelector<HTMLElement>('#tabla-monedas tfoot');
      const aplicarFiltro = () => {
        if (!buscador || !tbody) return;
        const texto = buscador.value.trim().toLowerCase();
        let visibles = 0;
        tbody.querySelectorAll<HTMLElement>('tr.fila-moneda').forEach(tr => {
          const coincide = texto === ''
            || (tr.dataset.sym ?? '').toLowerCase().includes(texto)
            || (tr.dataset.nombre ?? '').toLowerCase().includes(texto);
          tr.hidden = !coincide;
          if (coincide) visibles++;
        });
        // el pie suma TODAS las filas: se oculta mientras se filtra
        if (tfoot) tfoot.hidden = texto !== '';
        if (sinCoincidencias) sinCoincidencias.hidden = texto === '' || visibles > 0;
      };
      buscador?.addEventListener('input', aplicarFiltro);

      raiz.querySelectorAll<HTMLElement>('tr.fila-moneda[data-coin]').forEach(tr => {
        const destino = 'moneda/' + tr.dataset.coin;
        tr.addEventListener('click', ev => {
          if ((ev.target as HTMLElement).closest('a, button, select, input, label')) return;
          ir(destino);
        });
        tr.addEventListener('keydown', ev => {
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            ir(destino);
          }
        });
      });

      raiz.querySelector('#ir-mercado')?.addEventListener('click', () => {
        const sel = raiz.querySelector<HTMLSelectElement>('#form-mercado select');
        sel?.closest('section')?.scrollIntoView({ behavior: 'smooth' });
        sel?.focus({ preventScroll: true });
      });

      raiz.querySelector<HTMLFormElement>('#form-mercado')?.addEventListener('submit', ev => {
        ev.preventDefault();
        const id = new FormData(ev.target as HTMLFormElement).get('id');
        if (id) ir('moneda/' + id);
      });

      const pararEvolucion = iniciarEvolucion(raiz);
      const pararPrecios = iniciarRefrescoPrecios(raiz);
      const pararGrafico = montarEvolucionCartera(raiz, cartera.id, periodo);
      return () => {
        pararEvolucion();
        pararPrecios();
        pararGrafico();
      };
    },
  };
}
