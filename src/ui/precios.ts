/**
 * Precios en vivo (refresco cada 30 s), composición de la cartera (donut)
 * y evolución por periodos. Port de la parte correspondiente de app.js.
 */
import { refrescarPrecios } from '../core/binance';
import { evolucionMoneda, type Evolucion, type Periodo } from '../core/evolucion';
import { estado } from '../core/estado';
import { factorDisplay, prepararCambios } from '../core/preferencias';
import { claseSigno, e, fmtDinero, fmtDineroSigno, fmtPorcentaje, fmtPrecio, numberFormat, redondear } from '../core/formato';

const pctTxt = (n: number) => (n > 0 ? '+' : '') + numberFormat(n, 2) + ' %';

function setCls(el: Element, n: number): void {
  el.classList.remove('pos', 'neg', 'zero');
  el.classList.add(claseSigno(n));
}

const reduceMovimiento = typeof window.matchMedia === 'function'
  && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Parpadeo breve verde/rojo en una celda cuyo valor ha cambiado. */
function parpadear(el: HTMLElement, sube: boolean): void {
  if (reduceMovimiento) return;
  el.classList.remove('flash-up', 'flash-down');
  void el.offsetWidth; // fuerza reflow para reiniciar la animación si ya estaba
  el.classList.add(sube ? 'flash-up' : 'flash-down');
}

/** Anima un total hacia su nueva cifra (cuenta rápida, ~450 ms). */
function contarHasta(el: HTMLElement, nuevo: number): void {
  const antes = el.dataset.num !== undefined ? parseFloat(el.dataset.num) : nuevo;
  el.dataset.num = String(nuevo);
  if (reduceMovimiento || !Number.isFinite(antes) || antes === nuevo) {
    el.textContent = fmtDinero(nuevo);
    return;
  }
  const t0 = performance.now();
  const DUR = 450;
  const paso = (t: number) => {
    const k = Math.min(1, (t - t0) / DUR);
    const v = antes + (nuevo - antes) * (1 - (1 - k) ** 3); // easeOutCubic
    el.textContent = fmtDinero(v);
    if (k < 1) requestAnimationFrame(paso);
    else el.textContent = fmtDinero(nuevo);
  };
  requestAnimationFrame(paso);
}

function setTexto(raiz: ParentNode, id: string, txt: string, n?: number): void {
  const el = raiz.querySelector('#' + id);
  if (el) {
    el.textContent = txt;
    if (n !== undefined) setCls(el, n);
  }
}

/** Precios ya convertidos a la moneda de visualización: { coinId: precio }. */
export type Precios = Record<string, number | null>;

/** Recalcula valor, P/L y % de las filas/tarjetas con data-coin. */
export function aplicarPrecios(raiz: HTMLElement, precios: Precios): void {
  let totalValor = 0;
  let totalCoste = 0;
  let n = 0;

  raiz.querySelectorAll<HTMLElement>('[data-coin][data-qty]').forEach(f => {
    const p = precios[f.dataset.coin ?? ''];
    if (p === null || p === undefined) return;
    const qty = parseFloat(f.dataset.qty ?? '0');
    const coste = parseFloat(f.dataset.coste ?? '0');
    const valor = qty * p;
    const pl = valor - coste;
    const pct = coste > 1e-8 ? (pl / coste) * 100 : 0;
    totalValor += valor;
    totalCoste += coste;
    n++;

    // valores numéricos en la fila: los usa la ordenación de la tabla
    f.dataset.valor = String(valor);
    f.dataset.pl = String(pl);
    f.dataset.pct = String(pct);

    const elPrecio = f.querySelector<HTMLElement>('.js-precio');
    if (elPrecio) {
      const antes = elPrecio.dataset.valor;
      elPrecio.textContent = fmtPrecio(p);
      elPrecio.dataset.valor = String(p);
      if (antes !== undefined && Number(antes) !== p) parpadear(elPrecio, p > Number(antes));
    }
    const elValor = f.querySelector('.js-valor');
    if (elValor) elValor.textContent = fmtDinero(valor);
    const elPl = f.querySelector('.js-pl');
    if (elPl) { elPl.textContent = fmtDineroSigno(pl); setCls(elPl, pl); }
    const elPct = f.querySelector('.js-pct');
    if (elPct) {
      elPct.textContent = elPct.classList.contains('js-pct-paren') ? '(' + fmtPorcentaje(pct) + ')' : fmtPorcentaje(pct);
      setCls(elPct, pct);
    }
  });

  if (n > 0 && raiz.querySelector('#total-valor')) {
    const plTotal = totalValor - totalCoste;
    const pctTotal = totalCoste > 1e-8 ? (plTotal / totalCoste) * 100 : 0;
    const elTotal = raiz.querySelector<HTMLElement>('#total-valor');
    if (elTotal) contarHasta(elTotal, totalValor);
    setTexto(raiz, 'foot-valor', fmtDinero(totalValor));
    setTexto(raiz, 'total-coste', fmtDinero(totalCoste));
    setTexto(raiz, 'foot-coste', fmtDinero(totalCoste));
    setTexto(raiz, 'total-pl', fmtDineroSigno(plTotal), plTotal);
    setTexto(raiz, 'foot-pl', fmtDineroSigno(plTotal), plTotal);
    setTexto(raiz, 'total-pct', fmtPorcentaje(pctTotal) + ' s/ inversión', pctTotal);
    setTexto(raiz, 'foot-pct', fmtPorcentaje(pctTotal), pctTotal);
  }
  pintarComposicion(raiz, precios);
}

/** Pide precios nuevos y los aplica; actualiza el aviso de caché. */
export async function actualizarPrecios(raiz: HTMLElement): Promise<void> {
  const aviso = document.getElementById('aviso-stale');
  try {
    const r = await refrescarPrecios();
    await prepararCambios([]);
    const f = factorDisplay();
    const precios: Precios = {};
    for (const [id, usdt] of Object.entries(r.preciosUsdt)) {
      precios[id] = usdt !== null ? redondear(usdt / f, 8) : null;
    }
    if (aviso) aviso.hidden = !r.stale;
    marcarActualizado(r.actualizado);
    aplicarPrecios(raiz, precios);
  } catch {
    if (aviso) aviso.hidden = false;
  }
}

export function marcarActualizado(actualizado: string | null): void {
  const estado = document.getElementById('estado-precios');
  if (estado && actualizado) {
    estado.innerHTML = '<span class="txt-largo">Precios: </span>' + e(actualizado.slice(11, 19));
    estado.title = 'Precios actualizados a las ' + actualizado.slice(11, 19);
  }
}

/** Refresco periódico; devuelve la función que lo detiene. */
export function iniciarRefrescoPrecios(raiz: HTMLElement, cadaMs = 30000): () => void {
  const t = window.setInterval(() => void actualizarPrecios(raiz), cadaMs);
  return () => window.clearInterval(t);
}

/* ---------------- Composición (donut) ---------------- */

const PALETA = ['#4f8cff', '#f7931a', '#2ecc71', '#e74c3c', '#9b59b6', '#f1c40f', '#1abc9c', '#e67e22', '#00bcd4', '#ff6b81'];

function pintarComposicion(raiz: HTMLElement, precios: Precios): void {
  const svg = raiz.querySelector('#donut-composicion');
  const leyenda = raiz.querySelector('#donut-leyenda');
  if (!svg || !leyenda) return;

  const filas: { symbol: string; valor: number }[] = [];
  let total = 0;
  raiz.querySelectorAll<HTMLElement>('tr.fila-moneda[data-coin]').forEach(tr => {
    const p = precios[tr.dataset.coin ?? ''];
    const qty = parseFloat(tr.dataset.qty ?? '0');
    if (!(qty > 0) || p === null || p === undefined) return;
    total += qty * p;
    filas.push({ symbol: tr.querySelector('.coin-sym')?.textContent ?? '', valor: qty * p });
  });

  if (total <= 0) {
    svg.innerHTML = '';
    leyenda.innerHTML = '<li class="muted small">Sin valoración disponible todavía.</li>';
    return;
  }
  filas.sort((a, b) => b.valor - a.valor);
  if (filas.length > 8) {
    const resto = filas.splice(7).reduce((s, f) => s + f.valor, 0);
    filas.push({ symbol: 'Otros', valor: resto });
  }

  const R = 42;
  const C = 2 * Math.PI * R;
  let acum = 0;
  const segmentos: string[] = [];
  filas.forEach((f, i) => {
    const frac = f.valor / total;
    if (frac > 0.0001) {
      segmentos.push(`<circle cx="60" cy="60" r="${R}" fill="none" stroke="${PALETA[i % PALETA.length]}" stroke-width="15"
        stroke-dasharray="${(frac * C).toFixed(3)} ${(C - frac * C).toFixed(3)}" stroke-dashoffset="${(-acum * C).toFixed(3)}"
        transform="rotate(-90 60 60)"><title>${f.symbol}: ${(frac * 100).toFixed(1)} % · ${fmtDinero(f.valor)}</title></circle>`);
    }
    acum += frac;
  });
  svg.innerHTML = segmentos.join('')
    + `<text x="60" y="57" text-anchor="middle" class="donut-total">${fmtDinero(total)}</text>`
    + '<text x="60" y="71" text-anchor="middle" class="donut-sub">VALOR TOTAL</text>';
  leyenda.innerHTML = filas.map((f, i) =>
    `<li><span class="donut-punto" style="background:${PALETA[i % PALETA.length]}"></span><b>${f.symbol}</b>`
    + `<span class="muted small">${(f.valor / total * 100).toFixed(1)} %${estado.privado ? '' : ' · ' + fmtDinero(f.valor)}</span></li>`,
  ).join('');
}

/* ---------------- Evolución y rentabilidad por periodos ---------------- */

const PERIODOS: Record<Periodo, string> = { dia: '1D', semana: '1S', mes: '1M', anio: '1A' };

/** Descarga la evolución de cada moneda en cola y la pinta. Devuelve la función de cancelación. */
export function iniciarEvolucion(raiz: HTMLElement): () => void {
  const selector = raiz.querySelector('#selector-periodo');
  if (!selector) return () => undefined;

  let activo: Periodo = 'dia';
  let cancelado = false;
  const cache = new Map<string, Evolucion>();

  selector.querySelectorAll<HTMLButtonElement>('button[data-periodo]').forEach(btn => {
    btn.addEventListener('click', ev => {
      ev.stopPropagation();
      activo = btn.dataset.periodo as Periodo;
      selector.querySelectorAll('button[data-periodo]').forEach(b => {
        b.classList.toggle('active', b === btn);
        b.setAttribute('aria-pressed', String(b === btn));
      });
      raiz.querySelectorAll<HTMLElement>('.js-spark[data-coin]').forEach(td => {
        const d = cache.get(td.dataset.coin ?? '');
        if (d) pintarSpark(td, d, activo);
      });
    });
  });

  const ids = [...new Set([...raiz.querySelectorAll<HTMLElement>('.js-renta[data-coin]')].map(td => td.dataset.coin ?? ''))];
  void (async () => {
    for (const id of ids) {
      if (cancelado) return;
      let d: Evolucion;
      try {
        d = await evolucionMoneda(Number(id));
      } catch {
        d = { ok: false };
      }
      if (cancelado) return;
      cache.set(id, d);
      raiz.querySelectorAll<HTMLElement>(`.js-renta[data-coin="${id}"]`).forEach(td => {
        const v = d.ok && d.rentas ? d.rentas[td.dataset.periodo as Periodo] : null;
        const cls = v === null || v === undefined ? 'zero' : v > 0 ? 'pos' : v < 0 ? 'neg' : 'zero';
        const txt = v === null || v === undefined ? '—' : pctTxt(v);
        // valor numérico en data-r: lo usa la ordenación de la tabla
        if (v === null || v === undefined) delete td.dataset.r;
        else td.dataset.r = String(v);
        td.innerHTML = `<span class="renta ${cls}">${txt}</span>`;
      });
      const spark = raiz.querySelector<HTMLElement>(`.js-spark[data-coin="${id}"]`);
      if (spark) pintarSpark(spark, d, activo);
    }
  })();
  return () => { cancelado = true; };
}

function pintarSpark(td: HTMLElement, d: Evolucion, periodo: Periodo): void {
  if (!d.ok) { td.innerHTML = '<span class="muted small">—</span>'; return; }
  const pts = d.series?.[periodo] ?? [];
  if (pts.length < 2) { td.innerHTML = '<span class="muted small">sin datos</span>'; return; }

  const W = 150, H = 40, PAD = 3;
  const vals = pts.map(p => p[1]);
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const span = (max - min) || Math.abs(max) * 0.001 || 1;
  const paso = (W - 2 * PAD) / (pts.length - 1);
  const coords = pts.map((p, i) => (PAD + i * paso).toFixed(2) + ',' + (H - PAD - ((p[1] - min) / span) * (H - 2 * PAD)).toFixed(2));
  const color = vals[vals.length - 1] >= vals[0] ? 'var(--pos)' : 'var(--neg)'; // style: los atributos SVG no admiten var()
  const xFin = (PAD + (pts.length - 1) * paso).toFixed(2);
  const area = 'M' + coords[0] + ' L' + coords.join(' L') + ' L' + xFin + ',' + (H - PAD) + ' L' + PAD + ',' + (H - PAD) + ' Z';
  td.innerHTML = `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img">`
    + `<path d="${area}" style="fill:${color}" opacity="0.12"></path>`
    + `<polyline points="${coords.join(' ')}" fill="none" style="stroke:${color}" stroke-width="1.6"></polyline></svg>`;
  td.title = PERIODOS[periodo] + ' · mín ' + fmtPrecio(min) + ' · máx ' + fmtPrecio(max);
}
