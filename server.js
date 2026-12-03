// Bot de Instagram propio (etapa 1): recibe avisos de Meta y responde DMs y comentarios.
// Sin dependencias: solo Node 18+ (usa fetch y crypto incluidos).
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PORT = process.env.PORT || 3000;
const VERIFY_TOKEN = process.env.VERIFY_TOKEN || '';        // palabra secreta que inventás vos y pegás en Meta
const APP_SECRET = process.env.APP_SECRET || '';            // "Clave secreta de la app de Instagram" en Meta
const ACCESS_TOKEN = process.env.IG_ACCESS_TOKEN || '';     // token generado en Meta para tu cuenta
const GRAPH_VERSION = process.env.GRAPH_VERSION || 'v25.0';
const GRAPH_BASE = process.env.GRAPH_BASE || 'https://graph.instagram.com';
const NEGOCIO = process.env.NOMBRE_NEGOCIO || 'nuestro negocio';
const CONTACTO = process.env.EMAIL_CONTACTO || '';

// ---------- Reglas (mensajes editables desde el panel) ----------
const almacen = require('./almacen');
let reglasActuales = almacen.leerArchivo();
async function iniciarReglas() {
  try {
    const guardadas = await almacen.leer('reglas');
    if (guardadas) reglasActuales = guardadas;
    else await almacen.guardar('reglas', reglasActuales); // primera vez: copia las reglas de ejemplo
    console.log(`Reglas cargadas (${almacen.usaBase() ? 'base de datos' : 'archivo'}): ${(reglasActuales.palabras_clave || []).length}`);
  } catch (e) {
    console.error('No pude leer las reglas guardadas:', e.message);
  }
}
const cargarReglas = () => reglasActuales;
function fijarReglas(r) { reglasActuales = r; }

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
    return t.includes(k); // contiene
  });
}

function buscarRegla(texto, donde, mediaId) {
  const reglas = cargarReglas();
  return (reglas.palabras_clave || []).find((r) => {
    if (r.activa === false) return false;
    if (r.donde && !r.donde.includes(donde)) return false;
    // Si la regla eligió publicaciones puntuales, en comentarios solo vale para esas
    if (donde === 'comentario' && Array.isArray(r.publicaciones) && r.publicaciones.length &&
        !r.publicaciones.includes(mediaId)) return false;
    return coincide(texto, r);
  });
}

// ---------- Llamadas a la API de Instagram ----------
async function graph(pathname, body) {
  const url = `${GRAPH_BASE}/${GRAPH_VERSION}/${pathname}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ACCESS_TOKEN}` },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) console.error('Error de Instagram', res.status, JSON.stringify(data));
  return { ok: res.ok, data };
}

// Con el inicio de sesión de Instagram se envía a "me"; con el de Facebook, al ID de la página o de la cuenta de Instagram.
const NODO_ENVIO = process.env.SEND_NODE || 'me';
const enviarDM = (igsid, texto) => graph(`${NODO_ENVIO}/messages`, { recipient: { id: igsid }, message: { text: texto } });
const respuestaPrivada = (commentId, texto) =>
  graph(`${NODO_ENVIO}/messages`, { recipient: { comment_id: commentId }, message: { text: texto } });
const respuestaPublica = (commentId, texto) => graph(`${commentId}/replies`, { message: texto });

const elegir = (v) => {
  const lista = (Array.isArray(v) ? v : [v]).filter((x) => x && String(x).trim());
  return lista.length ? lista[Math.floor(Math.random() * lista.length)] : '';
};

// Evita responder dos veces el mismo aviso (Meta a veces reenvía)
const vistos = new Map();
function yaVisto(id) {
  if (!id) return false;
  if (vistos.has(id)) return true;
  vistos.set(id, Date.now());
  if (vistos.size > 5000) vistos.delete(vistos.keys().next().value);
  return false;
}

const ultimaPorDefecto = new Map();

// ---------- Procesar avisos ----------
async function procesarMensaje(ev, miId) {
  const msg = ev.message;
  if (!msg || msg.is_echo || msg.is_deleted) return;
  if (ev.sender?.id === miId) return;
  if (yaVisto(msg.mid)) return;

  const texto = msg.text || msg.quick_reply?.payload || '';
  const reglas = cargarReglas();
  const regla = buscarRegla(texto, 'dm');
  let respuesta = regla?.respuesta_dm;
  if (!regla) {
    // La respuesta por defecto sale como máximo una vez cada X horas por persona,
    // para no interrumpir cuando estás charlando a mano con el cliente.
    const horas = Number(reglas.horas_entre_respuestas_por_defecto ?? 12);
    const ultima = ultimaPorDefecto.get(ev.sender.id) || 0;
    if (Date.now() - ultima < horas * 3600e3) return;
    respuesta = reglas.respuesta_por_defecto;
    if (!respuesta) return;
    ultimaPorDefecto.set(ev.sender.id, Date.now());
  }
  console.log(`DM de ${ev.sender.id}: "${texto}" -> regla ${regla ? regla.nombre : 'por defecto'}`);
  const texto_respuesta = elegir(respuesta);
  if (texto_respuesta) await enviarDM(ev.sender.id, texto_respuesta);
}

async function procesarComentario(valor, miId) {
  if (!valor || !valor.id) return;
  if (valor.from?.id === miId) return; // no respondernos a nosotros mismos
  if (valor.parent_id) return;         // solo comentarios principales, no respuestas
  if (yaVisto(`c_${valor.id}`)) return;

  const regla = buscarRegla(valor.text, 'comentario', valor.media?.id);
  if (!regla) return;
  console.log(`Comentario de @${valor.from?.username}: "${valor.text}" -> regla ${regla.nombre}`);
  const dm = elegir(regla.respuesta_dm);
  const publica = elegir(regla.respuesta_publica);
  if (dm) await respuestaPrivada(valor.id, dm);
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
        // Algunas versiones mandan los mensajes como "changes" en vez de "messaging"
        await procesarMensaje(ch.value, miId).catch((e) => console.error('Error en DM:', e));
      } else if (ch.field === 'comments') {
        await procesarComentario(ch.value, miId).catch((e) => console.error('Error en comentario:', e));
      }
    }
  }
}

function firmaValida(raw, header) {
  if (!APP_SECRET) return true; // sin clave configurada no se valida (solo para pruebas)
  if (!header || !header.startsWith('sha256=')) return false;
  const esperado = crypto.createHmac('sha256', APP_SECRET).update(raw).digest('hex');
  const recibido = header.slice(7);
  return esperado.length === recibido.length &&
    crypto.timingSafeEqual(Buffer.from(esperado), Buffer.from(recibido));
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
  if (!PANEL_CLAVE) return false;
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  const clave = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':').slice(1).join(':');
  const a = crypto.createHash('sha256').update(clave).digest();
  const b = crypto.createHash('sha256').update(PANEL_CLAVE).digest();
  return crypto.timingSafeEqual(a, b);
}
function pedirClave(res) {
  if (!PANEL_CLAVE) {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Falta configurar PANEL_CLAVE en Render para usar el panel.');
  }
  res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Panel Airam King", charset="UTF-8"', 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Clave incorrecta');
}
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
function leerCuerpo(req, max = 1e6) {
  return new Promise((ok, mal) => {
    const partes = []; let n = 0;
    req.on('data', (c) => { n += c.length; if (n > max) { mal(new Error('Demasiado grande')); req.destroy(); } else partes.push(c); });
    req.on('end', () => ok(Buffer.concat(partes).toString('utf8')));
    req.on('error', mal);
  });
}
const txt = (v, max = 2000) => String(v ?? '').slice(0, max);
const lista = (v, max) => (Array.isArray(v) ? v : [v]).map((x) => txt(x, max).trim()).filter(Boolean).slice(0, 30);
// Limpia lo que manda el panel para guardar solo campos conocidos
function limpiarReglas(r) {
  const modos = ['contiene', 'palabra_completa', 'exacto', 'empieza_con', 'cualquiera'];
  return {
    respuesta_por_defecto: txt(r.respuesta_por_defecto, 1000),
    horas_entre_respuestas_por_defecto: Math.min(Math.max(Number(r.horas_entre_respuestas_por_defecto) || 12, 1), 720),
    palabras_clave: (Array.isArray(r.palabras_clave) ? r.palabras_clave : []).slice(0, 200).map((x, i) => ({
      id: txt(x.id || `r${Date.now()}${i}`, 40),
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
    })),
  };
}
async function publicaciones() {
  const campos = 'id,caption,media_type,media_product_type,thumbnail_url,media_url,permalink,timestamp';
  const r = await fetch(`${GRAPH_BASE}/${GRAPH_VERSION}/${NODO_ENVIO}/media?fields=${campos}&limit=50`, {
    headers: { Authorization: `Bearer ${ACCESS_TOKEN}` },
  }).then((x) => x.json());
  if (r.error) throw new Error(r.error.message);
  return (r.data || []).map((m) => ({
    id: m.id,
    imagen: m.thumbnail_url || m.media_url || '',
    texto: (m.caption || '').slice(0, 120),
    link: m.permalink || '',
    tipo: m.media_product_type === 'REELS' ? 'Reel' : m.media_type === 'CAROUSEL_ALBUM' ? 'Carrusel' : m.media_product_type === 'STORY' ? 'Historia' : 'Publicación',
    fecha: m.timestamp,
  }));
}
async function rutaPanel(req, res, url) {
  if (!autorizado(req)) return pedirClave(res);
  try {
    if (req.method === 'GET' && url.pathname === '/panel') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(path.join(__dirname, 'panel.html'), 'utf8'));
    }
    if (req.method === 'GET' && url.pathname === '/api/reglas') {
      return json(res, 200, { reglas: cargarReglas(), guardaEnBase: almacen.usaBase() });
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
      // Meta exige respuesta rápida: contestamos 200 ya y procesamos después
      res.writeHead(200); res.end('EVENT_RECEIVED');
      let body;
      try { body = JSON.parse(raw.toString('utf8')); } catch { return; }
      procesarAviso(body).catch((e) => console.error(e));
    });
    return;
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

// Diagnóstico al arrancar: verifica la página/cuenta y suscribe la página a la app
async function diagnostico() {
  if (!ACCESS_TOKEN || NODO_ENVIO === 'me') return;
  const base = `${GRAPH_BASE}/${GRAPH_VERSION}/${NODO_ENVIO}`;
  const h = { Authorization: `Bearer ${ACCESS_TOKEN}` };
  try {
    const info = await fetch(`${base}?fields=name,instagram_business_account{id,username}`, { headers: h }).then((r) => r.json());
    console.log('Diagnóstico cuenta:', JSON.stringify(info));
    const sub = await fetch(`${base}/subscribed_apps?subscribed_fields=messages,comments,messaging_postbacks,live_comments`, { method: 'POST', headers: h }).then((r) => r.json());
    console.log('Diagnóstico suscripción de la página:', JSON.stringify(sub));
    const subs = await fetch(`${base}/subscribed_apps`, { headers: h }).then((r) => r.json());
    console.log('Diagnóstico apps suscriptas:', JSON.stringify(subs));
    // Páginas de Facebook a las que tiene acceso el token, y qué Instagram tiene vinculado cada una
    const paginas = await fetch(`${GRAPH_BASE}/${GRAPH_VERSION}/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}`, { headers: h }).then((r) => r.json());
    const lista = (paginas.data || []).map((p) => ({ id: p.id, nombre: p.name, instagram: p.instagram_business_account || null }));
    console.log('Diagnóstico páginas:', JSON.stringify(paginas.error || lista));
    for (const p of paginas.data || []) {
      if (!p.instagram_business_account || p.instagram_business_account.id !== NODO_ENVIO || !p.access_token) continue;
      const ph = { Authorization: `Bearer ${p.access_token}` };
      const r1 = await fetch(`${GRAPH_BASE}/${GRAPH_VERSION}/${p.id}/subscribed_apps?subscribed_fields=messages,messaging_postbacks,feed`, { method: 'POST', headers: ph }).then((r) => r.json());
      console.log(`Diagnóstico suscripción página ${p.name}:`, JSON.stringify(r1));
      const r2 = await fetch(`${GRAPH_BASE}/${GRAPH_VERSION}/${p.id}/subscribed_apps`, { headers: ph }).then((r) => r.json());
      console.log(`Diagnóstico apps de la página ${p.name}:`, JSON.stringify(r2));
    }
  } catch (e) {
    console.error('Diagnóstico falló:', e.message);
  }
}

if (require.main === module) {
  iniciarReglas();
  diagnostico();
  server.listen(PORT, () => {
    console.log(`Bot escuchando en el puerto ${PORT}`);
    if (!ACCESS_TOKEN) console.warn('Falta IG_ACCESS_TOKEN: no se podrá responder');
    if (!APP_SECRET) console.warn('Falta APP_SECRET: no se verifican las firmas de Meta');
  });
}

module.exports = { server, coincide, normalizar, buscarRegla, fijarReglas, limpiarReglas };
