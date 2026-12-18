// src/compras.js — compras de mercadería: qué se compró, a quién, a cuánto, y cuánto queda.
// Una compra de stock físico suma unidades al inventario (src/inventario.js) con un movimiento por
// SKU; una de dropshipping solo queda registrada. Anular una compra deshace ese movimiento: nada se borra.
// El costo por unidad se guarda de las dos formas que usa la casa (ver importar_pf2.js): lo pagado
// (monotributo) y sin el IVA recuperable (responsable inscripto).
import { enTransaccion } from './db.js';
import { costoUnitario } from './importar_pf2.js';
import { costoDeSku, fijarCostoDeSku } from './cerebro.js';
import { InventarioError, base, skuValido, entero, unidad, componentes, mover, encender } from './inventario.js';

export const COMPROBANTES = ['A', 'BC', 'NONE'];
const red = (n) => Math.round(n * 100) / 100;

function plata(n, que) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) throw new InventarioError(`${que} tiene que ser un número de 0 para arriba.`);
  return n;
}
function fechaDe(x) {
  if (!x) return Date.now();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(x).trim());
  const d = m && new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12);
  if (!d || d.getMonth() !== Number(m[2]) - 1 || d.getDate() !== Number(m[3])) throw new InventarioError('La fecha va como AAAA-MM-DD.');
  if (d.getTime() > Date.now() + 86400000) throw new InventarioError('La fecha de la compra no puede ser futura.');
  return d.getTime();
}

/**
 * Carga una compra de uno o varios productos.
 * @param {object} d { items: [{ sku, cantidad, costo_unitario | total, stock_fisico, nombre }], proveedor, fecha,
 *   comprobante, iva_incluido, iva_pct, otros_costos, nota, stock_fisico, actualizar_costo }
 */
export function cargarCompra(d) {
  const c = base();
  const lista = d.items?.length ? d.items : [{ sku: d.sku, cantidad: d.cantidad, costo_unitario: d.costo_unitario, total: d.total, nombre: d.nombre }];
  const comprobante = d.comprobante ?? null;
  if (comprobante && !COMPROBANTES.includes(comprobante)) throw new InventarioError('El comprobante es A, BC o NONE (sin factura).');
  if (comprobante === 'A' && typeof d.iva_incluido !== 'boolean') throw new InventarioError('¿El precio de la Factura A ya incluye el IVA? Pasá iva_incluido=true o false.');
  const iva = plata(d.iva_pct ?? 21, 'El IVA'), otros = plata(d.otros_costos ?? 0, 'Otros costos'), t = fechaDe(d.fecha);
  const factor = comprobante === 'A' && !d.iva_incluido ? 1 + iva / 100 : 1;
  const vistos = new Set();
  const items = lista.map((x) => {
    const sku = skuValido(x?.sku);
    if (vistos.has(sku)) throw new InventarioError(`${sku} está dos veces en la compra: juntalo en un solo renglón.`);
    vistos.add(sku);
    const cantidad = entero(x.cantidad, `La cantidad de ${sku}`, { minimo: 1 });
    if (x.costo_unitario == null && x.total == null) throw new InventarioError(`Falta el costo de ${sku}: pasá costo_unitario o total.`);
    const unitario = x.costo_unitario != null ? plata(x.costo_unitario, `El costo de ${sku}`) : plata(x.total, `El total de ${sku}`) / cantidad;
    if (x.costo_unitario != null && x.total != null && Math.abs(unitario * cantidad - plata(x.total, `El total de ${sku}`)) > Math.max(1, x.total * 0.01)) throw new InventarioError(`En ${sku} no cierra: ${cantidad} × ${unitario} no da ${x.total}.`);
    const fisico = x.stock_fisico ?? d.stock_fisico ?? (unidad(c, sku)?.activa ? true : null);
    if (fisico == null) throw new InventarioError(`¿${sku} queda como stock físico o es dropshipping? Pasá stock_fisico=true para sumarlo al stock, o false para solo registrar la compra.`);
    const cs = componentes(c, sku);
    if (fisico && (cs.length || /^KIT-/.test(sku))) throw new InventarioError(`${sku} es un kit: cargá la compra de sus componentes${cs.length ? ` (${cs.map((k) => k.sku).join(', ')})` : ''}.`);
    return { sku, cantidad, unitario, fisico, nombre: x.nombre ?? null, bruto: cantidad * unitario };
  });
  const bruto = items.reduce((s, x) => s + x.bruto, 0), unidades = items.reduce((s, x) => s + x.cantidad, 0);
  for (const x of items) {
    const parte = otros * (bruto ? x.bruto / bruto : x.cantidad / unidades) / x.cantidad; // flete y demás, según lo que pesa cada producto
    const entrada = { purchase_cost: x.unitario, invoice: comprobante, cost_includes_vat: d.iva_incluido === true, purchase_vat_percent: iva, other_costs: parte };
    x.costo = costoUnitario(entrada, { regimen: 'monotributo', sumarIvaCompra: true });
    x.costo_ri = comprobante ? costoUnitario(entrada, { regimen: 'responsable_inscripto' }) : null; // sin comprobante no se sabe
    x.costo_antes = costoDeSku(x.sku);
  }
  const total = red(bruto * factor + otros);
  const r = enTransaccion(c, () => {
    const firma = JSON.stringify(items.map((x) => [x.sku, x.cantidad, red(x.unitario)]).sort());
    const igual = c.prepare('SELECT id FROM inv_compras WHERE firma = ? AND total = ? AND anulada IS NULL AND creada > ? ORDER BY id DESC LIMIT 1').get(firma, total, Date.now() - 86400000);
    const id = Number(c.prepare('INSERT INTO inv_compras (t, creada, proveedor, comprobante, iva_incluido, iva_pct, otros, total, nota, firma) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(t, Date.now(), d.proveedor ? String(d.proveedor).slice(0, 120) : null, comprobante, d.iva_incluido == null ? null : d.iva_incluido ? 1 : 0, iva, otros, total, d.nota ? String(d.nota).slice(0, 300) : null, firma).lastInsertRowid);
    const ins = c.prepare('INSERT INTO inv_compra_items (compra, sku, cantidad, unitario, costo, costo_ri, fisico) VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (const x of items) {
      ins.run(id, x.sku, x.cantidad, x.unitario, x.costo, x.costo_ri, x.fisico ? 1 : 0);
      if (!x.fisico) continue;
      x.activada = encender(c, x.sku, x.nombre);
      mover(c, x.sku, x.cantidad, 'compra', { ref: `compra:${id}:${x.sku}`, detalle: { motivo: `compra #${id}${d.proveedor ? ` a ${String(d.proveedor).slice(0, 60)}` : ''}` } });
      x.stock = unidad(c, x.sku).stock;
    }
    return { id, igual: igual?.id ?? null };
  });
  if (d.actualizar_costo) for (const x of items) fijarCostoDeSku(x.sku, { costo: x.costo, costo_ri: x.costo_ri, de: 'compra' });
  return { ...r, t, proveedor: d.proveedor ?? null, comprobante, total, otros, unidades, items, costoActualizado: !!d.actualizar_costo, ivaAparte: factor > 1 };
}

/** Deshace una compra: saca del stock lo que había sumado. La compra queda anotada como anulada. */
export function anularCompra(id) {
  const c = base(), n = entero(id, 'El número de compra', { minimo: 1 });
  return enTransaccion(c, () => {
    const compra = c.prepare('SELECT * FROM inv_compras WHERE id = ?').get(n);
    if (!compra) throw new InventarioError(`No existe la compra #${n}.`);
    if (compra.anulada) throw new InventarioError(`La compra #${n} ya estaba anulada.`);
    c.prepare('UPDATE inv_compras SET anulada = ? WHERE id = ?').run(Date.now(), n);
    const items = c.prepare('SELECT * FROM inv_compra_items WHERE compra = ?').all(n);
    for (const x of items) {
      // Si después se recontó (o se apagó), ese número ya es el real: no se vuelve a restar
      const alta = c.prepare('SELECT id FROM inv_movimientos WHERE ref = ?').get(`compra:${n}:${x.sku}`);
      const recontado = alta && c.prepare("SELECT 1 FROM inv_movimientos WHERE sku = ? AND id > ? AND tipo IN ('conteo', 'conteo_inicial', 'apagada') LIMIT 1").get(x.sku, alta.id);
      x.devuelto = !!(alta && !recontado && unidad(c, x.sku)?.activa && mover(c, x.sku, -x.cantidad, 'compra_anulada', { ref: `anulada:${n}:${x.sku}`, detalle: { motivo: `se anuló la compra #${n}` } }));
      x.recontado = !!recontado; x.stock = unidad(c, x.sku)?.stock ?? null;
    }
    return { id: n, items };
  });
}

/** Compras vigentes de un SKU, de la más nueva a la más vieja, con lo que queda de cada una (sale primero lo más viejo). */
function lotes(c, sku) {
  const u = unidad(c, sku);
  let resto = u?.activa ? Math.max(0, u.stock) : 0;
  const filas = c.prepare('SELECT i.*, k.t FROM inv_compra_items i JOIN inv_compras k ON k.id = i.compra WHERE i.sku = ? AND i.fisico = 1 AND k.anulada IS NULL ORDER BY k.t DESC, k.id DESC').all(sku);
  for (const x of filas) { x.quedan = Math.min(x.cantidad, resto); resto -= x.quedan; }
  return { filas, sinCompra: resto };
}

/** Cuánta plata hay en stock de un SKU y a qué costo promedio. */
export function valorDe(sku) {
  const { filas, sinCompra } = lotes(base(), sku);
  const suelto = sinCompra ? costoDeSku(sku) : 0;
  const n = filas.reduce((s, x) => s + x.cantidad, 0);
  return { valor: suelto == null ? null : red(filas.reduce((s, x) => s + x.quedan * x.costo, 0) + sinCompra * suelto), promedio: n ? red(filas.reduce((s, x) => s + x.cantidad * x.costo, 0) / n) : null };
}

export function listarCompras({ sku, limite = 20 } = {}) {
  const c = base(), k = sku ? skuValido(sku) : null;
  const compras = c.prepare(`SELECT * FROM inv_compras ${k ? 'WHERE id IN (SELECT compra FROM inv_compra_items WHERE sku = ?)' : ''} ORDER BY t DESC, id DESC LIMIT ?`).all(...(k ? [k] : []), Math.min(Math.max(1, limite | 0), 200));
  const porSku = new Map();
  const quedan = (compra, s) => { if (!porSku.has(s)) porSku.set(s, new Map(lotes(c, s).filas.map((x) => [x.compra, x.quedan]))); return porSku.get(s).get(compra) ?? null; };
  for (const x of compras) x.items = c.prepare('SELECT * FROM inv_compra_items WHERE compra = ? ORDER BY id').all(x.id).map((i) => ({ ...i, quedan: i.fisico && !x.anulada ? quedan(x.id, i.sku) : null }));
  return compras;
}
