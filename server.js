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

// ---------- Reglas (mensajes editables) ----------
const RULES_PATH = process.env.RULES_PATH || path.join(__dirname, 'reglas.json');
function cargarReglas() {
  try {
    return JSON.parse(fs.readFileSync(RULES_PATH, 'utf8'));
  } catch (e) {
    console.error('No pude leer reglas.json:', e.message);
    return { palabras_clave: [] };
  }
}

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

function buscarRegla(texto, donde) {
  const reglas = cargarReglas();
  return (reglas.palabras_clave || []).find(
    (r) => r.activa !== false && (!r.donde || r.donde.includes(donde)) && coincide(texto, r)
  );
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

const elegir = (v) => (Array.isArray(v) ? v[Math.floor(Math.random() * v.length)] : v);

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
  if (!respuesta) {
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
  await enviarDM(ev.sender.id, elegir(respuesta));
}

async function procesarComentario(valor, miId) {
  if (!valor || !valor.id) return;
  if (valor.from?.id === miId) return; // no respondernos a nosotros mismos
  if (valor.parent_id) return;         // solo comentarios principales, no respuestas
  if (yaVisto(`c_${valor.id}`)) return;

  const regla = buscarRegla(valor.text, 'comentario');
  if (!regla) return;
  if (regla.publicaciones && regla.publicaciones.length && !regla.publicaciones.includes(valor.media?.id)) return;
  console.log(`Comentario de @${valor.from?.username}: "${valor.text}" -> regla ${regla.nombre}`);
  if (regla.respuesta_dm) await respuestaPrivada(valor.id, elegir(regla.respuesta_dm));
  if (regla.respuesta_publica) await respuestaPublica(valor.id, elegir(regla.respuesta_publica));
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
  diagnostico();
  server.listen(PORT, () => {
    console.log(`Bot escuchando en el puerto ${PORT}`);
    if (!ACCESS_TOKEN) console.warn('Falta IG_ACCESS_TOKEN: no se podrá responder');
    if (!APP_SECRET) console.warn('Falta APP_SECRET: no se verifican las firmas de Meta');
  });
}

module.exports = { server, coincide, normalizar };
