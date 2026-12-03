// Guarda las reglas en la base de datos (Neon/Postgres) usando su API HTTP, sin dependencias.
// Si no hay DATABASE_URL, usa el archivo reglas.json (sirve para pruebas, pero en Render se pierde al reiniciar).
const fs = require('node:fs');
const path = require('node:path');

// Acepta la conexión aunque venga con texto alrededor (por ejemplo psql '...' o DATABASE_URL="...")
const encontrada = (process.env.DATABASE_URL || '').match(/postgres(?:ql)?:\/\/[^\s'"`]+/);
const DATABASE_URL = encontrada ? encontrada[0] : '';
if (process.env.DATABASE_URL && !DATABASE_URL && process.env.DATABASE_URL !== 'PEGAR_ACA') {
  console.warn('DATABASE_URL no tiene una conexión válida (debería empezar con postgresql://)');
}
const RULES_PATH = process.env.RULES_PATH || path.join(__dirname, 'reglas.json');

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
    body: JSON.stringify({ query, params }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Base de datos ${res.status}: ${data.message || JSON.stringify(data)}`);
  return data.rows || [];
}

function leerArchivo() {
  try {
    return JSON.parse(fs.readFileSync(RULES_PATH, 'utf8'));
  } catch {
    return { palabras_clave: [] };
  }
}

async function leer(clave) {
  if (!DATABASE_URL) return clave === 'reglas' ? leerArchivo() : null;
  const filas = await sql('SELECT valor::text AS valor FROM config WHERE clave = $1', [clave]);
  return filas.length ? JSON.parse(filas[0].valor) : null;
}

async function guardar(clave, valor) {
  if (!DATABASE_URL) {
    if (clave === 'reglas') fs.writeFileSync(RULES_PATH, JSON.stringify(valor, null, 2));
    return;
  }
  await sql(
    `INSERT INTO config (clave, valor, actualizado) VALUES ($1, $2::jsonb, now())
     ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor, actualizado = now()`,
    [clave, JSON.stringify(valor)]
  );
}

module.exports = { leer, guardar, leerArchivo, usaBase: () => Boolean(DATABASE_URL) };
