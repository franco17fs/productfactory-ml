// src/buscador.js — la búsqueda pública de MercadoLibre, en un solo lugar.
// ML le cierra /sites/{sitio}/search a muchas aplicaciones (403). Cuando pasa, no se insiste por
// unas horas (una auditoría haría una llamada inútil por publicación) y el error dice qué pasó.
import { MeliError } from './meli.js';

const REINTENTAR = 6 * 3600000;
const cerrado = new Map(); // cuenta|sitio -> hasta cuándo no insistir
const clave = (c, sitio) => `${c.userId ?? ''}|${sitio}`;

export const SIN_BUSCADOR = 'MercadoLibre no le da a esta aplicación acceso al buscador público: no puedo ver precios, ventas ni publicaciones de otros vendedores.';
export const esBloqueo = (e) => e?.status === 403;
export const olvidarBloqueos = () => cerrado.clear();

/** GET /sites/{sitio}/search. Si ML lo tiene cerrado, tira un MeliError 403 con el motivo en castellano. */
export async function buscarSitio(c, sitio, query) {
  const k = clave(c, sitio);
  if ((cerrado.get(k) || 0) > Date.now()) throw new MeliError(403, SIN_BUSCADOR);
  try { return await c.get(`/sites/${sitio}/search`, query); }
  catch (e) {
    if (!esBloqueo(e)) throw e;
    cerrado.set(k, Date.now() + REINTENTAR);
    throw new MeliError(403, SIN_BUSCADOR);
  }
}

/** Lo que ML sí deja ver de una búsqueda: productos del catálogo (sin precio ni vendedor), categorías y tendencias. */
export async function panoramaCatalogo(c, sitio, q, { limite = 10 } = {}) {
  const [cat, dom] = await Promise.all([
    c.get('/products/search', { status: 'active', site_id: sitio, q, limit: limite }).catch(() => null),
    c.get(`/sites/${sitio}/domain_discovery/search`, { q, limit: 3 }).catch(() => []),
  ]);
  const categorias = (Array.isArray(dom) ? dom : []).map((d) => ({ id: d.category_id, nombre: d.category_name }));
  let tendencias = [];
  if (categorias[0]?.id) { try { const t = await c.get(`/trends/${sitio}/${categorias[0].id}`); tendencias = (Array.isArray(t) ? t : []).slice(0, 8).map((x) => x.keyword); } catch {} }
  return { total: cat?.paging?.total ?? null, productos: (cat?.results || []).map((p) => ({ id: p.id, nombre: p.name })), categorias, tendencias };
}

export function panoramaEnTexto(q, p) {
  return [`⚠️ ${SIN_BUSCADOR} Esto es lo que sí informa sobre «${q}»:`, '',
    p.categorias.length ? `- **Categorías:** ${p.categorias.map((x) => `${x.nombre} (${x.id})`).join(' · ')}` : '',
    p.tendencias.length ? `- **Lo que más se busca en ${p.categorias[0].nombre}:** ${p.tendencias.join(', ')}` : '',
    p.productos.length ? `\n## Productos del catálogo${p.total ? ` (${p.total >= 10000 ? 'más de 10.000' : p.total})` : ''}\n` + p.productos.map((x) => `- ${x.nombre} · ${x.id}`).join('\n') : '- Sin productos de catálogo para esa búsqueda.',
    '', 'Para ver precios de la competencia hay que mirar la búsqueda en la web de MercadoLibre. De tus publicaciones de catálogo sí puedo ver el precio para ganar (ml_precio_catalogo).'].filter((x, i, a) => x !== '' || a[i - 1] !== '').join('\n');
}
