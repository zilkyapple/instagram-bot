// Prueba local: simula a Meta (avisos firmados) y a la API de Instagram (servidor falso). Sin base de datos.
const http = require('node:http');
const crypto = require('node:crypto');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const llamadas = [];
let sigue = false;
const falso = http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => (b += c));
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.method === 'GET') {
      return res.end(JSON.stringify({ username: 'ulises', name: 'Ulises', is_user_follow_business: sigue }));
    }
    llamadas.push({ path: req.url, body: JSON.parse(b || '{}'), auth: req.headers.authorization });
    res.end('{"recipient_id":"1","message_id":"m"}');
  });
});

const reglas = {
  respuesta_por_defecto: '¡Hola! Gracias por escribirnos',
  horas_entre_respuestas_por_defecto: 12,
  palabras_clave: [
    { id: 'precio', nombre: 'Precio', donde: ['dm', 'comentario'], palabras: ['precio', 'cuanto sale'], respuesta_dm: ['Te paso los precios'], respuesta_publica: ['¡Te escribí! {username}'] },
    { id: 'guion', nombre: 'Guion', donde: ['comentario'], modo: 'palabra_completa', palabras: ['guion'], publicaciones: ['REEL1'],
      respuesta_dm: ['¡Hola {username}! Tocá el botón'], respuesta_publica: ['¡Listo, mirá tu DM!'], boton_texto: 'Quiero la plantilla',
      pedir_seguir: true, seguir_texto: 'Seguime primero', seguir_boton: 'Ya te sigo', no_sigue_texto: 'Todavía no',
      enlace_texto: 'Acá la tenés', enlace_url: 'https://ejemplo.com/plantilla', enlace_boton: 'Abrir plantilla',
      seguimiento: { activo: true, minutos: 1, texto: '¿Pudiste abrirla?' }, etiquetas: ['guion'] },
  ],
};
const tmp = path.join(os.tmpdir(), `reglas-prueba-${process.pid}.json`);
fs.writeFileSync(tmp, JSON.stringify(reglas));
const SECRET = 'secreto-prueba';
Object.assign(process.env, {
  APP_SECRET: SECRET, VERIFY_TOKEN: 'mi-palabra', IG_ACCESS_TOKEN: 'TOKEN', RULES_PATH: tmp,
  SEND_NODE: 'YO', URL_PUBLICA: 'https://bot.test', PANEL_CLAVE: 'clave-prueba',
});
delete process.env.DATABASE_URL;

const espera = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  await new Promise((r) => falso.listen(0, r));
  process.env.GRAPH_BASE = `http://127.0.0.1:${falso.address().port}`;
  const { server, coincide, fijarReglas, limpiarReglas, revisarPendientes, almacen } = require('./server.js');
  fijarReglas(limpiarReglas(reglas));
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;

  assert(coincide('Hola, ¿PRECIO?', { modo: 'contiene', palabras: ['precio'] }));
  assert(coincide('precio', { modo: 'exacto', palabras: ['Precio'] }));
  assert(!coincide('precios', { modo: 'palabra_completa', palabras: ['precio'] }));
  assert(coincide('info por favor', { modo: 'empieza_con', palabras: ['info'] }));

  let r = await fetch(`${base}/webhook?hub.mode=subscribe&hub.verify_token=mi-palabra&hub.challenge=123`);
  assert.strictEqual(await r.text(), '123');

  const enviar = async (obj, firmar = true) => {
    const raw = JSON.stringify(obj);
    const sig = 'sha256=' + crypto.createHmac('sha256', firmar ? SECRET : 'otra').update(raw).digest('hex');
    return fetch(`${base}/webhook`, { method: 'POST', body: raw, headers: { 'x-hub-signature-256': sig, 'content-type': 'application/json' } });
  };
  const dm = (de, mid, text) => ({ object: 'instagram', entry: [{ id: 'YO', messaging: [{ sender: { id: de }, recipient: { id: 'YO' }, message: { mid, text } }] }] });
  const boton = (de, payload, mid) => ({ object: 'instagram', entry: [{ id: 'YO', messaging: [{ sender: { id: de }, recipient: { id: 'YO' }, postback: { mid, title: 'x', payload } }] }] });
  const coment = (id, text, de, media, username) => ({ object: 'instagram', entry: [{ id: 'YO', changes: [{ field: 'comments', value: { id, text, from: { id: de, username }, media: { id: media } } }] }] });
  const ultima = () => llamadas[llamadas.length - 1];
  const tomar = async (n) => { await espera(150); const x = llamadas.splice(0); assert.strictEqual(x.length, n, `esperaba ${n} llamadas y hubo ${x.length}: ${JSON.stringify(x)}`); return x; };

  r = await enviar({ object: 'instagram', entry: [] }, false);
  assert.strictEqual(r.status, 401);

  // 1) DM con palabra: responde texto. Repetido: no duplica.
  await enviar(dm('C1', 'm1', 'Hola cuánto sale?'));
  await enviar(dm('C1', 'm1', 'Hola cuánto sale?'));
  let x = await tomar(1);
  assert.deepStrictEqual(x[0].body.recipient, { id: 'C1' });
  assert.strictEqual(x[0].body.message.text, 'Te paso los precios');
  assert(x[0].path.startsWith('/v25.0/YO/messages'));

  // 2) DM sin palabra: respuesta general una sola vez
  await enviar(dm('C2', 'm2', 'buenas'));
  await enviar(dm('C2', 'm2b', 'sigo acá'));
  x = await tomar(1);
  assert(x[0].body.message.text.includes('Gracias'));

  // 3) Comentario "guion" en otro reel: no pasa nada (solo vale en REEL1)
  await enviar(coment('K0', 'guion!', 'C3', 'OTRO', 'ana'));
  await tomar(0);

  // 4) Comentario "guion" en REEL1: DM privado con botón + respuesta pública
  await enviar(coment('K1', 'GUION', 'C3', 'REEL1', 'ana'));
  x = await tomar(2);
  assert.deepStrictEqual(x[0].body.recipient, { comment_id: 'K1' });
  const p1 = x[0].body.message.attachment.payload;
  assert.strictEqual(p1.template_type, 'button');
  assert.strictEqual(p1.text, '¡Hola @ana! Tocá el botón');
  assert.deepStrictEqual(p1.buttons[0], { type: 'postback', title: 'Quiero la plantilla', payload: 'F|guion|BTN' });
  assert.strictEqual(x[1].path, '/v25.0/K1/replies');

  // 5) Toca el botón sin seguir: le pide que siga
  sigue = false;
  await enviar(boton('C3', 'F|guion|BTN', 'b1'));
  x = await tomar(1);
  assert.strictEqual(x[0].body.message.attachment.payload.text, 'Seguime primero');
  assert.strictEqual(x[0].body.message.attachment.payload.buttons[0].payload, 'F|guion|SIGO');

  // 6) Dice "ya te sigo" pero no sigue: avisa
  await enviar(boton('C3', 'F|guion|SIGO', 'b2'));
  x = await tomar(1);
  assert.strictEqual(x[0].body.message.attachment.payload.text, 'Todavía no');

  // 7) Ahora sí sigue: le llega el link rastreado
  sigue = true;
  await enviar(boton('C3', 'F|guion|SIGO', 'b3'));
  x = await tomar(1);
  const p3 = x[0].body.message.attachment.payload;
  assert.strictEqual(p3.text, 'Acá la tenés');
  assert.deepStrictEqual(p3.buttons[0], { type: 'web_url', url: 'https://bot.test/l/guion?c=C3', title: 'Abrir plantilla' });

  // 8) Clic en el link: redirige y cuenta
  r = await fetch(`${base}/l/guion?c=C3`, { redirect: 'manual' });
  assert.strictEqual(r.status, 302);
  assert.strictEqual(r.headers.get('location'), 'https://ejemplo.com/plantilla');

  // 9) El seguimiento quedó programado; lo adelantamos y se manda
  const pend = almacen._mem.pendientes.filter((p) => p.estado === 'pendiente');
  assert.strictEqual(pend.length, 1);
  pend[0].enviar_en = new Date(Date.now() - 1000).toISOString();
  await revisarPendientes();
  x = await tomar(1);
  assert.strictEqual(x[0].body.message.text, '¿Pudiste abrirla?');

  // 10) Si contesta antes del seguimiento, se cancela
  await almacen.programar('C3', 'guion', 'otro seguimiento', 0);
  await enviar(dm('C3', 'm9', 'gracias!!'));
  await espera(150);
  llamadas.splice(0);
  await revisarPendientes();
  await tomar(0);

  // 11) Contacto con etiqueta y estadísticas
  const c3 = await almacen.contacto('C3');
  assert.deepStrictEqual(c3.etiquetas, ['guion']);
  assert.strictEqual(c3.username, 'ana');
  assert.strictEqual(c3.sigue, true);
  const st = await almacen.estadisticas();
  assert.strictEqual(st.guion.clic, 1);
  assert.strictEqual(st.guion.entregado, 1);
  assert.strictEqual(st.guion.no_sigue, 1);

  // 12) Panel protegido y exportación
  r = await fetch(`${base}/api/contactos`);
  assert.strictEqual(r.status, 401);
  const auth = { Authorization: 'Basic ' + Buffer.from('x:clave-prueba').toString('base64') };
  r = await fetch(`${base}/api/contactos.csv`, { headers: auth });
  const csv = await r.text();
  assert(csv.includes('@ana') && csv.includes('guion'));
  r = await fetch(`${base}/api/contactos/C3`, { method: 'PUT', headers: auth, body: JSON.stringify({ etiquetas: ['vip', 'guion'] }) });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual((await almacen.contacto('C3')).etiquetas, ['vip', 'guion']);

  void ultima;
  console.log('TODAS LAS PRUEBAS PASARON');
  server.close(); falso.close();
  fs.unlinkSync(tmp);
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
