// Bot de Instagram propio (tipo ManyChat): recibe avisos de Meta, responde DMs y comentarios,
// arma flujos con botones, pide seguir, entrega links con contador de clics, programa seguimientos
// y guarda contactos con etiquetas. Sin dependencias: solo Node 18+.
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const almacen = require('./almacen');

const PORT = process.env.PORT || 3000;
const VERIFY_TOKEN = process.env.VERIFY_TOKEN || '';
const APP_SECRET = process.env.APP_SECRET || '';
const ACCESS_TOKEN = process.env.IG_ACCESS_TOKEN || '';
const GRAPH_VERSION = process.env.GRAPH_VERSION || 'v25.0';
const GRAPH_BASE = process.env.GRAPH_BASE || 'https://graph.instagram.com';
const NEGOCIO = process.env.NOMBRE_NEGOCIO || 'nuestro negocio';
const CONTACTO = process.env.EMAIL_CONTACTO || '';
const URL_PUBLICA = (process.env.URL_PUBLICA || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
const NODO_ENVIO = process.env.SEND_NODE || 'me';

// ---------- Reglas (se editan desde el panel) ----------
let reglasActuales = almacen.leerArchivo();
async function iniciarReglas() {
  try {
    await almacen.preparar();
    const guardadas = await almacen.leer('reglas');
    // Normaliza (y le pone identificador a cada automatización si no tenía)
    const base = guardadas || reglasActuales;
    reglasActuales = limpiarReglas(base);
    const faltabanIds = !guardadas || (base.palabras_clave || []).some((r) => !r.id);
    if (faltabanIds) await almacen.guardar('reglas', reglasActuales);
    console.log(`Reglas cargadas (${almacen.usaBase() ? 'base de datos' : 'archivo'}): ${(reglasActuales.palabras_clave || []).length}`);
  } catch (e) {
    console.error('No pude leer las reglas guardadas:', e.message);
  }
}
const cargarReglas = () => reglasActuales;
function fijarReglas(r) { reglasActuales = r; }
const reglaPorId = (id) => (cargarReglas().palabras_clave || []).find((r) => r.id === id);

const normalizar = (s) =>
  String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();

function coincide(texto, regla) {
  const t = normalizar(texto);
  const modo = regla.modo || 'contiene';
  if (modo === 'cualquiera') return t.length > 0;
  return (regla.palabras || []).some((p) => {
    const k = normalizar(p);
    if (!k) return false;
    if (modo === 'exacto') return t === k;
    if (modo === 'empieza_con') return t.startsWith(k);
    if (modo === 'palabra_completa') {
      const esc = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(^|[^a-z0-9])${esc}([^a-z0-9]|$)`).test(t);
    }
    return t.includes(k);
  });
}

function buscarRegla(texto, donde, mediaId) {
  return (cargarReglas().palabras_clave || []).find((r) => {
    if (r.activa === false) return false;
    if (r.donde && r.donde.length && !r.donde.includes(donde)) return false;
    if (donde === 'comentario' && Array.isArray(r.publicaciones) && r.publicaciones.length &&
        !r.publicaciones.includes(mediaId)) return false;
    return coincide(texto, r);
  });
}

// ---------- API de Instagram ----------
async function graph(pathname, body) {
  const res = await fetch(`${GRAPH_BASE}/${GRAPH_VERSION}/${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ACCESS_TOKEN}` },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) console.error('Error de Instagram', res.status, JSON.stringify(data));
  return { ok: res.ok, data };
}
async function graphGet(pathname, token = ACCESS_TOKEN) {
  const res = await fetch(`${GRAPH_BASE}/${GRAPH_VERSION}/${pathname}`, { headers: { Authorization: `Bearer ${token}` } });
  return res.json().catch(() => ({}));
}
// Algunas consultas (perfil del usuario, si te sigue) exigen el permiso de la página de Facebook vinculada
let tokenPagina = '';
async function obtenerTokenPagina() {
  if (tokenPagina || !ACCESS_TOKEN || NODO_ENVIO === 'me') return tokenPagina;
  const r = await graphGet('me/accounts?fields=id,name,access_token,instagram_business_account{id}');
  const p = (r.data || []).find((x) => x.instagram_business_account?.id === NODO_ENVIO);
  tokenPagina = p?.access_token || '';
  return tokenPagina;
}
const graphPerfil = async (pathname) => graphGet(pathname, (await obtenerTokenPagina()) || ACCESS_TOKEN);

const elegir = (v) => {
  const lista = (Array.isArray(v) ? v : [v]).filter((x) => x && String(x).trim());
  return lista.length ? lista[Math.floor(Math.random() * lista.length)] : '';
};
const corto = (s, n) => String(s || '').slice(0, n);
const variables = (texto, ctx = {}) => String(texto || '')
  .replace(/\{username\}/gi, ctx.username ? `@${ctx.username}` : '')
  .replace(/\{nombre\}/gi, ctx.nombre || ctx.username || '')
  .replace(/ {2,}/g, ' ').trim();

// Arma un mensaje de texto, con botones si hay (máximo 3 botones por mensaje en Instagram)
function mensaje(texto, botones = []) {
  const b = botones.filter(Boolean).slice(0, 3);
  if (!b.length) return { text: corto(texto, 1000) };
  return {
    attachment: {
      type: 'template',
      payload: {
        template_type: 'button',
        text: corto(texto || '👇', 640),
        buttons: b.map((x) => (x.url
          ? { type: 'web_url', url: x.url, title: corto(x.titulo, 20) }
          : { type: 'postback', title: corto(x.titulo, 20), payload: corto(x.payload, 1000) })),
      },
    },
  };
}
// destino: { id: IGSID } para DM, o { comment_id } para responder en privado a un comentario
const enviar = (destino, msg) => graph(`${NODO_ENVIO}/messages`, { recipient: destino, message: msg });
const respuestaPublica = (commentId, texto) => graph(`${commentId}/replies`, { message: texto });

// ¿La persona sigue a la cuenta? Si Instagram no lo informa, devolvemos null (no se bloquea la entrega).
async function sigueALaCuenta(igsid) {
  const r = await graphPerfil(`${igsid}?fields=username,name,is_user_follow_business`);
  if (r && typeof r.is_user_follow_business === 'boolean') return { sigue: r.is_user_follow_business, username: r.username, nombre: r.name };
  if (r?.error) console.warn('No pude saber si sigue la cuenta:', r.error.message);
  return { sigue: null, username: r?.username, nombre: r?.name };
}

// La primera vez que alguien escribe, guardamos su usuario y nombre
async function completarPerfil(igsid) {
  try {
    const c = await almacen.contacto(igsid);
    if (c?.username) return c;
    const r = await graphPerfil(`${igsid}?fields=username,name`);
    if (r?.username || r?.name) await almacen.tocarContacto(igsid, { username: r.username, nombre: r.name });
  } catch (e) { console.warn('No pude leer el perfil:', e.message); }
}

const linkRastreado = (regla, igsid) =>
  URL_PUBLICA ? `${URL_PUBLICA}/l/${encodeURIComponent(regla.id)}?c=${encodeURIComponent(igsid || '')}` : regla.enlace_url;

// ---------- Flujo de cada automatización ----------
// Paso 1 (primer DM) → [botón] → [pedir que siga] → link/recurso → [seguimiento]
const PAYLOAD = (regla, paso) => `F|${regla.id}|${paso}`;

async function iniciarFlujo(regla, destino, ctx) {
  const { igsid } = ctx;
  await almacen.evento(igsid, regla.id, 'disparo', ctx.origen);
  if (regla.etiquetas?.length) await almacen.tocarContacto(igsid, { etiquetas: regla.etiquetas });

  const primero = variables(elegir(regla.respuesta_dm), ctx);
  let msg;
  let terminaAca = false;
  if (regla.boton_texto) {
    msg = mensaje(primero, [{ titulo: regla.boton_texto, payload: PAYLOAD(regla, 'BTN') }]);
  } else if (regla.pedir_seguir) {
    const t = [primero, variables(regla.seguir_texto, ctx)].filter(Boolean).join('\n\n');
    msg = mensaje(t || 'Seguime y tocá el botón 👇', [{ titulo: regla.seguir_boton || 'Ya te sigo', payload: PAYLOAD(regla, 'SIGO') }]);
  } else if (regla.enlace_url) {
    const t = [primero, variables(regla.enlace_texto, ctx)].filter(Boolean).join('\n\n');
    msg = mensaje(t, [{ titulo: regla.enlace_boton || 'Abrir', url: linkRastreado(regla, igsid) }]);
    terminaAca = true;
  } else if (primero) {
    msg = mensaje(primero);
    terminaAca = true;
  }
  if (!msg) return;
  const r = await enviar(destino, msg);
  await almacen.evento(igsid, regla.id, r.ok ? 'enviado' : 'error', r.ok ? null : JSON.stringify(r.data).slice(0, 300));
  // Solo se puede volver a escribir si la persona nos habló (DM) o toca un botón: por eso el seguimiento
  // de un comentario se programa recién cuando toca el botón.
  if (r.ok && terminaAca && destino.id) await programarSeguimiento(regla, igsid);
}

async function entregar(regla, igsid, ctx) {
  const texto = variables(regla.enlace_texto, ctx) || (regla.enlace_url ? '¡Acá lo tenés! 👇' : '');
  let r = { ok: true };
  if (regla.enlace_url) r = await enviar({ id: igsid }, mensaje(texto, [{ titulo: regla.enlace_boton || 'Abrir', url: linkRastreado(regla, igsid) }]));
  else if (texto) r = await enviar({ id: igsid }, mensaje(texto));
  await almacen.evento(igsid, regla.id, r.ok ? 'entregado' : 'error', r.ok ? null : JSON.stringify(r.data).slice(0, 300));
  if (r.ok) await programarSeguimiento(regla, igsid);
}

async function programarSeguimiento(regla, igsid) {
  const s = regla.seguimiento;
  if (!s || !s.activo || !s.texto) return;
  const minutos = Math.min(Math.max(Number(s.minutos) || 30, 1), 23 * 60);
  await almacen.programar(igsid, regla.id, s.texto, minutos);
}

async function alTocarBoton(igsid, payload) {
  const [tipo, reglaId, paso] = String(payload || '').split('|');
  if (tipo !== 'F') return false;
  const regla = reglaPorId(reglaId);
  if (!regla) return true;
  const c = (await almacen.contacto(igsid)) || {};
  const ctx = { igsid, username: c.username, nombre: c.nombre };
  if (paso === 'BTN') {
    await almacen.evento(igsid, regla.id, 'boton');
    if (!regla.pedir_seguir) return entregar(regla, igsid, ctx).then(() => true);
    const s = await sigueALaCuenta(igsid);
    if (s.sigue === true) {
      await almacen.marcarSigue(igsid, true);
      await entregar(regla, igsid, { ...ctx, username: ctx.username || s.username });
    } else {
      await enviar({ id: igsid }, mensaje(variables(regla.seguir_texto, ctx) || 'Antes de mandártelo: seguime y tocá el botón 👇',
        [{ titulo: regla.seguir_boton || 'Ya te sigo', payload: PAYLOAD(regla, 'SIGO') }]));
    }
    return true;
  }
  if (paso === 'SIGO') {
    const s = await sigueALaCuenta(igsid);
    if (s.sigue === false) {
      await almacen.evento(igsid, regla.id, 'no_sigue');
      await enviar({ id: igsid }, mensaje(variables(regla.no_sigue_texto, ctx) || 'Todavía no me seguís 🙈 Seguime y volvé a tocar el botón.',
        [{ titulo: regla.seguir_boton || 'Ya te sigo', payload: PAYLOAD(regla, 'SIGO') }]));
    } else {
      if (s.sigue) await almacen.marcarSigue(igsid, true);
      await almacen.evento(igsid, regla.id, 'sigue_ok');
      await entregar(regla, igsid, { ...ctx, username: ctx.username || s.username });
    }
    return true;
  }
  return true;
}

// ---------- Procesar avisos de Meta ----------
const vistos = new Map();
function yaVisto(id) {
  if (!id) return false;
  if (vistos.has(id)) return true;
  vistos.set(id, Date.now());
  if (vistos.size > 5000) vistos.delete(vistos.keys().next().value);
  return false;
}
const ultimaPorDefecto = new Map();

async function procesarMensaje(ev, miId) {
  const igsid = ev.sender?.id;
  if (!igsid || igsid === miId) return;

  // Tocó un botón
  if (ev.postback) {
    if (yaVisto(ev.postback.mid || `pb_${igsid}_${ev.timestamp}`)) return;
    await almacen.tocarContacto(igsid, { respondio: true, origen: 'boton' });
    await almacen.cancelarPendientes(igsid);
    await alTocarBoton(igsid, ev.postback.payload);
    return;
  }
  const msg = ev.message;
  if (!msg || msg.is_echo || msg.is_deleted) return;
  if (yaVisto(msg.mid)) return;

  await almacen.tocarContacto(igsid, { respondio: true, origen: 'dm' });
  await almacen.cancelarPendientes(igsid); // si contesta, se frenan los seguimientos
  await completarPerfil(igsid);

  if (msg.quick_reply?.payload && (await alTocarBoton(igsid, msg.quick_reply.payload))) return;

  const texto = msg.text || '';
  const regla = buscarRegla(texto, 'dm');
  const perfil = (await almacen.contacto(igsid)) || {};
  console.log(`DM de ${igsid}: "${texto.slice(0, 80)}" -> ${regla ? `regla ${regla.nombre}` : 'sin regla'}`);
  if (regla) return iniciarFlujo(regla, { id: igsid }, { igsid, username: perfil.username, nombre: perfil.nombre, origen: 'dm' });

  // Respuesta general: como máximo una vez cada X horas por persona
  const reglas = cargarReglas();
  const respuesta = elegir(reglas.respuesta_por_defecto);
  if (!respuesta) return;
  const horas = Number(reglas.horas_entre_respuestas_por_defecto ?? 12);
  if (Date.now() - (ultimaPorDefecto.get(igsid) || 0) < horas * 3600e3) return;
  ultimaPorDefecto.set(igsid, Date.now());
  await enviar({ id: igsid }, mensaje(respuesta));
}

async function procesarComentario(valor, miId) {
  if (!valor || !valor.id) return;
  if (valor.from?.id === miId) return;
  if (valor.parent_id) return;
  if (yaVisto(`c_${valor.id}`)) return;
  const regla = buscarRegla(valor.text, 'comentario', valor.media?.id);
  if (!regla) return;
  const igsid = valor.from?.id;
  const username = valor.from?.username;
  console.log(`Comentario de @${username}: "${String(valor.text).slice(0, 80)}" -> regla ${regla.nombre}`);
  await almacen.tocarContacto(igsid, { username, origen: 'comentario' });
  await iniciarFlujo(regla, { comment_id: valor.id }, { igsid, username, origen: 'comentario' });
  const publica = variables(elegir(regla.respuesta_publica), { username });
  if (publica) await respuestaPublica(valor.id, publica);
}

async function procesarAviso(body) {
  if (body.object !== 'instagram') return;
  for (const entry of body.entry || []) {
    const miId = entry.id;
    for (const ev of entry.messaging || []) {
      await procesarMensaje(ev, miId).catch((e) => console.error('Error en DM:', e));
    }
    for (const ch of entry.changes || []) {
      if (ch.field === 'messages' && ch.value) {
        await procesarMensaje(ch.value, miId).catch((e) => console.error('Error en DM:', e));
      } else if (ch.field === 'comments') {
        await procesarComentario(ch.value, miId).catch((e) => console.error('Error en comentario:', e));
      }
    }
  }
}

// ---------- Seguimientos programados ----------
let revisando = false;
async function revisarPendientes() {
  if (revisando) return;
  revisando = true;
  try {
    for (const p of await almacen.tomarVencidos()) {
      const c = await almacen.contacto(p.igsid);
      const ultima = c?.ultima_respuesta ? Date.parse(c.ultima_respuesta) : 0;
      if (Date.now() - ultima > 23.5 * 3600e3) { await almacen.terminarPendiente(p.id, 'vencido'); continue; }
      const r = await enviar({ id: p.igsid }, mensaje(variables(p.texto, { username: c?.username, nombre: c?.nombre })));
      await almacen.terminarPendiente(p.id, r.ok ? 'enviado' : 'error');
      await almacen.evento(p.igsid, p.regla_id, r.ok ? 'seguimiento' : 'error', r.ok ? null : 'seguimiento');
    }
  } catch (e) {
    console.error('Error revisando seguimientos:', e.message);
  } finally {
    revisando = false;
  }
}

function firmaValida(raw, header) {
  if (!APP_SECRET) return true;
  if (!header || !header.startsWith('sha256=')) return false;
  const esperado = crypto.createHmac('sha256', APP_SECRET).update(raw).digest('hex');
  const recibido = header.slice(7);
  return esperado.length === recibido.length && crypto.timingSafeEqual(Buffer.from(esperado), Buffer.from(recibido));
}

// ---------- Páginas obligatorias para publicar la app en Meta ----------
const pagina = (titulo, cuerpo) => `<!doctype html><html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${titulo}</title>
<style>body{font-family:system-ui,sans-serif;max-width:680px;margin:40px auto;padding:0 20px;line-height:1.6;color:#222}</style>
</head><body><h1>${titulo}</h1>${cuerpo}</body></html>`;

const PRIVACIDAD = pagina('Política de privacidad', `
<p>Esta aplicación es usada únicamente por ${NEGOCIO} para responder mensajes y comentarios
que las personas envían a su cuenta de Instagram.</p>
<p><b>Qué datos usamos:</b> el identificador de Instagram, el nombre de usuario y el texto de los mensajes o
comentarios que nos enviás, solo para poder responderte.</p>
<p><b>Con quién los compartimos:</b> con nadie. No vendemos ni cedemos datos a terceros.</p>
<p><b>Cuánto tiempo los guardamos:</b> mientras sean necesarios para atender tu consulta.</p>
<p><b>Cómo pedir que se borren:</b> escribinos por mensaje directo a nuestra cuenta de Instagram
${CONTACTO ? `o a ${CONTACTO}` : ''} pidiendo la eliminación, o seguí las instrucciones de
<a href="/borrar-datos">esta página</a>.</p>`);

const BORRAR = pagina('Eliminación de datos', `
<p>Para pedir que borremos tus datos, envianos un mensaje directo a nuestra cuenta de Instagram con
la palabra <b>BORRAR MIS DATOS</b>${CONTACTO ? `, o escribinos a ${CONTACTO}` : ''}.
Los eliminamos dentro de los 30 días y te confirmamos por el mismo medio.</p>`);

// ---------- Panel de control ----------
const PANEL_CLAVE = process.env.PANEL_CLAVE || '';
function autorizado(req) {
  if (!PANEL_CLAVE || PANEL_CLAVE === 'PEGAR_ACA') return false;
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  const clave = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':').slice(1).join(':');
  const a = crypto.createHash('sha256').update(clave).digest();
  const b = crypto.createHash('sha256').update(PANEL_CLAVE).digest();
  return crypto.timingSafeEqual(a, b);
}
function pedirClave(res) {
  if (!PANEL_CLAVE || PANEL_CLAVE === 'PEGAR_ACA') {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Falta configurar PANEL_CLAVE en Render para usar el panel.');
  }
  res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Panel Airam King", charset="UTF-8"', 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Clave incorrecta');
}
const json = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
};
function leerCuerpo(req, max = 1e6) {
  return new Promise((ok, mal) => {
    const partes = []; let n = 0;
    req.on('data', (c) => { n += c.length; if (n > max) { mal(new Error('Demasiado grande')); req.destroy(); } else partes.push(c); });
    req.on('end', () => ok(Buffer.concat(partes).toString('utf8')));
    req.on('error', mal);
  });
}
const txt = (v, max = 2000) => String(v ?? '').slice(0, max);
const lista = (v, max) => (Array.isArray(v) ? v : v === undefined || v === null || v === '' ? [] : [v])
  .map((x) => txt(x, max).trim()).filter(Boolean).slice(0, 30);
const urlValida = (u) => (/^https?:\/\/\S+$/i.test(String(u || '').trim()) ? String(u).trim().slice(0, 1500) : '');

function limpiarReglas(r) {
  const modos = ['contiene', 'palabra_completa', 'exacto', 'empieza_con', 'cualquiera'];
  return {
    respuesta_por_defecto: txt(Array.isArray(r.respuesta_por_defecto) ? r.respuesta_por_defecto[0] : r.respuesta_por_defecto, 1000),
    horas_entre_respuestas_por_defecto: Math.min(Math.max(Number(r.horas_entre_respuestas_por_defecto) || 12, 1), 720),
    palabras_clave: (Array.isArray(r.palabras_clave) ? r.palabras_clave : []).slice(0, 200).map((x, i) => ({
      id: txt(x.id, 40).replace(/[^\w-]/g, '') || `r${Date.now().toString(36)}${i}`,
      nombre: txt(x.nombre, 80) || `Automatización ${i + 1}`,
      activa: x.activa !== false,
      donde: lista(x.donde, 20).filter((d) => d === 'dm' || d === 'comentario'),
      modo: modos.includes(x.modo) ? x.modo : 'contiene',
      palabras: lista(x.palabras, 100),
      publicaciones: lista(x.publicaciones, 40),
      publicaciones_info: (Array.isArray(x.publicaciones_info) ? x.publicaciones_info : []).slice(0, 30).map((p) => ({
        id: txt(p.id, 40), imagen: txt(p.imagen, 1500), texto: txt(p.texto, 120), link: txt(p.link, 300),
      })),
      respuesta_dm: lista(x.respuesta_dm, 1000),
      respuesta_publica: lista(x.respuesta_publica, 300),
      boton_texto: txt(x.boton_texto, 20).trim(),
      pedir_seguir: Boolean(x.pedir_seguir),
      seguir_texto: txt(x.seguir_texto, 600),
      seguir_boton: txt(x.seguir_boton, 20).trim(),
      no_sigue_texto: txt(x.no_sigue_texto, 600),
      enlace_texto: txt(x.enlace_texto, 600),
      enlace_url: urlValida(x.enlace_url),
      enlace_boton: txt(x.enlace_boton, 20).trim(),
      seguimiento: {
        activo: Boolean(x.seguimiento?.activo),
        minutos: Math.min(Math.max(Number(x.seguimiento?.minutos) || 30, 1), 23 * 60),
        texto: txt(x.seguimiento?.texto, 1000),
      },
      etiquetas: lista(x.etiquetas, 40),
    })),
  };
}

async function publicaciones() {
  const campos = 'id,caption,media_type,media_product_type,thumbnail_url,media_url,permalink,timestamp';
  const r = await graphGet(`${NODO_ENVIO}/media?fields=${campos}&limit=50`);
  if (r.error) throw new Error(r.error.message);
  return (r.data || []).map((m) => ({
    id: m.id,
    imagen: m.thumbnail_url || m.media_url || '',
    texto: (m.caption || '').slice(0, 120),
    link: m.permalink || '',
    tipo: m.media_product_type === 'REELS' ? 'Reel' : m.media_type === 'CAROUSEL_ALBUM' ? 'Carrusel' : 'Publicación',
    fecha: m.timestamp,
  }));
}

const csvCelda = (v) => {
  const s = Array.isArray(v) ? v.join(', ') : String(v ?? '');
  return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const fechaAR = (s) => (s ? new Date(s).toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' }) : '');

async function rutaPanel(req, res, url) {
  if (!autorizado(req)) return pedirClave(res);
  try {
    if (req.method === 'GET' && url.pathname === '/panel') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(path.join(__dirname, 'panel.html'), 'utf8'));
    }
    if (req.method === 'GET' && url.pathname === '/api/reglas') {
      return json(res, 200, { reglas: cargarReglas(), guardaEnBase: almacen.usaBase(), linksRastreados: Boolean(URL_PUBLICA) });
    }
    if (req.method === 'PUT' && url.pathname === '/api/reglas') {
      const nuevas = limpiarReglas(JSON.parse(await leerCuerpo(req)));
      await almacen.guardar('reglas', nuevas);
      fijarReglas(nuevas);
      console.log(`Reglas guardadas desde el panel: ${nuevas.palabras_clave.length}`);
      return json(res, 200, { ok: true, reglas: nuevas });
    }
    if (req.method === 'GET' && url.pathname === '/api/publicaciones') {
      return json(res, 200, { publicaciones: await publicaciones() });
    }
    if (req.method === 'POST' && url.pathname === '/api/probar') {
      const { texto, donde, media } = JSON.parse(await leerCuerpo(req, 1e4));
      const regla = buscarRegla(texto, donde === 'comentario' ? 'comentario' : 'dm', media || undefined);
      return json(res, 200, { regla: regla ? regla.nombre : null });
    }
    if (req.method === 'GET' && url.pathname === '/api/estadisticas') {
      return json(res, 200, { porRegla: await almacen.estadisticas() });
    }
    if (req.method === 'GET' && url.pathname === '/api/actividad') {
      return json(res, 200, { eventos: await almacen.ultimosEventos(150) });
    }
    if (req.method === 'GET' && url.pathname === '/api/contactos') {
      return json(res, 200, { contactos: await almacen.listarContactos() });
    }
    const m = url.pathname.match(/^\/api\/contactos\/([\w-]+)$/);
    if (req.method === 'PUT' && m) {
      const d = JSON.parse(await leerCuerpo(req, 1e5));
      if (d.etiquetas !== undefined) await almacen.fijarEtiquetas(m[1], lista(d.etiquetas, 40));
      if (d.notas !== undefined) await almacen.fijarNotas(m[1], txt(d.notas, 2000));
      return json(res, 200, { ok: true });
    }
    if (req.method === 'GET' && url.pathname === '/api/contactos.csv') {
      const cs = await almacen.listarContactos();
      const filas = [['Usuario', 'Nombre', 'Etiquetas', 'Te sigue', 'Llegó por', 'Primer contacto', 'Último contacto', 'Notas', 'ID']]
        .concat(cs.map((c) => [c.username ? `@${c.username}` : '', c.nombre, c.etiquetas, c.sigue === true ? 'Sí' : c.sigue === false ? 'No' : '',
          c.origen, fechaAR(c.creado), fechaAR(c.ultimo_contacto), c.notas, c.igsid]));
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="contactos-${new Date().toISOString().slice(0, 10)}.csv"`,
      });
      // ";" y BOM para que Excel en español lo abra bien en columnas
      return res.end('﻿' + filas.map((f) => f.map(csvCelda).join(';')).join('\r\n'));
    }
    json(res, 404, { error: 'No existe' });
  } catch (e) {
    console.error('Error en el panel:', e.message);
    json(res, 500, { error: e.message });
  }
}

// ---------- Servidor ----------
const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (url.pathname === '/webhook') console.log(`${req.method} /webhook`);
  if (req.method === 'GET' && url.pathname === '/webhook') {
    const ok = url.searchParams.get('hub.mode') === 'subscribe' &&
      VERIFY_TOKEN && url.searchParams.get('hub.verify_token') === VERIFY_TOKEN;
    res.writeHead(ok ? 200 : 403, { 'Content-Type': 'text/plain' });
    return res.end(ok ? url.searchParams.get('hub.challenge') : 'Token incorrecto');
  }

  if (req.method === 'POST' && url.pathname === '/webhook') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      console.log(`Aviso recibido de Meta (${raw.length} bytes): ${raw.toString('utf8').slice(0, 600)}`);
      if (!firmaValida(raw, req.headers['x-hub-signature-256'])) {
        console.warn('Aviso con firma inválida, ignorado');
        res.writeHead(401); return res.end();
      }
      res.writeHead(200); res.end('EVENT_RECEIVED');
      let body;
      try { body = JSON.parse(raw.toString('utf8')); } catch { return; }
      procesarAviso(body).catch((e) => console.error(e));
    });
    return;
  }

  // Link con contador de clics
  const l = url.pathname.match(/^\/l\/([\w-]+)$/);
  if (req.method === 'GET' && l) {
    const regla = reglaPorId(l[1]);
    if (!regla || !regla.enlace_url) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Link no disponible'); }
    almacen.evento(url.searchParams.get('c') || null, regla.id, 'clic');
    res.writeHead(302, { Location: regla.enlace_url, 'Cache-Control': 'no-store' });
    return res.end();
  }

  if (req.method === 'GET' && url.pathname === '/salud') {
    revisarPendientes();
    res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok');
  }

  if (url.pathname === '/panel' || url.pathname.startsWith('/api/')) {
    rutaPanel(req, res, url);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/privacidad') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(PRIVACIDAD);
  }
  if (req.method === 'GET' && url.pathname === '/borrar-datos') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(BORRAR);
  }
  if (req.method === 'GET' && url.pathname === '/') {
    let html = 'Airam King';
    try { html = fs.readFileSync(path.join(__dirname, 'inicio.html'), 'utf8'); } catch {}
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(html);
  }
  res.writeHead(404); res.end();
});

// Al arrancar: suscribe la cuenta y la página a la app (por si se desconectaron)
async function suscribir() {
  if (!ACCESS_TOKEN || NODO_ENVIO === 'me') return;
  const h = { Authorization: `Bearer ${ACCESS_TOKEN}` };
  try {
    const sub = await fetch(`${GRAPH_BASE}/${GRAPH_VERSION}/${NODO_ENVIO}/subscribed_apps?subscribed_fields=messages,comments,messaging_postbacks,live_comments`, { method: 'POST', headers: h }).then((r) => r.json());
    console.log('Suscripción de la cuenta:', JSON.stringify(sub));
    const paginas = await fetch(`${GRAPH_BASE}/${GRAPH_VERSION}/me/accounts?fields=id,name,access_token,instagram_business_account{id}`, { headers: h }).then((r) => r.json());
    for (const p of paginas.data || []) {
      if (p.instagram_business_account?.id !== NODO_ENVIO || !p.access_token) continue;
      const r1 = await fetch(`${GRAPH_BASE}/${GRAPH_VERSION}/${p.id}/subscribed_apps?subscribed_fields=messages,messaging_postbacks,feed`, {
        method: 'POST', headers: { Authorization: `Bearer ${p.access_token}` },
      }).then((r) => r.json());
      console.log(`Suscripción de la página ${p.name}:`, JSON.stringify(r1));
    }
  } catch (e) {
    console.error('Suscripción falló:', e.message);
  }
}

if (require.main === module) {
  iniciarReglas();
  suscribir();
  setInterval(revisarPendientes, 60e3);
  server.listen(PORT, () => {
    console.log(`Bot escuchando en el puerto ${PORT}`);
    if (!ACCESS_TOKEN) console.warn('Falta IG_ACCESS_TOKEN: no se podrá responder');
    if (!APP_SECRET) console.warn('Falta APP_SECRET: no se verifican las firmas de Meta');
  });
}

module.exports = { server, coincide, normalizar, buscarRegla, fijarReglas, limpiarReglas, revisarPendientes, almacen };
