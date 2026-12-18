// src/importar_pf2.js — Trae los costos por SKU del Product Factory viejo (app Python) al cerebro.
// La base del PF2 se abre SIEMPRE en solo lectura, con una sola consulta por tabla y se cierra enseguida:
// nunca escribe, migra ni deja bloqueada esa base. Detalle del modelo en docs/importar-pf2.md.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { leerCerebro, guardarCerebro, normalizarSku, RUTA_CEREBRO } from './cerebro.js';

export const NOMBRE_DB = 'factory.sqlite3';
/** Dónde buscar la base: PF2_DB (archivo o carpeta) o, por defecto, ~/ProductFactory/factory-data. */
export const rutaPorDefecto = () => process.env.PF2_DB || path.join(os.homedir(), 'ProductFactory', 'factory-data');

export function resolverRuta(ruta) {
  const r = ruta || rutaPorDefecto();
  let st; try { st = fs.statSync(r); } catch { throw new Error(`No encuentro la base del PF2 en ${r}. Configurá PF2_DB con la ruta a ${NOMBRE_DB} (o a su carpeta).`); }
  const archivo = st.isDirectory() ? path.join(r, NOMBRE_DB) : r;
  if (!fs.existsSync(archivo) || !fs.statSync(archivo).isFile()) throw new Error(`En ${r} no está ${NOMBRE_DB}. Configurá PF2_DB con la ruta a la base del PF2.`);
  return archivo;
}

function cargarSqlite() {
  const original = process.emitWarning;
  process.emitWarning = function (w, ...resto) { if (String(w?.message ?? w).includes('SQLite')) return; return original.call(process, w, ...resto); };
  try { return createRequire(import.meta.url)('node:sqlite').DatabaseSync; }
  catch { throw new Error(`Tu Node.js (${process.version}) no trae SQLite: hace falta Node 22.5 o superior para leer la base del PF2.`); }
  finally { process.emitWarning = original; }
}

// ───────────── SKU canónico: sin NUV-, combos con KIT- ─────────────
/** Lleva un SKU del PF2 al canónico del MCP. Devuelve { sku, motivo } (sku null si no es válido). */
export function skuCanonico(crudo) {
  let k = normalizarSku(String(crudo ?? '').normalize('NFKC').replace(/ /g, ' '));
  if (!k) return { sku: null, motivo: null };
  const motivos = [];
  if (k.startsWith('NUV-')) { k = k.slice(4); motivos.push('sin el prefijo NUV-'); }
  if (k.startsWith('COMBO-')) { k = 'KIT-' + k.slice(6); motivos.push('combo con prefijo KIT-'); }
  k = normalizarSku(k);
  return { sku: k, motivo: motivos.join(' · ') || null };
}

// ───────────── Costo por unidad según el régimen (igual que fiscal.unit_cost del PF2) ─────────────
// El PF2 guarda un costo de compra por SKU y cada cuenta deriva el suyo:
// - Responsable inscripto (Nuvela): Factura A + IVA → el precio; Factura A con IVA incluido → ÷ (1 + IVA); sin factura → lo pagado.
// - Monotributo (Morfea): lo pagado; en Factura A + IVA suma el IVA solo si la cuenta lo tiene activado (hoy no).
export const REGIMENES = ['responsable_inscripto', 'monotributo'];
const num = (x) => { const n = Number(String(x ?? '').trim()); return Number.isFinite(n) ? n : NaN; };
function costoDeParte(regimen, parte, iva, sumarIva) {
  const monto = num(parte.amount);
  if (!Number.isFinite(monto)) return NaN;
  if (parte.invoice !== 'A') return monto;
  if (parte.cost_includes_vat) return regimen === 'responsable_inscripto' ? monto * 100 / (100 + iva) : monto;
  return regimen === 'monotributo' && sumarIva ? monto * (1 + iva / 100) : monto;
}
export function costoUnitario(entrada, { regimen = 'responsable_inscripto', sumarIvaCompra = false } = {}) {
  if (!entrada || entrada.purchase_cost == null || entrada.purchase_cost === '') return null;
  const iva = Number.isFinite(num(entrada.purchase_vat_percent)) ? num(entrada.purchase_vat_percent) : 21;
  const partes = Array.isArray(entrada.parts) && entrada.parts.length ? entrada.parts
    : [{ amount: entrada.purchase_cost, invoice: entrada.invoice, cost_includes_vat: entrada.cost_includes_vat === true }];
  let total = 0;
  for (const p of partes) total += costoDeParte(regimen, p, iva, sumarIvaCompra);
  const otros = entrada.other_costs != null && entrada.other_costs !== '' ? num(entrada.other_costs) : 0;
  total += otros;
  return Number.isFinite(total) && total >= 0 ? Math.round(total * 100) / 100 : null;
}

// ───────────── Lectura de la base del PF2 (solo lectura) ─────────────
/**
 * Lee el costo vigente por SKU (última fila de finance_sku_costs por SKU) y los SKU que el PF2 conoce
 * (catálogo factory_skus_v1, kits y SKU actual de las publicaciones en sku_norm_units).
 */
export function leerPF2(ruta, opciones = {}) {
  const archivo = resolverRuta(ruta);
  const DatabaseSync = cargarSqlite();
  const db = new DatabaseSync(archivo, { readOnly: true });
  try {
    const tablas = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name));
    if (!tablas.has('finance_sku_costs')) throw new Error(`${archivo} no tiene la tabla finance_sku_costs: ¿es la base del PF2?`);
    const filas = db.prepare('SELECT sku, recorded_at, body FROM finance_sku_costs ORDER BY recorded_at, rowid').all();
    const conocidos = new Map(); // sku canónico → de dónde lo conoce el PF2
    const conocer = (crudo, origen) => { const { sku } = skuCanonico(crudo); if (sku && !conocidos.has(sku)) conocidos.set(sku, origen); };
    if (tablas.has('factory_skus_v1')) for (const r of db.prepare('SELECT code FROM factory_skus_v1').all()) conocer(r.code, 'catálogo');
    if (tablas.has('kits')) for (const r of db.prepare('SELECT sku FROM kits').all()) conocer(r.sku, 'kits');
    if (tablas.has('sku_norm_units')) for (const r of db.prepare('SELECT body FROM sku_norm_units').all()) {
      try { conocer(JSON.parse(r.body).current_sku, 'publicaciones'); } catch {}
    }
    // Última entrada por SKU crudo (el historial es de solo agregar: manda la más nueva)
    const ultima = new Map();
    for (const f of filas) { try { ultima.set(f.sku, { ...JSON.parse(f.body), recorded_at: f.recorded_at }); } catch {} }
    // Al canónico: si dos crudos caen en el mismo SKU (COMBO-X y KIT-X), gana el que ya era canónico
    const costos = new Map(), choques = [];
    for (const [crudo, e] of ultima) {
      const { sku, motivo } = skuCanonico(crudo);
      if (!sku) continue;
      const costo = costoUnitario(e, { regimen: 'monotributo', ...opciones }), costoRi = costoUnitario(e, { regimen: 'responsable_inscripto' });
      const reg = { sku, crudo, motivo, costo, costoRi, entrada: e };
      const previo = costos.get(sku);
      if (!previo) { costos.set(sku, reg); continue; }
      const ganaNuevo = !motivo && previo.motivo;
      choques.push({ sku, queda: ganaNuevo ? crudo : previo.crudo, descartado: ganaNuevo ? previo.crudo : crudo });
      if (ganaNuevo) costos.set(sku, reg);
    }
    for (const sku of costos.keys()) conocidos.delete(sku);
    const sinCosto = [...costos.values()].filter((x) => x.costo == null).map((x) => x.sku);
    for (const [sku] of conocidos) sinCosto.push(sku);
    return { archivo, filas: filas.length, costos, sinCosto: [...new Set(sinCosto)].sort(), choques, origenes: conocidos };
  } finally { db.close(); }
}

/** Composición de kits y packs del PF2 (kits + kit_components + catalog_components), con SKU canónico. */
export function leerKitsPF2(ruta) {
  const DatabaseSync = cargarSqlite(), db = new DatabaseSync(resolverRuta(ruta), { readOnly: true });
  try {
    const tablas = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name));
    for (const t of ['kits', 'kit_components', 'catalog_components']) if (!tablas.has(t)) throw new Error(`La base del PF2 no tiene la tabla ${t}.`);
    const nombres = new Map(db.prepare('SELECT code, name FROM catalog_components').all().map((x) => [x.code, x.name])), partes = new Map();
    for (const x of db.prepare('SELECT kit_sku, component_code, quantity FROM kit_components').all()) {
      if (!partes.has(x.kit_sku)) partes.set(x.kit_sku, []);
      partes.get(x.kit_sku).push({ sku: normalizarSku(x.component_code), nombre: nombres.get(x.component_code) ?? null, cantidad: Number(x.quantity) });
    }
    const out = new Map();
    for (const k of db.prepare('SELECT sku, name, status FROM kits ORDER BY sku').all()) {
      const { sku } = skuCanonico(k.sku);
      if (sku && partes.has(k.sku) && !out.has(sku)) out.set(sku, { sku, nombre: k.name, aConfirmar: k.status !== 'confirmed', componentes: partes.get(k.sku) });
    }
    return [...out.values()];
  } finally { db.close(); }
}

// ───────────── Vista previa y aplicación ─────────────
export function compararConCerebro(pf2, cerebro = leerCerebro()) {
  const skus = cerebro.skus || {};
  const nuevos = [], distintos = [], iguales = [], protegidos = [], completar = []; // completar: mismo costo pagado, falta o cambió el costo sin IVA
  for (const x of [...pf2.costos.values()].sort((a, b) => a.sku.localeCompare(b.sku))) {
    if (x.costo == null) continue;
    const s = Object.prototype.hasOwnProperty.call(skus, x.sku) ? skus[x.sku] : null, actual = s?.costo ?? null;
    const cambia = actual == null || Math.abs(Number(actual) - x.costo) >= 0.01;
    // Corregido con una planilla o con una compra después de la carga del PF2: el PF2 no lo pisa
    if (actual != null && cambia && ['planilla', 'compra'].includes(s.de) && !(Date.parse(x.entrada.recorded_at) > s.actualizado)) protegidos.push({ ...x, antes: Number(actual) });
    else if (actual == null) nuevos.push(x);
    else if (cambia) distintos.push({ ...x, antes: Number(actual) });
    else if (s.costo_ri == null || Math.abs(Number(s.costo_ri) - x.costoRi) >= 0.01) completar.push(x);
    else iguales.push(x);
  }
  return { nuevos, distintos, iguales, protegidos, completar, sinCosto: pf2.sinCosto };
}

/** Copia cerebro.json antes de escribir. Devuelve la ruta del respaldo (o null si todavía no había cerebro). */
export function respaldarCerebro() {
  if (!fs.existsSync(RUTA_CEREBRO)) return null;
  const sello = new Date().toISOString().replace(/[:.]/g, '-');
  const destino = path.join(path.dirname(RUTA_CEREBRO), `cerebro.respaldo-${sello}.json`);
  fs.copyFileSync(RUTA_CEREBRO, destino, fs.constants.COPYFILE_EXCL);
  return destino;
}

/** Escribe en el cerebro los SKU nuevos y los de costo distinto. Hace el respaldo antes. */
export function aplicarAlCerebro(cmp) {
  const respaldo = respaldarCerebro();
  const d = leerCerebro();
  d.skus = d.skus || {};
  const ahora = Date.now();
  for (const x of cmp.completar) d.skus[x.sku] = { ...d.skus[x.sku], costo_ri: x.costoRi };
  for (const x of [...cmp.nuevos, ...cmp.distintos]) {
    d.skus[x.sku] = { ...(d.skus[x.sku] || {}), costo: x.costo, costo_ri: x.costoRi, de: 'PF2', actualizado: ahora,
      pf2: { sku_original: x.crudo, costo_compra: x.entrada.purchase_cost, comprobante: x.entrada.invoice ?? null, registrado: x.entrada.recorded_at ?? null } };
  }
  guardarCerebro(d);
  return { respaldo, escritos: cmp.nuevos.length + cmp.distintos.length + cmp.completar.length };
}
