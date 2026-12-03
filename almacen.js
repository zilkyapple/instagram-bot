// Guarda reglas, contactos, eventos y mensajes programados en la base (Neon/Postgres) por su API HTTP, sin dependencias.
// Si no hay DATABASE_URL, usa memoria y el archivo reglas.json (sirve para pruebas; en Render se pierde al reiniciar).
const fs = require('node:fs');
const path = require('node:path');

// Acepta la conexión aunque venga con texto alrededor (por ejemplo psql '...' o DATABASE_URL="...")
const encontrada = (process.env.DATABASE_URL || '').match(/postgres(?:ql)?:\/\/[^\s'"`]+/);
const DATABASE_URL = encontrada ? encontrada[0] : '';
if (process.env.DATABASE_URL && !DATABASE_URL && process.env.DATABASE_URL !== 'PEGAR_ACA') {
  console.warn('DATABASE_URL no tiene una conexión válida (debería empezar con postgresql://)');
}
const RULES_PATH = process.env.RULES_PATH || path.join(__dirname, 'reglas.json');
const usaBase = () => Boolean(DATABASE_URL);

async function sql(query, params = []) {
  const host = new URL(DATABASE_URL).hostname;
  const res = await fetch(`https://${host}/sql`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Neon-Connection-String': DATABASE_URL,
      'Neon-Raw-Text-Output': 'true',
      'Neon-Array-Mode': 'false',
    },
    body: JSON.stringify({
      query,
      params: params.map((p) => (p === null || p === undefined ? null : typeof p === 'boolean' ? (p ? 'true' : 'false') : String(p))),
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Base de datos ${res.status}: ${data.message || JSON.stringify(data)}`);
  return data.rows || [];
}

async function preparar() {
  if (!usaBase()) return;
  await sql(`CREATE TABLE IF NOT EXISTS config (clave text PRIMARY KEY, valor jsonb NOT NULL, actualizado timestamptz NOT NULL DEFAULT now())`);
  await sql(`CREATE TABLE IF NOT EXISTS contactos (
    igsid text PRIMARY KEY, username text, nombre text, etiquetas text[] NOT NULL DEFAULT '{}',
    sigue boolean, origen text, creado timestamptz NOT NULL DEFAULT now(),
    ultimo_contacto timestamptz NOT NULL DEFAULT now(), ultima_respuesta timestamptz, notas text)`);
  await sql(`CREATE TABLE IF NOT EXISTS eventos (
    id bigserial PRIMARY KEY, igsid text, regla_id text, tipo text NOT NULL, detalle text,
    creado timestamptz NOT NULL DEFAULT now())`);
  await sql(`CREATE INDEX IF NOT EXISTS eventos_regla ON eventos (regla_id, tipo)`);
  await sql(`CREATE TABLE IF NOT EXISTS pendientes (
    id bigserial PRIMARY KEY, igsid text NOT NULL, regla_id text, texto text NOT NULL,
    enviar_en timestamptz NOT NULL, estado text NOT NULL DEFAULT 'pendiente', creado timestamptz NOT NULL DEFAULT now())`);
  await sql(`CREATE INDEX IF NOT EXISTS pendientes_estado ON pendientes (estado, enviar_en)`);
}

// ---------- Reglas ----------
function leerArchivo() {
  try { return JSON.parse(fs.readFileSync(RULES_PATH, 'utf8')); } catch { return { palabras_clave: [] }; }
}
async function leer(clave) {
  if (!usaBase()) return clave === 'reglas' ? leerArchivo() : null;
  const filas = await sql('SELECT valor::text AS valor FROM config WHERE clave = $1', [clave]);
  return filas.length ? JSON.parse(filas[0].valor) : null;
}
async function guardar(clave, valor) {
  if (!usaBase()) {
    if (clave === 'reglas') fs.writeFileSync(RULES_PATH, JSON.stringify(valor, null, 2));
    return;
  }
  await sql(`INSERT INTO config (clave, valor, actualizado) VALUES ($1, $2::jsonb, now())
     ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor, actualizado = now()`, [clave, JSON.stringify(valor)]);
}

// ---------- Memoria (sin base) ----------
const mem = { contactos: new Map(), eventos: [], pendientes: [], id: 1 };
const pgArray = (a) => '{' + (a || []).map((x) => '"' + String(x).replace(/["\\]/g, '\\$&') + '"').join(',') + '}';
const deArray = (s) => {
  if (Array.isArray(s)) return s;
  if (!s || s === '{}') return [];
  return s.slice(1, -1).match(/"((?:[^"\\]|\\.)*)"|[^,]+/g).map((x) => (x.startsWith('"') ? x.slice(1, -1).replace(/\\(.)/g, '$1') : x));
};
const filaContacto = (f) => f && {
  ...f, etiquetas: deArray(f.etiquetas), sigue: f.sigue === null || f.sigue === undefined ? null : f.sigue === true || f.sigue === 't' || f.sigue === 'true',
};

// ---------- Contactos ----------
// Crea o actualiza el contacto. "respondio" marca que la persona escribió o tocó un botón (abre la ventana de 24 h).
async function tocarContacto(igsid, { username, nombre, origen, respondio, etiquetas } = {}) {
  if (!igsid) return;
  const etq = (etiquetas || []).filter(Boolean);
  if (!usaBase()) {
    const c = mem.contactos.get(igsid) || { igsid, etiquetas: [], creado: new Date().toISOString(), origen, sigue: null };
    if (username) c.username = username;
    if (nombre) c.nombre = nombre;
    c.ultimo_contacto = new Date().toISOString();
    if (respondio) c.ultima_respuesta = c.ultimo_contacto;
    c.etiquetas = [...new Set([...c.etiquetas, ...etq])];
    mem.contactos.set(igsid, c);
    return;
  }
  await sql(`INSERT INTO contactos (igsid, username, nombre, origen, etiquetas, ultima_respuesta)
    VALUES ($1, $2, $3, $4, $5::text[], CASE WHEN $6 THEN now() END)
    ON CONFLICT (igsid) DO UPDATE SET
      username = COALESCE(EXCLUDED.username, contactos.username),
      nombre = COALESCE(EXCLUDED.nombre, contactos.nombre),
      ultimo_contacto = now(),
      ultima_respuesta = CASE WHEN $6 THEN now() ELSE contactos.ultima_respuesta END,
      etiquetas = ARRAY(SELECT DISTINCT unnest(contactos.etiquetas || EXCLUDED.etiquetas))`,
  [igsid, username || null, nombre || null, origen || null, pgArray(etq), Boolean(respondio)]);
}
async function contacto(igsid) {
  if (!usaBase()) return mem.contactos.get(igsid) || null;
  const f = await sql('SELECT * FROM contactos WHERE igsid = $1', [igsid]);
  return filaContacto(f[0]) || null;
}
async function marcarSigue(igsid, sigue) {
  if (!usaBase()) { const c = mem.contactos.get(igsid); if (c) c.sigue = sigue; return; }
  await sql('UPDATE contactos SET sigue = $2 WHERE igsid = $1', [igsid, sigue]);
}
async function listarContactos() {
  if (!usaBase()) return [...mem.contactos.values()].sort((a, b) => (b.ultimo_contacto || '').localeCompare(a.ultimo_contacto || ''));
  const f = await sql('SELECT * FROM contactos ORDER BY ultimo_contacto DESC LIMIT 5000');
  return f.map(filaContacto);
}
async function fijarEtiquetas(igsid, etiquetas) {
  if (!usaBase()) { const c = mem.contactos.get(igsid); if (c) c.etiquetas = etiquetas; return; }
  await sql('UPDATE contactos SET etiquetas = $2::text[] WHERE igsid = $1', [igsid, pgArray(etiquetas)]);
}
async function fijarNotas(igsid, notas) {
  if (!usaBase()) { const c = mem.contactos.get(igsid); if (c) c.notas = notas; return; }
  await sql('UPDATE contactos SET notas = $2 WHERE igsid = $1', [igsid, notas]);
}

// ---------- Eventos (para estadísticas) ----------
async function evento(igsid, regla_id, tipo, detalle) {
  try {
    if (!usaBase()) { mem.eventos.push({ igsid, regla_id, tipo, detalle, creado: new Date().toISOString() }); return; }
    await sql('INSERT INTO eventos (igsid, regla_id, tipo, detalle) VALUES ($1, $2, $3, $4)', [igsid || null, regla_id || null, tipo, detalle ? String(detalle).slice(0, 500) : null]);
  } catch (e) { console.error('No pude guardar el evento:', e.message); }
}
async function estadisticas() {
  if (!usaBase()) {
    const r = {};
    for (const e of mem.eventos) {
      const k = e.regla_id || '_';
      r[k] = r[k] || {};
      r[k][e.tipo] = (r[k][e.tipo] || 0) + 1;
    }
    return r;
  }
  const f = await sql(`SELECT COALESCE(regla_id, '_') AS regla, tipo, count(*)::int AS n, count(DISTINCT igsid)::int AS personas
    FROM eventos GROUP BY 1, 2`);
  const r = {};
  for (const x of f) { r[x.regla] = r[x.regla] || {}; r[x.regla][x.tipo] = Number(x.n); r[x.regla][x.tipo + '_personas'] = Number(x.personas); }
  return r;
}
async function ultimosEventos(limite = 100) {
  if (!usaBase()) return mem.eventos.slice(-limite).reverse();
  return sql('SELECT e.*, c.username FROM eventos e LEFT JOIN contactos c ON c.igsid = e.igsid ORDER BY e.id DESC LIMIT $1', [limite]);
}

// ---------- Mensajes programados (seguimientos) ----------
async function programar(igsid, regla_id, texto, minutos) {
  const cuando = new Date(Date.now() + minutos * 60e3).toISOString();
  if (!usaBase()) { mem.pendientes.push({ id: mem.id++, igsid, regla_id, texto, enviar_en: cuando, estado: 'pendiente' }); return; }
  await sql('INSERT INTO pendientes (igsid, regla_id, texto, enviar_en) VALUES ($1, $2, $3, $4)', [igsid, regla_id, texto, cuando]);
}
// La persona contestó: se cancelan sus seguimientos pendientes
async function cancelarPendientes(igsid) {
  if (!usaBase()) { mem.pendientes.forEach((p) => { if (p.igsid === igsid && p.estado === 'pendiente') p.estado = 'cancelado'; }); return; }
  await sql(`UPDATE pendientes SET estado = 'cancelado' WHERE igsid = $1 AND estado = 'pendiente'`, [igsid]);
}
// Toma los que ya tocan y los marca como "enviando" para no mandarlos dos veces
async function tomarVencidos() {
  if (!usaBase()) {
    const ahora = new Date().toISOString();
    const v = mem.pendientes.filter((p) => p.estado === 'pendiente' && p.enviar_en <= ahora);
    v.forEach((p) => (p.estado = 'enviando'));
    return v;
  }
  return sql(`UPDATE pendientes SET estado = 'enviando' WHERE id IN (
    SELECT id FROM pendientes WHERE estado = 'pendiente' AND enviar_en <= now() ORDER BY enviar_en LIMIT 50)
    RETURNING id, igsid, regla_id, texto`);
}
async function terminarPendiente(id, estado) {
  if (!usaBase()) { const p = mem.pendientes.find((x) => x.id === id); if (p) p.estado = estado; return; }
  await sql('UPDATE pendientes SET estado = $2 WHERE id = $1', [id, estado]);
}

module.exports = {
  usaBase, preparar, leer, guardar, leerArchivo,
  tocarContacto, contacto, marcarSigue, listarContactos, fijarEtiquetas, fijarNotas,
  evento, estadisticas, ultimosEventos,
  programar, cancelarPendientes, tomarVencidos, terminarPendiente,
  _mem: mem,
};
