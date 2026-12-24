/**
 * Gráfico de líneas en SVG (sin librerías): un eje Y, rejilla discreta,
 * leyenda, cruceta con tooltip (ratón, dedo y flechas del teclado) y tabla
 * alternativa. Se redibuja al cambiar el ancho del contenedor.
 */
import { fechaCorta } from '../core/fechas';

export interface SerieGrafico {
  nombre: string;
  color: string;
  valores: number[];
  discontinua?: boolean;
  /** Relleno suave bajo la línea. */
  area?: boolean;
}

export interface OpcionesGrafico {
  fechas: string[];
  series: SerieGrafico[];
  formato: (v: number) => string;
  /** Etiquetas del eje Y (por defecto importe abreviado: 12,5k). */
  formatoEje?: (v: number) => string;
  /** Filas extra del tooltip calculadas a partir del índice (p. ej. P/L). */
  extraTooltip?: (i: number) => { etiqueta: string; valor: string; clase?: string }[];
  etiqueta: string;
}

const ALTO = 240;
const M = { arriba: 12, derecha: 12, abajo: 26, izquierda: 64 };
const NS = 'http://www.w3.org/2000/svg';

/** Divisiones «redondas» del eje Y (1, 2, 2,5 o 5 × 10^n). */
function ticks(min: number, max: number, n = 4): number[] {
  if (max <= min) max = min + 1;
  const bruto = (max - min) / n;
  const pot = 10 ** Math.floor(Math.log10(bruto));
  const paso = [1, 2, 2.5, 5, 10].map(m => m * pot).find(p => p >= bruto) ?? bruto;
  const out: number[] = [];
  const primero = Math.floor(min / paso) * paso;
  const ultimo = Math.ceil(max / paso - 1e-9) * paso; // el último tick cubre el máximo
  for (let k = 0; primero + k * paso <= ultimo + paso * 1e-9; k++) out.push(primero + k * paso);
  return out;
}

/** Importe abreviado para el eje: 12,5k · 1,2M. */
function corto(v: number): string {
  const a = Math.abs(v);
  if (a >= 1e6) return (v / 1e6).toLocaleString('es-ES', { maximumFractionDigits: 1 }) + 'M';
  if (a >= 1e4) return (v / 1e3).toLocaleString('es-ES', { maximumFractionDigits: 0 }) + 'k';
  if (a >= 1e3) return (v / 1e3).toLocaleString('es-ES', { maximumFractionDigits: 1 }) + 'k';
  return v.toLocaleString('es-ES', { maximumFractionDigits: a < 10 ? 2 : 0 });
}

function el<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  return n;
}

/** Series ocultadas desde la leyenda: se recuerdan al cambiar de periodo (el gráfico se vuelve a montar). */
const ocultas = new Set<string>();

/** Monta el gráfico en `caja` y devuelve la función de limpieza. */
export function montarGrafico(caja: HTMLElement, o: OpcionesGrafico): () => void {
  caja.classList.add('grafico');
  caja.replaceChildren();

  // Leyenda (siempre, con ≥ 2 series): la clave imita la marca (línea o discontinua)
  const leyenda = document.createElement('div');
  leyenda.className = 'grafico-leyenda';
  const visibles = () => {
    const v = o.series.filter(s => !ocultas.has(s.nombre));
    return v.length ? v : o.series;
  };
  for (const s of o.series) {
    // Con varias series, cada entrada es un botón que la quita o la muestra
    const item = document.createElement(o.series.length > 1 ? 'button' : 'span');
    if (item instanceof HTMLButtonElement) {
      item.type = 'button';
      item.setAttribute('aria-pressed', String(!ocultas.has(s.nombre)));
      item.addEventListener('click', () => {
        if (ocultas.has(s.nombre)) ocultas.delete(s.nombre);
        else if (visibles().length > 1) ocultas.add(s.nombre); // siempre queda al menos una
        item.setAttribute('aria-pressed', String(!ocultas.has(s.nombre)));
        dibujar();
      });
    }
    const clave = document.createElement('span');
    clave.className = 'grafico-clave' + (s.discontinua ? ' discontinua' : '');
    clave.style.borderColor = s.color;
    item.append(clave, document.createTextNode(s.nombre));
    leyenda.append(item);
  }

  const lienzo = document.createElement('div');
  lienzo.className = 'grafico-lienzo';
  lienzo.tabIndex = 0;
  lienzo.setAttribute('role', 'img');
  lienzo.setAttribute('aria-label', o.etiqueta + '. Usa las flechas para recorrer los valores.');
  const tip = document.createElement('div');
  tip.className = 'grafico-tip';
  tip.hidden = true;
  lienzo.append(tip);

  // Tabla alternativa (accesible sin ratón)
  const tabla = document.createElement('details');
  tabla.className = 'grafico-tabla';
  const resumen = document.createElement('summary');
  resumen.textContent = 'Ver los datos en una tabla';
  tabla.append(resumen);
  tabla.addEventListener('toggle', () => {
    if (!tabla.open || tabla.querySelector('table')) return;
    const t = document.createElement('table');
    t.className = 'tabla';
    const cab = t.createTHead().insertRow();
    for (const h of ['Fecha', ...o.series.map(s => s.nombre)]) {
      const th = document.createElement('th');
      th.textContent = h;
      if (h !== 'Fecha') th.className = 'num';
      cab.append(th);
    }
    const cuerpo = t.createTBody();
    for (let i = o.fechas.length - 1; i >= 0; i--) {
      const fila = cuerpo.insertRow();
      fila.insertCell().textContent = fechaCorta(o.fechas[i]);
      for (const s of o.series) {
        const c = fila.insertCell();
        c.className = 'num';
        c.textContent = o.formato(s.valores[i]);
      }
    }
    const envoltura = document.createElement('div');
    envoltura.className = 'table-wrap';
    envoltura.append(t);
    tabla.append(envoltura);
  });

  caja.append(leyenda, lienzo, tabla);

  let svg: SVGSVGElement | null = null;
  let actual = -1;
  let xDe: (i: number) => number = () => 0;
  let cruceta: SVGLineElement | null = null;
  let puntos: SVGCircleElement[] = [];
  const n = o.fechas.length;

  const dibujar = () => {
    const ancho = Math.max(280, Math.round(lienzo.clientWidth || 600));
    const w = ancho - M.izquierda - M.derecha;
    const h = ALTO - M.arriba - M.abajo;
    const series = visibles();
    const todos = series.flatMap(s => s.valores);
    let min = Math.min(...todos);
    let max = Math.max(...todos);
    const holgura = (max - min) * 0.08 || Math.abs(max) * 0.05 || 1;
    min = min >= 0 ? Math.max(0, min - holgura) : min - holgura; // solo series negativas bajan de 0
    max += holgura;
    const ys = ticks(min, max);
    min = ys[0];
    max = ys[ys.length - 1];
    xDe = i => M.izquierda + (n <= 1 ? w / 2 : (i / (n - 1)) * w);
    const yDe = (v: number) => M.arriba + h - ((v - min) / (max - min || 1)) * h;

    const nuevo = el('svg', { viewBox: `0 0 ${ancho} ${ALTO}`, width: ancho, height: ALTO, 'aria-hidden': 'true' });
    // Rejilla y eje Y
    for (const v of ys) {
      const y = yDe(v);
      nuevo.append(el('line', { x1: M.izquierda, x2: ancho - M.derecha, y1: y, y2: y, class: 'grafico-rejilla' }));
      const t = el('text', { x: M.izquierda - 8, y: y + 4, 'text-anchor': 'end', class: 'grafico-eje' });
      t.textContent = (o.formatoEje ?? corto)(v);
      nuevo.append(t);
    }
    // Eje X: hasta 5 fechas repartidas (sin solaparse)
    const nEtiq = Math.min(n, Math.max(2, Math.floor(w / 110)));
    for (let k = 0; k < nEtiq; k++) {
      const i = nEtiq === 1 ? 0 : Math.round((k / (nEtiq - 1)) * (n - 1));
      const t = el('text', {
        x: xDe(i), y: ALTO - 6, class: 'grafico-eje',
        'text-anchor': k === 0 ? 'start' : k === nEtiq - 1 ? 'end' : 'middle',
      });
      t.textContent = fechaCorta(o.fechas[i]);
      nuevo.append(t);
    }
    // Series
    for (const s of series) {
      const d = s.valores.map((v, i) => (i ? 'L' : 'M') + xDe(i).toFixed(1) + ' ' + yDe(v).toFixed(1)).join(' ');
      if (s.area && n > 1) {
        nuevo.append(el('path', {
          d: d + ` L${xDe(n - 1).toFixed(1)} ${yDe(min)} L${xDe(0).toFixed(1)} ${yDe(min)} Z`,
          fill: s.color, 'fill-opacity': 0.1, stroke: 'none',
        }));
      }
      nuevo.append(el('path', {
        d, fill: 'none', stroke: s.color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round',
        ...(s.discontinua ? { 'stroke-dasharray': '6 4' } : {}),
      }));
    }
    cruceta = el('line', { y1: M.arriba, y2: M.arriba + h, class: 'grafico-cruceta', visibility: 'hidden' });
    nuevo.append(cruceta);
    puntos = series.map(s => {
      const c = el('circle', { r: 4.5, fill: s.color, stroke: 'var(--panel)', 'stroke-width': 2, visibility: 'hidden' });
      nuevo.append(c);
      return c;
    });
    // Guarda la posición Y de cada punto para el marcador
    puntos.forEach((c, k) => (c.dataset.ys = series[k].valores.map(v => yDe(v).toFixed(1)).join(',')));

    if (svg) svg.replaceWith(nuevo);
    else lienzo.prepend(nuevo);
    svg = nuevo;
    if (actual >= 0) mostrar(actual);
  };

  const mostrar = (i: number) => {
    if (!svg || n === 0) return;
    actual = Math.max(0, Math.min(n - 1, i));
    const x = xDe(actual);
    cruceta!.setAttribute('x1', String(x));
    cruceta!.setAttribute('x2', String(x));
    cruceta!.setAttribute('visibility', 'visible');
    puntos.forEach(c => {
      c.setAttribute('cx', String(x));
      c.setAttribute('cy', c.dataset.ys!.split(',')[actual]);
      c.setAttribute('visibility', 'visible');
    });

    // Tooltip: el valor manda, el nombre acompaña; clave de línea con el color de la serie
    tip.replaceChildren();
    const f = document.createElement('div');
    f.className = 'grafico-tip-fecha';
    f.textContent = fechaCorta(o.fechas[actual]);
    tip.append(f);
    const fila = (valor: string, etiqueta: string, color?: string, clase?: string) => {
      const r = document.createElement('div');
      r.className = 'grafico-tip-fila';
      const k = document.createElement('span');
      k.className = 'grafico-clave corta';
      if (color) k.style.borderColor = color;
      else k.style.visibility = 'hidden';
      const b = document.createElement('b');
      b.textContent = valor;
      if (clase) b.className = clase;
      const s = document.createElement('span');
      s.className = 'muted';
      s.textContent = etiqueta;
      r.append(k, b, s);
      tip.append(r);
    };
    for (const s of visibles()) fila(o.formato(s.valores[actual]), s.nombre, s.color);
    for (const x of o.extraTooltip?.(actual) ?? []) fila(x.valor, x.etiqueta, undefined, x.clase);
    tip.hidden = false;
    const izq = x + 12 + tip.offsetWidth > lienzo.clientWidth ? x - 12 - tip.offsetWidth : x + 12;
    tip.style.left = Math.max(0, izq) + 'px';
  };

  const ocultar = () => {
    actual = -1;
    tip.hidden = true;
    cruceta?.setAttribute('visibility', 'hidden');
    puntos.forEach(c => c.setAttribute('visibility', 'hidden'));
  };

  // La cruceta busca la X más cercana: no hace falta apuntar a la línea
  const indiceEn = (clientX: number) => {
    const r = lienzo.getBoundingClientRect();
    const escala = svg ? svg.viewBox.baseVal.width / r.width : 1;
    const x = (clientX - r.left) * escala;
    const w = (svg?.viewBox.baseVal.width ?? r.width) - M.izquierda - M.derecha;
    return n <= 1 ? 0 : Math.round(((x - M.izquierda) / w) * (n - 1));
  };
  lienzo.addEventListener('pointermove', ev => mostrar(indiceEn(ev.clientX)));
  lienzo.addEventListener('pointerdown', ev => mostrar(indiceEn(ev.clientX)));
  lienzo.addEventListener('pointerleave', ev => {
    if (ev.pointerType === 'mouse') ocultar();
  });
  lienzo.addEventListener('keydown', ev => {
    if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') {
      mostrar((actual < 0 ? n - 1 : actual) + (ev.key === 'ArrowLeft' ? -1 : 1));
      ev.preventDefault();
    } else if (ev.key === 'Home' || ev.key === 'End') {
      mostrar(ev.key === 'Home' ? 0 : n - 1);
      ev.preventDefault();
    } else if (ev.key === 'Escape') {
      ocultar();
    }
  });
  lienzo.addEventListener('focus', () => mostrar(n - 1));
  lienzo.addEventListener('blur', ocultar);

  dibujar();
  const obs = new ResizeObserver(() => {
    if (svg && Math.abs(svg.viewBox.baseVal.width - Math.max(280, Math.round(lienzo.clientWidth))) > 2) dibujar();
  });
  obs.observe(lienzo);
  return () => obs.disconnect();
}
