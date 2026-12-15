// src/reglas.js — Reglas de la casa (Morfea + Nuvela) para publicar.
// Funciones puras: reciben datos y devuelven { valor, avisos, error }. Lo único que toca
// el disco o la red está al final (leerMapaCuentas, leerMedidas) y está marcado.
//
//   1. SKU canónico: sin prefijo NUV-; combos y kits con KIT-.
//   2. 3 cuotas sin interés siempre: las Premium (gold_pro) tienen que llevar el tag 3x_campaign.
//   3. Precio Nuvela = precio Morfea × 1,21, redondeado a entero.
//   4. Título y descripción propios por cuenta al copiar entre tiendas.
//   5. Imágenes: principal 1200×1200, infografías 1600×1200 (solo avisa, nunca bloquea).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ───────────────────────────── 1. SKU ─────────────────────────────
export const PREFIJO_KIT = 'KIT-';
export const PREFIJO_PROHIBIDO = 'NUV-';
const TRAMO = '[A-Z0-9Ñ]+';
const FORMATO_SKU = new RegExp(`^${TRAMO}(?:[-_./]${TRAMO})*$`);
const PALABRA_KIT = /\b(kit|kits|combo|combos)\b/i;

/**
 * Lleva un SKU a su forma canónica de la casa.
 * @param {string} entrada SKU tal como lo escribió el vendedor
 * @param {{ titulo?: string }} [ctx] para avisar si el título habla de un kit/combo
 * @returns {{ sku: string|null, avisos: string[], error: string|null }}
 */
export function skuCanonico(entrada, { titulo } = {}) {
  const avisos = [];
  let k = String(entrada ?? '').normalize('NFC').trim().toUpperCase();
  if (!k) return { sku: null, avisos, error: 'El SKU está vacío.' };
  // NUV- no va (ni adelante ni después de KIT-): se saca solo y se avisa
  const sinNuv = k.replace(/^NUV[-_ ]+/, '').replace(/^(KIT-)NUV[-_ ]+/, '$1');
  if (sinNuv !== k) { avisos.push(`🔤 SKU: saqué el prefijo NUV- (el SKU canónico no lo lleva): **${k}** → **${sinNuv}**.`); k = sinNuv; }
  if (/^KIT[_ ./]/.test(k) || /^KIT-$/.test(k) || /^KIT-[-_./]/.test(k)) {
    return { sku: null, avisos, error: `SKU de kit mal formado: **${entrada}**. Los combos y kits van con el prefijo KIT- seguido del código, por ejemplo KIT-TER-1L.` };
  }
  if (/\s/.test(k)) return { sku: null, avisos, error: `El SKU **${entrada}** tiene espacios. Usá guiones: por ejemplo ${k.replace(/\s+/g, '-')}.` };
  if (k.length > 60) return { sku: null, avisos, error: 'El SKU no puede tener más de 60 caracteres.' };
  if (!FORMATO_SKU.test(k)) return { sku: null, avisos, error: `El SKU **${entrada}** no tiene el formato de la casa: solo letras, números y separadores (- _ . /), sin empezar ni terminar con separador. Ejemplos: TER-1L, KIT-MATE-BOMBILLA.` };
  if (titulo && PALABRA_KIT.test(titulo) && !k.startsWith(PREFIJO_KIT)) avisos.push(`🧩 El título habla de un kit/combo pero el SKU **${k}** no empieza con KIT-. Los combos y kits usan el prefijo KIT- (ej. KIT-${k}).`);
  return { sku: k, avisos, error: null };
}

// ──────────────────────── Cuentas de la casa ────────────────────────
export const ROLES = ['morfea', 'nuvela'];
const NOMBRE_ROL = { morfea: 'Morfea', nuvela: 'Nuvela' };
export const nombreRol = (r) => NOMBRE_ROL[r] || r;
const lista = (v) => (Array.isArray(v) ? v : String(v ?? '').split(',')).map((x) => String(x).trim().toLowerCase()).filter(Boolean);

/**
 * Qué cuenta de la casa es esta tienda, según el mapa.
 * @param {{ user_id?: number|string, nickname?: string }|null} tienda
 * @param {{ morfea: string[], nuvela: string[] }} mapa apodos o user_ids, en minúscula
 * @returns {'morfea'|'nuvela'|null}
 */
export function rolDeCuenta(tienda, mapa) {
  if (!tienda || !mapa) return null;
  const claves = [tienda.user_id, tienda.nickname].filter((x) => x != null).map((x) => String(x).toLowerCase());
  for (const r of ROLES) if ((mapa[r] || []).some((x) => claves.includes(x))) return r;
  return null;
}

/**
 * [disco/entorno] El mapa de cuentas: variables PF_CUENTA_MORFEA / PF_CUENTA_NUVELA
 * (apodos o user_ids separados por coma) y, si no están, el archivo reglas-casa.json
 * de la carpeta de configuración: { "morfea": ["MORFEA_OK"], "nuvela": [123456789] }.
 */
export function leerMapaCuentas(env = process.env) {
  let archivo = {};
  const dir = env.MELI_CONFIG_DIR || path.join(os.homedir(), '.meli-sellers-mcp');
  try { archivo = JSON.parse(fs.readFileSync(path.join(dir, 'reglas-casa.json'), 'utf8')) || {}; } catch {}
  const fuente = archivo.cuentas && typeof archivo.cuentas === 'object' ? archivo.cuentas : archivo;
  return {
    morfea: lista(env.PF_CUENTA_MORFEA ?? fuente.morfea),
    nuvela: lista(env.PF_CUENTA_NUVELA ?? fuente.nuvela),
  };
}

// ───────────────────────────── 2. Cuotas ─────────────────────────────
export const TIPO_PREMIUM = 'gold_pro';
export const TAG_3_CUOTAS = '3x_campaign';

/**
 * Revisa la regla de 3 cuotas sin interés sobre la publicación ya creada.
 * ML no documenta cómo activar la campaña de cuotas al crear por API: solo se puede LEER
 * el tag 3x_campaign en /items. Así que no inventamos un pedido: verificamos y avisamos.
 * @param {{ listing_type_id?: string, tags?: string[] }|null} item la publicación tal como quedó
 * @returns {string[]} avisos
 */
export function revisarCuotas(item) {
  if (!item) return ['💳 **3 cuotas sin interés:** no pude leer la publicación para verificarlo. Revisá en el panel que tenga 3 cuotas sin interés.'];
  if (item.listing_type_id !== TIPO_PREMIUM) {
    return [`💳 **3 cuotas sin interés:** la publicación es ${item.listing_type_id === 'gold_special' ? 'Clásica' : item.listing_type_id || 'de un tipo desconocido'} y la regla de la casa es 3 cuotas sin interés siempre. Para eso tiene que ser Premium (tipo=${TIPO_PREMIUM}).`];
  }
  if ((item.tags || []).includes(TAG_3_CUOTAS)) return [];
  return ['💳 **3 cuotas sin interés:** la publicación es Premium pero no tiene la campaña de 3 cuotas activa (falta el tag 3x_campaign). ML no permite activarla por API: hacelo a mano en el panel de MercadoLibre (Publicaciones → Cuotas sin interés).'];
}

// ───────────────────────────── 3. Precio ─────────────────────────────
export const FACTOR_NUVELA = 1.21;
export const precioNuvelaDe = (precioMorfea) => Math.round(Number(precioMorfea) * FACTOR_NUVELA);
export const precioMorfeaDe = (precioNuvela) => Math.round(Number(precioNuvela) / FACTOR_NUVELA);

/**
 * Precio al pasar una publicación de una cuenta a la otra.
 * @param {{ rolOrigen: string|null, rolDestino: string|null, precioOrigen?: number, precio?: number }} p
 * @returns {{ precio: number|undefined, avisos: string[] }} precio a usar (undefined = no tocar)
 */
export function reglaPrecio({ rolOrigen, rolDestino, precioOrigen, precio }) {
  const avisos = [];
  if (!rolOrigen || !rolDestino || rolOrigen === rolDestino || precioOrigen == null) return { precio, avisos };
  const esperado = rolDestino === 'nuvela' ? precioNuvelaDe(precioOrigen) : precioMorfeaDe(precioOrigen);
  const regla = `precio Nuvela = precio Morfea × 1,21`;
  if (precio == null) {
    avisos.push(`💲 Precio calculado con la regla de la casa (${regla}): ${nombreRol(rolOrigen)} $ ${fmt(precioOrigen)} → ${nombreRol(rolDestino)} **$ ${fmt(esperado)}**.`);
    return { precio: esperado, avisos };
  }
  if (Math.round(precio) !== esperado) avisos.push(`⚠️ El precio $ ${fmt(precio)} no cumple la regla de la casa (${regla}): para ${nombreRol(rolDestino)} debería ser **$ ${fmt(esperado)}** (${nombreRol(rolOrigen)} está a $ ${fmt(precioOrigen)}). Lo publiqué igual con el precio que pasaste.`);
  return { precio, avisos };
}

/**
 * Para ml_actualizar_publicacion: ¿el precio nuevo sigue en regla con la otra cuenta?
 * @param {{ rol: string, precio: number, otras: { id: string, precio: number, rol: string }[] }} p
 */
export function precioParejoEntreCuentas({ rol, precio, otras }) {
  const avisos = [];
  for (const o of otras || []) {
    if (!o.rol || o.rol === rol || o.precio == null) continue;
    const esperado = o.rol === 'nuvela' ? precioNuvelaDe(precio) : precioMorfeaDe(precio);
    if (Math.round(o.precio) !== esperado) avisos.push(`⚠️ Con este cambio, **${o.id}** de ${nombreRol(o.rol)} ($ ${fmt(o.precio)}) queda fuera de la regla (precio Nuvela = precio Morfea × 1,21): debería estar a **$ ${fmt(esperado)}**. No lo toqué.`);
  }
  return avisos;
}

// ───────────────────────────── 4. Textos ─────────────────────────────
/**
 * Al copiar entre cuentas distintas, cada una lleva su título y su descripción.
 * @returns {string[]} avisos
 */
export function reglaTextos({ entreCuentas, destino, tituloOrigen, titulo, descripcion }) {
  if (!entreCuentas) return [];
  const falta = [];
  if (!titulo || titulo.trim() === String(tituloOrigen || '').trim()) falta.push('el mismo título');
  if (descripcion == null) falta.push('la misma descripción');
  if (!falta.length) return [];
  return [`✍️ ${destino ? nombreRol(destino) : 'La otra cuenta'} va a quedar con ${falta.join(' y ')} que la publicación original. La regla de la casa es texto propio por cuenta: pasá titulo y descripcion distintos (o cambialos después).`];
}

// ───────────────────────────── 5. Imágenes ─────────────────────────────
export const MEDIDA_PRINCIPAL = { ancho: 1200, alto: 1200 };
export const MEDIDA_INFOGRAFIA = { ancho: 1600, alto: 1200 };
const esUrl = (x) => /^https?:\/\//i.test(String(x));

/** Ancho y alto leyendo la cabecera de un PNG, JPEG, GIF o WebP. null si no se reconoce. */
export function medidasDeImagen(buf) {
  if (!buf || buf.length < 24) return null;
  // PNG: firma + IHDR
  if (buf.readUInt32BE(0) === 0x89504e47) return { ancho: buf.readUInt32BE(16), alto: buf.readUInt32BE(20) };
  // GIF
  if (buf.toString('ascii', 0, 3) === 'GIF') return { ancho: buf.readUInt16LE(6), alto: buf.readUInt16LE(8) };
  // WebP
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP' && buf.length >= 30) {
    const tipo = buf.toString('ascii', 12, 16);
    if (tipo === 'VP8X') return { ancho: 1 + buf.readUIntLE(24, 3), alto: 1 + buf.readUIntLE(27, 3) };
    if (tipo === 'VP8L') { const b = buf.readUInt32LE(21); return { ancho: (b & 0x3fff) + 1, alto: ((b >> 14) & 0x3fff) + 1 }; }
    if (tipo === 'VP8 ') return { ancho: buf.readUInt16LE(26) & 0x3fff, alto: buf.readUInt16LE(28) & 0x3fff };
  }
  // JPEG: recorrer segmentos hasta un SOF
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const m = buf[i + 1];
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7) || m === 0xff) { i += m === 0xff ? 1 : 2; continue; }
      const largo = buf.readUInt16BE(i + 2);
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { alto: buf.readUInt16BE(i + 5), ancho: buf.readUInt16BE(i + 7) };
      i += 2 + largo;
    }
  }
  return null;
}

/** "1200x1200" (como el max_size de las fotos de ML) → { ancho, alto } */
export function medidasDeTexto(t) {
  const m = /^(\d+)\s*x\s*(\d+)$/i.exec(String(t || '').trim());
  return m ? { ancho: Number(m[1]), alto: Number(m[2]) } : null;
}

/**
 * Compara las medidas con la regla: la primera es la principal (1200×1200), las demás infografías (1600×1200).
 * @param {{ nombre: string, medidas: {ancho:number,alto:number}|null, motivo?: string }[]} fotos
 * @returns {string[]} avisos (nunca bloquea)
 */
export function reglaImagenes(fotos) {
  const avisos = [];
  (fotos || []).forEach((f, i) => {
    const quiere = i === 0 ? MEDIDA_PRINCIPAL : MEDIDA_INFOGRAFIA;
    const que = i === 0 ? 'la principal' : `la infografía ${i + 1}`;
    if (!f.medidas) { avisos.push(`🖼️ No pude leer las medidas de ${que} (${f.nombre})${f.motivo ? `: ${f.motivo}` : ''}. Debería ser ${quiere.ancho}×${quiere.alto}.`); return; }
    if (f.medidas.ancho !== quiere.ancho || f.medidas.alto !== quiere.alto) avisos.push(`🖼️ ${que[0].toUpperCase() + que.slice(1)} (${f.nombre}) mide ${f.medidas.ancho}×${f.medidas.alto} y la regla de la casa es ${quiere.ancho}×${quiere.alto}.`);
  });
  return avisos;
}

/**
 * [disco/red] Lee las medidas de una foto: ruta local o URL (solo los primeros bytes, con tiempo límite).
 * @returns {Promise<{ nombre: string, medidas: object|null, motivo?: string, local: boolean }>}
 */
export async function leerMedidas(origen, { maxBytes = 1 << 20, ms = 6000 } = {}) {
  const nombre = String(origen);
  if (!esUrl(origen)) {
    try {
      const fd = fs.openSync(origen, 'r');
      try { const b = Buffer.alloc(maxBytes); const n = fs.readSync(fd, b, 0, maxBytes, 0); const medidas = medidasDeImagen(b.subarray(0, n)); return { nombre, medidas, local: true, ...(medidas ? {} : { motivo: 'no es una imagen PNG, JPEG, GIF o WebP' }) }; }
      finally { fs.closeSync(fd); }
    } catch (e) { return { nombre, medidas: null, local: true, motivo: e.code === 'ENOENT' ? 'el archivo no existe' : 'no se pudo abrir' }; }
  }
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(origen, { signal: ctl.signal });
    if (!r.ok || !r.body) return { nombre, medidas: null, local: false, motivo: `la URL respondió ${r.status}` };
    // Se leen solo los primeros bytes: con la cabecera alcanza, el resto se corta
    const lector = r.body.getReader();
    const partes = []; let total = 0, medidas = null;
    while (!medidas && total < maxBytes) {
      const { done, value } = await lector.read();
      if (done) break;
      partes.push(Buffer.from(value)); total += value.length;
      medidas = medidasDeImagen(Buffer.concat(partes));
    }
    lector.cancel().catch(() => {});
    return { nombre, medidas, local: false, ...(medidas ? {} : { motivo: 'no es una imagen reconocible' }) };
  } catch { return { nombre, medidas: null, local: false, motivo: 'no se pudo descargar' }; }
  finally { clearTimeout(t); }
}

function fmt(n) { return Number(n).toLocaleString('es-AR', { maximumFractionDigits: 2 }); }
