// src/inventario.js — stock propio por componentes y kits, con vínculo opcional a MercadoLibre.
//
// Reglas (las del diseño aprobado del PF2, Módulo 2):
// 1. La unidad es un producto suelto o un componente. Un kit (SKU KIT-…) se define por sus
//    componentes y cantidades; su disponible es cuántos se pueden armar con ese stock.
// 2. Todo arranca apagado: una unidad se activa con un conteo inicial. Desde ahí, las ventas
//    pagadas de las cuentas conectadas la descuentan y las canceladas devuelven. Cada orden se
//    descuenta una sola vez: el libro de movimientos tiene una referencia única por
//    cuenta + orden + SKU vendido + unidad.
// 3. El vínculo con ML es por SKU y opcional. La vista previa muestra el stock a escribir en
//    cada publicación de las dos cuentas con ese SKU; la escritura pide confirmar=true, la
//    palabra STOCK y la huella de la vista previa, guarda un respaldo local antes y verifica
//    leyendo de nuevo cada publicación. Las publicaciones con variantes se informan y no se tocan.
//
// 4. Dropshipping: es el modo de todo lo que no se marcó como stock físico. No limita el disponible
//    de un kit y nunca se escribe en ML. Contar una unidad, o cargarle una compra con stock
//    físico (src/compras.js), la pasa a físico.
// 5. Automático (opcional por SKU, se prende con la palabra STOCK): cuando se vende en una cuenta,
//    baja el stock en las demás publicaciones. Solo baja: subir siempre pide la vista previa.
// 6. El SKU se compara en su forma canónica (sin NUV-, COMBO- = KIT-): así las dos cuentas comparten.
//
// Todo vive en la base local (equipo.db, ver db.js): nada sale de la máquina salvo las lecturas
// de órdenes y publicaciones, y la escritura confirmada del stock.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { db, enTransaccion, motivoSinDB } from './db.js';
import { MeliClient, listarCuentas } from './meli.js';
import { normalizarSku, skuDeItem, skuDeOrden } from './cerebro.js';
import { skuCanonico } from './importar_pf2.js';

export const PALABRA = 'STOCK';
export const MARGEN_CURSOR_MS = 2 * 86400000; // relee 2 días antes del último barrido: el libro evita los dobles
const PAGINAS_MAX = 40; // 2000 órdenes por cuenta y barrido
const ESTADOS_ESCRIBIBLES = new Set(['active', 'paused']);

export class InventarioError extends Error {}

export function base() {
  const c = db();
  if (!c) throw new InventarioError('El inventario necesita la base local: ' + (motivoSinDB() || 'no está disponible'));
  return c;
}
const esKit = (sku) => /^KIT-/.test(sku);
const canonico = (x) => (x ? skuCanonico(x).sku : null);
export function skuValido(x, que = 'SKU') {
  const k = canonico(normalizarSku(x));
  if (!k) throw new InventarioError(`Falta un ${que} válido.`);
  return k;
}
export function entero(n, que, { minimo } = {}) {
  if (typeof n !== 'number' || !Number.isInteger(n)) throw new InventarioError(`${que} tiene que ser un número entero.`);
  if (minimo != null && n < minimo) throw new InventarioError(`${que} no puede ser menor que ${minimo}.`);
  return n;
}

// ───────────────────────────── Lectura ─────────────────────────────
export const unidad = (c, sku) => c.prepare('SELECT * FROM inv_unidades WHERE sku = ?').get(sku) || null;
export const componentes = (c, kit) => c.prepare('SELECT componente AS sku, cantidad FROM inv_kits WHERE kit = ? ORDER BY componente').all(kit);
const vinculado = (c, sku) => !!c.prepare('SELECT 1 FROM inv_vinculos WHERE sku = ?').get(sku);

/** 'fisico' o 'dropshipping'. Lo que nunca se marcó es dropshipping. */
export function modoDe(c, sku) {
  const u = unidad(c, sku);
  return u?.modo ?? (u && (u.activa || u.desde) ? 'fisico' : 'dropshipping');
}

const automatico = (c, sku) => !!c.prepare('SELECT 1 FROM inv_vinculos WHERE sku = ? AND auto = 1').get(sku);

/** Partes de un SKU vendido: las de su kit, o él mismo ×1. */
function partes(c, sku) {
  const cs = componentes(c, sku);
  return cs.length ? cs.map((x) => [x.sku, x.cantidad]) : [[sku, 1]];
}

/**
 * Disponible de un SKU (unidad o kit). Lo dropshipping no limita. null si todo es dropshipping
 * (no hay stock propio que mostrar) o si a algo físico le falta el conteo: nunca adivinamos stock.
 */
export function disponible(sku, c = base()) {
  const k = canonico(normalizarSku(sku)); if (!k) return null;
  const ps = partes(c, k);
  let min = Infinity;
  for (const [s, cant] of ps) {
    if (modoDe(c, s) === 'dropshipping') continue;
    const u = unidad(c, s);
    if (!u || !u.activa) return null;
    min = Math.min(min, Math.floor(Math.max(0, u.stock) / cant));
  }
  return Number.isFinite(min) ? min : null;
}

/** Qué le falta a un SKU para tener disponible (unidades físicas sin conteo). */
function faltantes(c, sku) {
  return partes(c, sku).filter(([s]) => modoDe(c, s) === 'fisico' && !unidad(c, s)?.activa).map(([s]) => s);
}

export function resumen() {
  const c = base();
  const unidades = c.prepare('SELECT * FROM inv_unidades ORDER BY sku').all().map((u) => ({ ...u, activa: !!u.activa, modo: modoDe(c, u.sku), vinculado: vinculado(c, u.sku), auto: automatico(c, u.sku) }));
  const kits = c.prepare('SELECT DISTINCT kit FROM inv_kits ORDER BY kit').all().map(({ kit }) => ({
    sku: kit, componentes: componentes(c, kit).map((x) => ({ ...x, modo: modoDe(c, x.sku) })), disponible: disponible(kit, c), faltan: faltantes(c, kit), vinculado: vinculado(c, kit), auto: automatico(c, kit),
  }));
  return { unidades, kits };
}

export function movimientos(sku, limite = 30) {
  const c = base();
  const k = skuValido(sku);
  return c.prepare('SELECT * FROM inv_movimientos WHERE sku = ? ORDER BY id DESC LIMIT ?').all(k, Math.min(Math.max(1, limite | 0), 500))
    .map((m) => ({ ...m, detalle: m.detalle ? JSON.parse(m.detalle) : null }));
}

// ───────────────────────────── Movimientos (el libro) ─────────────────────────────
/** Mueve stock y lo anota. Con ref, una sola vez: si ya estaba, no hace nada y devuelve false. */
export function mover(c, sku, delta, tipo, { ref = null, detalle = null, t = Date.now() } = {}) {
  const r = c.prepare('INSERT OR IGNORE INTO inv_movimientos (t, sku, delta, tipo, ref, detalle) VALUES (?, ?, ?, ?, ?, ?)')
    .run(t, sku, delta, tipo, ref, detalle ? JSON.stringify(detalle) : null);
  if (!r.changes) return false;
  c.prepare('UPDATE inv_unidades SET stock = stock + ?, actualizado = ? WHERE sku = ?').run(delta, Date.now(), sku);
  const stock = c.prepare('SELECT stock FROM inv_unidades WHERE sku = ?').get(sku).stock;
  c.prepare('UPDATE inv_movimientos SET stock = ? WHERE id = ?').run(stock, r.lastInsertRowid);
  return true;
}

// ───────────────────────────── Altas, conteos y ajustes ─────────────────────────────
/** Deja una unidad activa y en modo físico, arrancando en 0 si no lo estaba. Devuelve true si la prendió. */
export function encender(c, k, nombre = null) {
  const u = unidad(c, k), ahora = Date.now();
  if (!u) c.prepare("INSERT INTO inv_unidades (sku, nombre, stock, activa, desde, actualizado, modo) VALUES (?, ?, 0, 1, ?, ?, 'fisico')").run(k, nombre, ahora, ahora);
  else c.prepare("UPDATE inv_unidades SET activa = 1, modo = 'fisico', desde = CASE WHEN activa = 1 THEN desde ELSE ? END, nombre = COALESCE(?, nombre), stock = CASE WHEN activa = 1 THEN stock ELSE 0 END WHERE sku = ?").run(ahora, nombre, k);
  return !u?.activa;
}

/** Marca una unidad como stock físico o dropshipping. A dropshipping deja de descontar ventas; el historial queda. */
export function fijarModo(sku, modo) {
  const c = base(), k = skuValido(sku);
  if (!['fisico', 'dropshipping'].includes(modo)) throw new InventarioError('El modo es fisico o dropshipping.');
  const cs = componentes(c, k);
  if (cs.length || esKit(k)) throw new InventarioError(`${k} es un kit: el modo va en sus componentes${cs.length ? ` (${cs.map((x) => x.sku).join(', ')})` : ''}.`);
  const antes = modoDe(c, k);
  if (modo === 'dropshipping' && unidad(c, k)?.activa) apagar(k);
  c.prepare('INSERT INTO inv_unidades (sku, stock, activa, actualizado, modo) VALUES (?, 0, 0, ?, ?) ON CONFLICT(sku) DO UPDATE SET modo = excluded.modo, actualizado = excluded.actualizado').run(k, Date.now(), modo);
  return { sku: k, antes, modo, activa: !!unidad(c, k).activa };
}

/** Conteo: fija el stock real. El primero activa la unidad; desde ese momento cuentan las ventas. */
export function contar(sku, cantidad, { nombre } = {}) {
  const c = base();
  const k = skuValido(sku);
  if (esKit(k)) throw new InventarioError(`${k} es un kit: no se cuenta, se arma con sus componentes. Contá cada componente.`);
  if (componentes(c, k).length) throw new InventarioError(`${k} es un pack: contá sus componentes (${componentes(c, k).map((x) => x.sku).join(', ')}).`);
  entero(cantidad, 'El conteo', { minimo: 0 });
  return enTransaccion(c, () => {
    const u = unidad(c, k);
    const activar = !u || !u.activa;
    encender(c, k, nombre ?? null);
    const antes = activar ? 0 : u.stock;
    mover(c, k, cantidad - antes, activar ? 'conteo_inicial' : 'conteo', { detalle: { antes: activar ? null : antes, contado: cantidad } });
    return { sku: k, stock: cantidad, activada: activar, antes: activar ? null : antes };
  });
}

/** Ingreso o egreso manual (compra, rotura, regalo…). Solo sobre unidades activas. */
export function ajustar(sku, delta, motivo) {
  const c = base();
  const k = skuValido(sku);
  entero(delta, 'El ajuste');
  if (!delta) throw new InventarioError('El ajuste no puede ser 0.');
  const u = unidad(c, k);
  if (!u?.activa) throw new InventarioError(`${k} está apagado: activalo primero con un conteo (accion=contar).`);
  return enTransaccion(c, () => {
    mover(c, k, delta, 'ajuste', { detalle: { motivo: motivo ? String(motivo).slice(0, 200) : null } });
    return { sku: k, stock: unidad(c, k).stock };
  });
}

/** Apaga una unidad: deja de descontar ventas y sus kits quedan sin disponible. El historial queda. */
export function apagar(sku) {
  const c = base();
  const k = skuValido(sku);
  const u = unidad(c, k);
  if (!u?.activa) return false;
  enTransaccion(c, () => {
    c.prepare('UPDATE inv_unidades SET activa = 0, actualizado = ? WHERE sku = ?').run(Date.now(), k);
    c.prepare('INSERT INTO inv_movimientos (t, sku, delta, stock, tipo, detalle) VALUES (?, ?, 0, ?, ?, NULL)').run(Date.now(), k, u.stock, 'apagada');
  });
  return true;
}

/** Define (o redefine) un kit. Sin componentes, lo borra. */
export function definirKit(sku, lista, { pack = false } = {}) {
  const c = base();
  const k = skuValido(sku, 'SKU de kit');
  if (!esKit(k) && !pack) throw new InventarioError(`Los kits se llaman KIT-…: ${k} no lo es. Si es un pack (X2, X3…) usá accion=pack.`);
  if (lista?.length && unidad(c, k)?.activa) throw new InventarioError(`${k} ya tiene stock contado como producto suelto: pasalo a dropshipping antes de armarlo con componentes.`);
  const porSku = new Map();
  for (const x of lista || []) {
    const s = skuValido(x?.sku, 'SKU de componente');
    if (esKit(s)) throw new InventarioError(`${s} es un kit: un kit se arma con componentes, no con otros kits.`);
    if (s !== k && componentes(c, s).length) throw new InventarioError(`${s} también se arma con componentes: usá esos componentes.`);
    if (s === k) throw new InventarioError('Un kit no puede contenerse a sí mismo.');
    porSku.set(s, (porSku.get(s) || 0) + entero(x?.cantidad ?? 1, `La cantidad de ${s}`, { minimo: 1 }));
  }
  enTransaccion(c, () => {
    c.prepare('DELETE FROM inv_kits WHERE kit = ?').run(k);
    const ins = c.prepare('INSERT INTO inv_kits (kit, componente, cantidad) VALUES (?, ?, ?)');
    for (const [s, n] of porSku) ins.run(k, s, n);
    if (!porSku.size) c.prepare('DELETE FROM inv_vinculos WHERE sku = ?').run(k);
  });
  return { sku: k, componentes: [...porSku].map(([s, n]) => ({ sku: s, cantidad: n })), disponible: disponible(k, c), faltan: faltantes(c, k) };
}

/** Carga los kits que todavía no estén definidos (los del PF2). Los ya definidos no se tocan. */
export function importarKits(lista, { confirmar = false } = {}) {
  const c = base(), nuevos = [], estaban = [], salteados = [];
  const armados = new Set(lista.map((k) => k.sku));
  for (const k of lista) {
    if (componentes(c, k.sku).length) estaban.push(k);
    else if (unidad(c, k.sku)?.activa) salteados.push({ ...k, motivo: 'ya tiene stock contado como producto suelto' });
    else if (k.componentes.some((x) => !x.sku || !Number.isInteger(x.cantidad) || x.cantidad < 1 || armados.has(x.sku))) salteados.push({ ...k, motivo: 'tiene un componente inválido' });
    else nuevos.push(k);
  }
  if (confirmar && nuevos.length) enTransaccion(c, () => {
    const ins = c.prepare('INSERT INTO inv_kits (kit, componente, cantidad) VALUES (?, ?, ?) ON CONFLICT(kit, componente) DO UPDATE SET cantidad = cantidad + excluded.cantidad');
    const nom = c.prepare('INSERT INTO inv_unidades (sku, nombre, stock, activa, actualizado) VALUES (?, ?, 0, 0, ?) ON CONFLICT(sku) DO UPDATE SET nombre = COALESCE(nombre, excluded.nombre)');
    for (const k of nuevos) for (const x of k.componentes) { ins.run(k.sku, x.sku, x.cantidad); nom.run(x.sku, x.nombre, Date.now()); }
  });
  return { nuevos, estaban, salteados };
}

/** Ata una publicación a un SKU (para las que no lo tienen cargado o tienen otro). sku null la suelta. */
export async function vincularPublicacion(itemId, sku, { cuentas = listarCuentas(), clienteDe = clientePorDefecto } = {}) {
  const c = base(), id = String(itemId || '').trim().toUpperCase();
  if (!/^M[A-Z]{2}\d+$/.test(id)) throw new InventarioError('item_id inválido: tiene que ser como MLA123456789.');
  if (sku == null) return c.prepare('DELETE FROM inv_publicaciones WHERE item_id = ?').run(id).changes > 0;
  const k = skuValido(sku);
  for (const t of cuentas) {
    let b; try { b = await clienteDe(String(t.user_id)).get(`/items/${id}`); } catch { continue; }
    if (String(b.seller_id) !== String(t.user_id)) continue;
    c.prepare('INSERT INTO inv_publicaciones (item_id, sku, cuenta, t) VALUES (?, ?, ?, ?) ON CONFLICT(item_id) DO UPDATE SET sku = excluded.sku, cuenta = excluded.cuenta, t = excluded.t').run(id, k, String(t.user_id), Date.now());
    return { item_id: id, sku: k, titulo: b.title || '', nickname: t.nickname || String(t.user_id) };
  }
  throw new InventarioError(`${id} no es una publicación de las cuentas conectadas.`);
}

/** Prende o apaga el vínculo con ML de un SKU (unidad o kit). */
export function vincular(sku, activo = true) {
  const c = base();
  const k = skuValido(sku);
  if (!activo) return c.prepare('DELETE FROM inv_vinculos WHERE sku = ?').run(k).changes > 0;
  if (!unidad(c, k) && !componentes(c, k).length) throw new InventarioError(`${k} no está en el inventario: contalo (o definí el kit) antes de vincularlo.`);
  if (partes(c, k).every(([s]) => modoDe(c, s) === 'dropshipping')) throw new InventarioError(`${k} es dropshipping: no tiene stock propio para compartir. Pasalo a físico con un conteo o una compra${componentes(c, k).length ? ' de alguno de sus componentes' : ''}.`);
  c.prepare('INSERT INTO inv_vinculos (sku, t) VALUES (?, ?) ON CONFLICT(sku) DO NOTHING').run(k, Date.now());
  return true;
}

// ───────────────────────────── Ventas de ML → stock ─────────────────────────────
const clientePorDefecto = (uid) => new MeliClient({ userId: String(uid) });
const fecha = (x) => { const n = Date.parse(x); return Number.isFinite(n) ? n : null; };

/**
 * Lee las órdenes de todas las cuentas conectadas y descuenta (o devuelve) el stock.
 * Idempotente: puede correr las veces que quieras, desde Claude o desde el servicio 24/7.
 */
export async function sincronizarVentas({ cuentas = listarCuentas(), clienteDe = clientePorDefecto } = {}) {
  const c = base();
  const activas = new Map(c.prepare('SELECT sku, desde FROM inv_unidades WHERE activa = 1').all().map((u) => [u.sku, u.desde]));
  const out = { cuentas: [], descontadas: 0, devueltas: 0, ordenes: 0, sinSku: 0, errores: [] };
  if (!activas.size) return { ...out, nada: 'No hay unidades activas: activá alguna con un conteo (accion=contar).' };
  if (!cuentas.length) return { ...out, nada: 'No hay cuentas de MercadoLibre conectadas.' };
  const desde = Math.min(...activas.values());
  for (const cuenta of cuentas) {
    const uid = String(cuenta.user_id), cli = clienteDe(uid);
    const claveCursor = 'inv_cursor:' + uid;
    const cursor = Number(c.prepare('SELECT valor FROM meta WHERE clave = ?').get(claveCursor)?.valor || 0);
    const inicio = Date.now();
    const skuDeItemId = new Map();
    const r = { cuenta: uid, nickname: cuenta.nickname, ordenes: 0, descontadas: 0, devueltas: 0 };
    try {
      let offset = 0, completa = false;
      for (let p = 0; p < PAGINAS_MAX; p++) {
        const pag = await cli.get('/orders/search', {
          seller: uid, sort: 'date_asc', limit: 50, offset,
          'order.date_created.from': new Date(desde).toISOString(),
          ...(cursor ? { 'order.last_updated.from': new Date(Math.max(desde, cursor - MARGEN_CURSOR_MS)).toISOString() } : {}),
        });
        const lote = pag.results || [];
        for (const o of lote) {
          const res = await aplicarOrden(c, uid, o, { activas, cli, skuDeItemId });
          r.ordenes++; r.descontadas += res.descontadas; r.devueltas += res.devueltas; out.sinSku += res.sinSku;
        }
        offset += lote.length;
        if (!lote.length || offset >= (pag.paging?.total ?? 0)) { completa = true; break; }
      }
      // El cursor solo avanza si leímos todo: si quedó a medias, el próximo barrido arranca desde el mismo lugar
      if (completa) c.prepare('INSERT INTO meta (clave, valor) VALUES (?, ?) ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor').run(claveCursor, String(inicio));
      else r.aviso = `Hay más de ${PAGINAS_MAX * 50} órdenes para leer: corré sincronizar de nuevo para seguir.`;
    } catch (e) {
      out.errores.push(`${cuenta.nickname || uid}: ${e.message}`);
    }
    out.cuentas.push(r); out.ordenes += r.ordenes; out.descontadas += r.descontadas; out.devueltas += r.devueltas;
  }
  return out;
}

async function aplicarOrden(c, uid, o, { activas, cli, skuDeItemId }) {
  const res = { descontadas: 0, devueltas: 0, sinSku: 0 };
  const estado = o.status;
  if (estado !== 'paid' && estado !== 'cancelled') return res; // pendientes de pago, etc.: todavía no mueven stock
  const creada = fecha(o.date_created);
  const porSku = new Map();
  const prefijo = `${uid}:${o.id}:`;
  // Lo que esta orden ya descontó. Una vez anotada no se le agregan descuentos, aunque después cambie el SKU
  // de la publicación o la composición del kit; y al cancelarse se devuelve exactamente eso.
  const anotadas = c.prepare('SELECT ref, sku, delta FROM inv_movimientos WHERE ref >= ? AND ref < ?').all('venta:' + prefijo, 'venta:' + prefijo.slice(0, -1) + ';');
  if (estado === 'cancelled') {
    if (anotadas.length) enTransaccion(c, () => {
      for (const v of anotadas) if (mover(c, v.sku, -v.delta, 'cancelacion', { ref: v.ref.replace(/^venta:/, 'cancelacion:'), detalle: { cuenta: uid, orden: o.id, motivo: `se canceló la orden ${o.id}` } })) res.devueltas++;
    });
    return res;
  }
  if (anotadas.length) return res;
  for (const it of o.order_items || []) {
    const itemId = it?.item?.id;
    let sku = (itemId && c.prepare('SELECT sku FROM inv_publicaciones WHERE item_id = ?').get(String(itemId))?.sku) || canonico(skuDeOrden(it));
    if (!sku && itemId) { // la orden no trajo el SKU: lo sacamos de la publicación (una vez por barrido)
      if (!skuDeItemId.has(itemId)) { let s = null; try { s = canonico(skuDeItem(await cli.get(`/items/${itemId}`))); } catch {} skuDeItemId.set(itemId, s); }
      sku = skuDeItemId.get(itemId);
    }
    if (!sku) { res.sinSku++; continue; }
    const q = Number(it.quantity) || 0;
    if (q > 0) porSku.set(sku, (porSku.get(sku) || 0) + q);
  }
  if (!porSku.size) return res;
  enTransaccion(c, () => {
    for (const [sku, q] of porSku) {
      for (const [comp, por] of partes(c, sku)) {
        const desde = activas.get(comp);
        if (desde == null || creada == null || creada < desde) continue; // unidad apagada o venta anterior al conteo
        const sufijo = `${prefijo}${sku}:${comp}`;
        const detalle = { cuenta: uid, orden: o.id, sku_vendido: sku, cantidad: q, por_kit: por };
        if (mover(c, comp, -q * por, 'venta', { ref: 'venta:' + sufijo, detalle, t: creada })) res.descontadas++;
      }
    }
  });
  return res;
}

// ───────────────────────────── Vínculo con ML: vista previa y escritura ─────────────────────────────
async function publicacionesDeSku(sku, cuentas, clienteDe) {
  const out = [], errores = [];
  const aMano = new Map(base().prepare('SELECT item_id, sku, cuenta FROM inv_publicaciones').all().map((x) => [x.item_id, x]));
  const formas = [sku, 'NUV-' + sku, ...(esKit(sku) ? ['COMBO-' + sku.slice(4), 'NUV-COMBO-' + sku.slice(4)] : [])]; // como puede estar escrito en cada cuenta
  for (const t of cuentas) {
    const uid = String(t.user_id), cli = clienteDe(uid);
    let ids;
    try { ids = new Set((await Promise.all(formas.map((f) => cli.get(`/users/${uid}/items/search`, { seller_sku: f, limit: 100 })))).flatMap((r) => r.results || [])); }
    catch (e) { errores.push(`${t.nickname || uid}: ${e.message}`); continue; }
    for (const x of aMano.values()) if (x.sku === sku && x.cuenta === uid) ids.add(x.item_id);
    for (const id of ids) {
      if (out.some((x) => x.item_id === id)) continue;
      let b; try { b = await cli.get(`/items/${id}`); } catch (e) { errores.push(`${id}: ${e.message}`); continue; }
      if ((aMano.get(id)?.sku ?? canonico(skuDeItem(b))) !== sku) continue; // la búsqueda de ML es amplia: confirmamos el SKU exacto
      if (b.seller_id != null && String(b.seller_id) !== uid) continue;
      out.push({ cuenta: uid, nickname: t.nickname || uid, item_id: id, titulo: b.title || '', estado: b.status, stock: b.available_quantity ?? null, variantes: (b.variations || []).length });
    }
  }
  return { publicaciones: out, errores };
}

/** Qué stock se escribiría en cada publicación vinculada. No toca nada. */
export async function planStock({ sku, cuentas = listarCuentas(), clienteDe = clientePorDefecto } = {}) {
  const c = base();
  const skus = sku ? [skuValido(sku)] : c.prepare('SELECT sku FROM inv_vinculos ORDER BY sku').all().map((x) => x.sku);
  const plan = { cambios: [], iguales: [], afuera: [], apagados: [], sinPublicaciones: [], errores: [] };
  for (const k of skus) {
    if (!vinculado(c, k)) { plan.apagados.push({ sku: k, motivo: 'no está vinculado con ML (accion=vincular)' }); continue; }
    const disp = disponible(k, c);
    if (disp == null) { const f = faltantes(c, k); plan.apagados.push({ sku: k, motivo: f.length ? `falta el conteo de ${f.join(', ')}` : 'es dropshipping: su stock en ML no se toca' }); continue; }
    const { publicaciones, errores } = await publicacionesDeSku(k, cuentas, clienteDe);
    plan.errores.push(...errores);
    if (!publicaciones.length) { plan.sinPublicaciones.push(k); continue; }
    for (const p of publicaciones) {
      const fila = { sku: k, cuenta: p.cuenta, nickname: p.nickname, item_id: p.item_id, titulo: p.titulo, estado: p.estado, antes: p.stock, despues: disp };
      if (p.variantes) plan.afuera.push({ ...fila, motivo: `tiene ${p.variantes} variante(s): por ahora el stock se ajusta a mano en ML` });
      else if (!ESTADOS_ESCRIBIBLES.has(p.estado)) plan.afuera.push({ ...fila, motivo: `está ${p.estado}` });
      else if (p.stock === disp) plan.iguales.push(fila);
      else plan.cambios.push(fila);
    }
  }
  plan.huella = huellaDe(plan.cambios);
  return plan;
}

export function huellaDe(cambios) {
  const clave = cambios.map((x) => [x.cuenta, x.item_id, x.antes, x.despues]).sort((a, b) => String(a[1]).localeCompare(String(b[1])));
  return crypto.createHash('sha256').update(JSON.stringify(clave)).digest('hex').slice(0, 12);
}

function guardarRespaldo(cambios) {
  const dir = path.join(process.env.MELI_CONFIG_DIR || path.join(os.homedir(), '.meli-sellers-mcp'), 'respaldos');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const archivo = path.join(dir, `stock-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(archivo, JSON.stringify({ t: Date.now(), cambios: cambios.map(({ cuenta, item_id, sku, antes, despues }) => ({ cuenta, item_id, sku, stock_anterior: antes, stock_nuevo: despues })) }, null, 2), { mode: 0o600 });
  return archivo;
}

/**
 * Escribe en ML el stock de la vista previa. Solo con confirmar=true, la palabra STOCK y la huella
 * de esa vista previa (si algo cambió desde entonces, no escribe y pide mirarla de nuevo).
 */
export async function escribirStock({ sku, confirmar, palabra, huella, cuentas = listarCuentas(), clienteDe = clientePorDefecto } = {}) {
  if (confirmar !== true || String(palabra || '').trim().toUpperCase() !== PALABRA) throw new InventarioError(`Para escribir en MercadoLibre hace falta confirmar=true y la palabra ${PALABRA}.`);
  if (!huella) throw new InventarioError('Falta la huella de la vista previa: pedila con accion=vista_previa y pasala tal cual.');
  const plan = await planStock({ sku, cuentas, clienteDe });
  if (plan.huella !== String(huella).trim()) throw new InventarioError(`El stock o las publicaciones cambiaron desde la vista previa (huella ${plan.huella}, recibí ${huella}). Mirala de nuevo antes de escribir.`);
  if (!plan.cambios.length) return { plan, respaldo: null, resultados: [] };
  return { plan, ...(await aplicarCambios(plan.cambios, clienteDe)) };
}

async function aplicarCambios(cambios, clienteDe) {
  const c = base();
  const respaldo = guardarRespaldo(cambios);
  const anotar = c.prepare('INSERT INTO inv_escrituras (t, cuenta, item_id, sku, antes, despues, leido, estado, error, respaldo) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const resultados = [];
  for (const x of cambios) {
    const cli = clienteDe(x.cuenta);
    const r = { ...x, leido: null, estado: 'fallida', error: null };
    try {
      const fresca = await cli.get(`/items/${x.item_id}`);
      if (fresca.seller_id != null && String(fresca.seller_id) !== String(x.cuenta)) throw new Error('la publicación no es de esa cuenta');
      if ((fresca.variations || []).length) throw new Error('ahora tiene variantes');
      if (fresca.available_quantity !== x.antes) throw new Error(`en ML cambió de ${x.antes} a ${fresca.available_quantity} desde la vista previa`);
      await cli.put(`/items/${x.item_id}`, { available_quantity: x.despues });
      const leida = await cli.get(`/items/${x.item_id}`);
      r.leido = leida.available_quantity ?? null;
      r.estado = r.leido === x.despues ? 'verificada' : 'sin_verificar';
      if (r.estado === 'sin_verificar') r.error = `ML devolvió ${r.leido} al releer`;
    } catch (e) { r.error = String(e.message || e).slice(0, 300); }
    anotar.run(Date.now(), x.cuenta, x.item_id, x.sku, x.antes, x.despues, r.leido, r.estado, r.error, respaldo);
    resultados.push(r);
  }
  return { respaldo, resultados };
}

// ───────────────────────────── Automático: si se vende en un lado, baja en el otro ─────────────────────────────
/** Prende o apaga la baja automática de un SKU ya vinculado. Prenderla es escribir en ML: pide la palabra STOCK. */
export function fijarAutomatico(sku, activo, { palabra } = {}) {
  const c = base(), k = skuValido(sku);
  if (!activo) return c.prepare('UPDATE inv_vinculos SET auto = 0 WHERE sku = ? AND auto = 1').run(k).changes > 0;
  if (String(palabra || '').trim().toUpperCase() !== PALABRA) throw new InventarioError(`Para que el stock baje solo en MercadoLibre hace falta la palabra ${PALABRA}.`);
  if (!vinculado(c, k)) throw new InventarioError(`${k} no está vinculado con ML (accion=vincular).`);
  if (disponible(k, c) == null) throw new InventarioError(`${k} no tiene stock físico contado.`);
  return c.prepare('UPDATE inv_vinculos SET auto = 1 WHERE sku = ?').run(k).changes > 0;
}

const RECONTROL_MS = 30 * 60000; // aunque no haya ventas, cada tanto se controla que ML no muestre de más
/**
 * Sincroniza las ventas y BAJA el stock de las publicaciones en automático que muestran más de lo que hay.
 * Nunca sube: una venta todavía impaga, una compra o una cancelación se escriben con la vista previa.
 * Devuelve null si no hay nada en automático.
 */
export async function bajarAutomatico({ cuentas = listarCuentas(), clienteDe = clientePorDefecto, forzar = false } = {}) {
  if (process.env.ML_SOLO_LECTURA === '1') return null; // en modo solo lectura no se escribe nada en ML
  const c = base();
  const skus = c.prepare('SELECT sku FROM inv_vinculos WHERE auto = 1 ORDER BY sku').all().map((x) => x.sku);
  if (!skus.length) return null;
  const meta = (k) => c.prepare('SELECT valor FROM meta WHERE clave = ?').get(k)?.valor;
  const guardar = (k, v) => c.prepare('INSERT INTO meta (clave, valor) VALUES (?, ?) ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor').run(k, String(v));
  const ventas = await sincronizarVentas({ cuentas, clienteDe });
  const marca = (c.prepare('SELECT MAX(id) AS n FROM inv_movimientos').get().n || 0) + '|' + skus.join(',');
  if (!forzar && meta('inv_auto_marca') === marca && Date.now() - Number(meta('inv_auto_t') || 0) < RECONTROL_MS) return { ventas, resultados: [], errores: ventas.errores };
  const bajas = [], errores = [...ventas.errores];
  for (const sku of skus) {
    const p = await planStock({ sku, cuentas, clienteDe });
    errores.push(...p.errores);
    bajas.push(...p.cambios.filter((x) => x.antes != null && x.despues < x.antes));
  }
  const r = bajas.length ? await aplicarCambios(bajas, clienteDe) : { respaldo: null, resultados: [] };
  // Si algo falló no se guarda la marca: el próximo ciclo lo reintenta
  if (!errores.length && r.resultados.every((x) => x.estado === 'verificada')) { guardar('inv_auto_marca', marca); guardar('inv_auto_t', Date.now()); }
  return { ventas, ...r, errores };
}

/** Lo del ciclo automático que el vendedor tiene que ver, como alertas del equipo. */
export const alertasDeBajas = (r) => (r?.resultados || []).filter((x) => x.estado !== 'verificada' || x.despues === 0).map((x) => ({
  t: Date.now(), trabajador: 'stock', ref: x.item_id, nivel: 'alta', leida: false,
  texto: x.estado === 'verificada' ? `📦 ${x.sku} se quedó sin stock: ${x.item_id} (${x.nickname}) quedó en 0` : `⚠️ No pude bajar el stock de ${x.item_id} (${x.nickname}) de ${x.antes} a ${x.despues}: ${x.error}`,
}));

/** Últimas escrituras de stock en ML (para auditar). */
export function escrituras(limite = 20) {
  return base().prepare('SELECT * FROM inv_escrituras ORDER BY id DESC LIMIT ?').all(Math.min(Math.max(1, limite | 0), 500));
}
