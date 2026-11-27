// Prueba local: simula a Meta (avisos firmados) y a la API de Instagram (servidor falso).
const http = require('node:http');
const crypto = require('node:crypto');
const assert = require('node:assert');

const llamadas = [];
const falso = http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => (b += c));
  req.on('end', () => {
    llamadas.push({ path: req.url, body: JSON.parse(b || '{}'), auth: req.headers.authorization });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"recipient_id":"1","message_id":"m"}');
  });
});

const SECRET = 'secreto-prueba';
process.env.APP_SECRET = SECRET;
process.env.VERIFY_TOKEN = 'mi-palabra';
process.env.IG_ACCESS_TOKEN = 'TOKEN';

const espera = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  await new Promise((r) => falso.listen(0, r));
  process.env.GRAPH_BASE = `http://127.0.0.1:${falso.address().port}`;
  const { server, coincide } = require('./server.js');
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;

  // modos de coincidencia
  assert(coincide('Hola, ¿PRECIO?', { modo: 'contiene', palabras: ['precio'] }));
  assert(coincide('precio', { modo: 'exacto', palabras: ['Precio'] }));
  assert(!coincide('precios', { modo: 'palabra_completa', palabras: ['precio'] }));
  assert(coincide('mandame el link', { modo: 'palabra_completa', palabras: ['link'] }));
  assert(coincide('info por favor', { modo: 'empieza_con', palabras: ['info'] }));

  // verificación del webhook
  let r = await fetch(`${base}/webhook?hub.mode=subscribe&hub.verify_token=mi-palabra&hub.challenge=123`);
  assert.strictEqual(await r.text(), '123');
  r = await fetch(`${base}/webhook?hub.mode=subscribe&hub.verify_token=mal&hub.challenge=123`);
  assert.strictEqual(r.status, 403);

  const enviar = async (obj, firmar = true) => {
    const raw = JSON.stringify(obj);
    const sig = 'sha256=' + crypto.createHmac('sha256', firmar ? SECRET : 'otra').update(raw).digest('hex');
    return fetch(`${base}/webhook`, { method: 'POST', body: raw, headers: { 'x-hub-signature-256': sig, 'content-type': 'application/json' } });
  };

  // firma falsa -> rechazado
  r = await enviar({ object: 'instagram', entry: [] }, false);
  assert.strictEqual(r.status, 401);

  // DM con palabra clave
  await enviar({ object: 'instagram', entry: [{ id: 'YO', messaging: [{ sender: { id: 'CLIENTE1' }, recipient: { id: 'YO' }, message: { mid: 'm1', text: 'Hola cuánto sale?' } }] }] });
  // mismo aviso repetido -> no responde dos veces
  await enviar({ object: 'instagram', entry: [{ id: 'YO', messaging: [{ sender: { id: 'CLIENTE1' }, recipient: { id: 'YO' }, message: { mid: 'm1', text: 'Hola cuánto sale?' } }] }] });
  // DM sin palabra clave -> respuesta por defecto
  await enviar({ object: 'instagram', entry: [{ id: 'YO', messaging: [{ sender: { id: 'CLIENTE2' }, recipient: { id: 'YO' }, message: { mid: 'm2', text: 'buenas' } }] }] });
  // segundo mensaje sin palabra clave del mismo cliente -> no repite la respuesta por defecto
  await enviar({ object: 'instagram', entry: [{ id: 'YO', messaging: [{ sender: { id: 'CLIENTE2' }, recipient: { id: 'YO' }, message: { mid: 'm2b', text: 'sigo acá' } }] }] });
  // eco de nuestro propio mensaje -> ignorado
  await enviar({ object: 'instagram', entry: [{ id: 'YO', messaging: [{ sender: { id: 'YO' }, recipient: { id: 'CLIENTE2' }, message: { mid: 'm3', text: 'x', is_echo: true } }] }] });
  // comentario con palabra clave -> DM privado + respuesta pública
  await enviar({ object: 'instagram', entry: [{ id: 'YO', changes: [{ field: 'comments', value: { id: 'C1', text: 'PRECIO', from: { id: 'CLIENTE3', username: 'ana' }, media: { id: 'POST1' } } }] }] });
  // comentario sin palabra clave -> nada
  await enviar({ object: 'instagram', entry: [{ id: 'YO', changes: [{ field: 'comments', value: { id: 'C2', text: 'qué lindo', from: { id: 'CLIENTE4' }, media: { id: 'POST1' } } }] }] });
  // comentario nuestro -> nada
  await enviar({ object: 'instagram', entry: [{ id: 'YO', changes: [{ field: 'comments', value: { id: 'C3', text: 'precio', from: { id: 'YO' }, media: { id: 'POST1' } } }] }] });

  await espera(300);
  console.log(JSON.stringify(llamadas, null, 1));
  assert.strictEqual(llamadas.length, 4, 'deberían ser 4 llamadas a Instagram');
  assert.deepStrictEqual(llamadas[0].body.recipient, { id: 'CLIENTE1' });
  assert(llamadas[0].body.message.text.includes('precios'));
  assert(llamadas[0].path.startsWith('/v25.0/me/messages'));
  assert.strictEqual(llamadas[0].auth, 'Bearer TOKEN');
  assert(llamadas[1].body.message.text.includes('Gracias por escribirnos'));
  assert.deepStrictEqual(llamadas[2].body.recipient, { comment_id: 'C1' });
  assert.strictEqual(llamadas[3].path, '/v25.0/C1/replies');

  for (const p of ['/privacidad', '/borrar-datos', '/']) {
    r = await fetch(base + p);
    assert.strictEqual(r.status, 200, p);
  }
  console.log('\nTODAS LAS PRUEBAS PASARON');
  server.close(); falso.close();
}
main().catch((e) => { console.error(e); process.exit(1); });
