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
// Todo vive en la base local (equipo.db, ver db.js): nada sale de la máquina salvo las lecturas
// de órdenes y publicaciones, y la escritura confirmada del stock.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { db, enTransaccion, motivoSinDB } from './db.js';
import { MeliClient, listarCuentas } from './meli.js';
import { normalizarSku, skuDeItem, skuDeOrden } from './cerebro.js';

export const PALABRA = 'STOCK';
export const MARGEN_CURSOR_MS = 2 * 86400000; // relee 2 días antes del último barrido: el libro evita los dobles
const PAGINAS_MAX = 40; // 2000 órdenes por cuenta y barrido
const ESTADOS_ESCRIBIBLES = new Set(['active', 'paused']);

export class InventarioError extends Error {}

function base() {
  const c = db();
  if (!c) throw new InventarioError('El inventario necesita la base local: ' + (motivoSinDB() || 'no está disponible'));
  return c;
}
const esKit = (sku) => /^KIT-/.test(sku);
function skuValido(x, que = 'SKU') {
  const k = normalizarSku(x);
  if (!k) throw new InventarioError(`Falta un ${que} válido.`);
  return k;
}
function entero(n, que, { minimo } = {}) {
  if (typeof n !== 'number' || !Number.isInteger(n)) throw new InventarioError(`${que} tiene que ser un número entero.`);
  if (minimo != null && n < minimo) throw new InventarioError(`${que} no puede ser menor que ${minimo}.`);
  return n;
}

// ───────────────────────────── Lectura ─────────────────────────────
const unidad = (c, sku) => c.prepare('SELECT * FROM inv_unidades WHERE sku = ?').get(sku) || null;
const componentes = (c, kit) => c.prepare('SELECT componente AS sku, cantidad FROM inv_kits WHERE kit = ? ORDER BY componente').all(kit);
const vinculado = (c, sku) => !!c.prepare('SELECT 1 FROM inv_vinculos WHERE sku = ?').get(sku);

/** Partes de un SKU vendido: las de su kit, o él mismo ×1. */
function partes(c, sku) {
  const cs = componentes(c, sku);
  return cs.length ? cs.map((x) => [x.sku, x.cantidad]) : [[sku, 1]];
}

/** Disponible de un SKU (unidad o kit). null mientras alguna unidad esté apagada: nunca adivinamos stock. */
export function disponible(sku, c = base()) {
  const k = normalizarSku(sku); if (!k) return null;
  const ps = partes(c, k);
  let min = Infinity;
  for (const [s, cant] of ps) {
    const u = unidad(c, s);
    if (!u || !u.activa) return null;
    min = Math.min(min, Math.floor(Math.max(0, u.stock) / cant));
  }
  return Number.isFinite(min) ? min : null;
}

/** Qué le falta a un SKU para tener disponible (unidades sin conteo). */
function faltantes(c, sku) {
  return partes(c, sku).filter(([s]) => !unidad(c, s)?.activa).map(([s]) => s);
}

export function resumen() {
  const c = base();
  const unidades = c.prepare('SELECT * FROM inv_unidades ORDER BY sku').all().map((u) => ({ ...u, activa: !!u.activa, vinculado: vinculado(c, u.sku) }));
  const kits = c.prepare('SELECT DISTINCT kit FROM inv_kits ORDER BY kit').all().map(({ kit }) => ({
    sku: kit, componentes: componentes(c, kit), disponible: disponible(kit, c), faltan: faltantes(c, kit), vinculado: vinculado(c, kit),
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
function mover(c, sku, delta, tipo, { ref = null, detalle = null, t = Date.now() } = {}) {
  const r = c.prepare('INSERT OR IGNORE INTO inv_movimientos (t, sku, delta, tipo, ref, detalle) VALUES (?, ?, ?, ?, ?, ?)')
    .run(t, sku, delta, tipo, ref, detalle ? JSON.stringify(detalle) : null);
  if (!r.changes) return false;
  c.prepare('UPDATE inv_unidades SET stock = stock + ?, actualizado = ? WHERE sku = ?').run(delta, Date.now(), sku);
  const stock = c.prepare('SELECT stock FROM inv_unidades WHERE sku = ?').get(sku).stock;
  c.prepare('UPDATE inv_movimientos SET stock = ? WHERE id = ?').run(stock, r.lastInsertRowid);
  return true;
}

// ───────────────────────────── Altas, conteos y ajustes ─────────────────────────────
/** Conteo: fija el stock real. El primero activa la unidad; desde ese momento cuentan las ventas. */
export function contar(sku, cantidad, { nombre } = {}) {
  const c = base();
  const k = skuValido(sku);
  if (esKit(k)) throw new InventarioError(`${k} es un kit: no se cuenta, se arma con sus componentes. Contá cada componente.`);
  entero(cantidad, 'El conteo', { minimo: 0 });
  return enTransaccion(c, () => {
    const u = unidad(c, k), ahora = Date.now();
    const activar = !u || !u.activa;
    if (!u) c.prepare('INSERT INTO inv_unidades (sku, nombre, stock, activa, desde, actualizado) VALUES (?, ?, 0, 1, ?, ?)').run(k, nombre ?? null, ahora, ahora);
    else c.prepare('UPDATE inv_unidades SET activa = 1, desde = CASE WHEN activa = 1 THEN desde ELSE ? END, nombre = COALESCE(?, nombre), stock = CASE WHEN activa = 1 THEN stock ELSE 0 END WHERE sku = ?').run(ahora, nombre ?? null, k);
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
export function definirKit(sku, lista) {
  const c = base();
  const k = skuValido(sku, 'SKU de kit');
  if (!esKit(k)) throw new InventarioError(`Los kits se llaman KIT-…: ${k} no lo es.`);
  const porSku = new Map();
  for (const x of lista || []) {
    const s = skuValido(x?.sku, 'SKU de componente');
    if (esKit(s)) throw new InventarioError(`${s} es un kit: un kit se arma con componentes, no con otros kits.`);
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

/** Prende o apaga el vínculo con ML de un SKU (unidad o kit). */
export function vincular(sku, activo = true) {
  const c = base();
  const k = skuValido(sku);
  if (!activo) return c.prepare('DELETE FROM inv_vinculos WHERE sku = ?').run(k).changes > 0;
  if (!unidad(c, k) && !componentes(c, k).length) throw new InventarioError(`${k} no está en el inventario: contalo (o definí el kit) antes de vincularlo.`);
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
  for (const it of o.order_items || []) {
    let sku = skuDeOrden(it);
    const itemId = it?.item?.id;
    if (!sku && itemId) { // la orden no trajo el SKU: lo sacamos de la publicación (una vez por barrido)
      if (!skuDeItemId.has(itemId)) { let s = null; try { s = skuDeItem(await cli.get(`/items/${itemId}`)); } catch {} skuDeItemId.set(itemId, s); }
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
        const sufijo = `${uid}:${o.id}:${sku}:${comp}`;
        const detalle = { cuenta: uid, orden: o.id, sku_vendido: sku, cantidad: q, por_kit: por };
        if (estado === 'paid') {
          if (mover(c, comp, -q * por, 'venta', { ref: 'venta:' + sufijo, detalle, t: creada })) res.descontadas++;
        } else {
          const venta = c.prepare('SELECT delta FROM inv_movimientos WHERE ref = ?').get('venta:' + sufijo);
          if (venta && mover(c, comp, -venta.delta, 'cancelacion', { ref: 'cancelacion:' + sufijo, detalle })) res.devueltas++;
        }
      }
    }
  });
  return res;
}

// ───────────────────────────── Vínculo con ML: vista previa y escritura ─────────────────────────────
async function publicacionesDeSku(sku, cuentas, clienteDe) {
  const out = [], errores = [];
  for (const t of cuentas) {
    const uid = String(t.user_id), cli = clienteDe(uid);
    let ids = [];
    try { ids = (await cli.get(`/users/${uid}/items/search`, { seller_sku: sku, limit: 100 })).results || []; }
    catch (e) { errores.push(`${t.nickname || uid}: ${e.message}`); continue; }
    for (const id of ids) {
      if (out.some((x) => x.item_id === id)) continue;
      let b; try { b = await cli.get(`/items/${id}`); } catch (e) { errores.push(`${id}: ${e.message}`); continue; }
      if (skuDeItem(b) !== sku) continue; // la búsqueda de ML es amplia: confirmamos el SKU exacto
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
    if (disp == null) { plan.apagados.push({ sku: k, motivo: `falta el conteo de ${faltantes(c, k).join(', ')}` }); continue; }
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
  const c = base();
  const respaldo = guardarRespaldo(plan.cambios);
  const anotar = c.prepare('INSERT INTO inv_escrituras (t, cuenta, item_id, sku, antes, despues, leido, estado, error, respaldo) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const resultados = [];
  for (const x of plan.cambios) {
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
  return { plan, respaldo, resultados };
}

/** Últimas escrituras de stock en ML (para auditar). */
export function escrituras(limite = 20) {
  return base().prepare('SELECT * FROM inv_escrituras ORDER BY id DESC LIMIT ?').all(Math.min(Math.max(1, limite | 0), 500));
}
