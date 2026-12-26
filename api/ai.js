/* Nutri Gym · función serverless de IA (Vercel).
   Recibe { apiKey?, model, contents, generationConfig } y devuelve la
   respuesta de Google tal cual (mismo JSON).

   - Con apiKey en el body: la clave es del propio usuario; se usa y se olvida.
   - Sin apiKey: se usa la clave compartida (variable GEMINI_API_KEY de Vercel).
     Solo para cuentas de la app (Authorization: Bearer <sesión de Supabase>),
     con modelos de cuota amplia y un tope diario por cuenta (IA_LIMITE_DIARIO,
     40 por defecto; ver supabase/migracion_v2_6_ia_limite.sql).

   Node 18+ (fetch global). No usa dependencias. */

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://uyrhoxcdizondvakxoug.supabase.co';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || 'sb_publishable_gCimKRKCqDEdC-FT1xsJvQ_KNbXSNGs';
const GOOGLE = 'https://generativelanguage.googleapis.com/v1beta/models/';

/* Los "-lite" dan ~500 consultas gratis al día; si uno se agota, sigue el otro. */
const COMPARTIDOS = ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite'];

const limiteDiario = () => {
  const n = parseInt(process.env.IA_LIMITE_DIARIO, 10);
  return n > 0 ? n : 40;
};

/* Respaldo si aún no se corrió la migración: cuenta en memoria. Vercel reinicia
   la función cada tanto, así que es aproximado; el tope real lo pone usar_ia. */
const memoria = new Map();
function cabeEnMemoria(uid) {
  const dia = new Date().toISOString().slice(0, 10);
  const u = memoria.get(uid);
  const n = u && u.dia === dia ? u.n : 0;
  if (n >= limiteDiario()) return false;
  memoria.set(uid, { dia, n: n + 1 });
  return true;
}

/* 'ok' · 'sesion' (no es una cuenta válida) · 'limite' · 'error' (Supabase caído) */
async function permiso(token) {
  if (!token) return 'sesion';
  const headers = { apikey: SUPABASE_ANON_KEY, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  try {
    const r = await fetch(SUPABASE_URL + '/rest/v1/rpc/usar_ia', {
      method: 'POST', headers, body: JSON.stringify({ limite: limiteDiario() })
    });
    if (r.ok) return (await r.json()) === true ? 'ok' : 'limite';
    if (r.status === 401 || r.status === 403) return 'sesion';
    if (r.status !== 404) return 'error';
    const u = await fetch(SUPABASE_URL + '/auth/v1/user', { headers });
    if (!u.ok) return 'sesion';
    const { id } = await u.json();
    if (!id) return 'sesion';
    return cabeEnMemoria(id) ? 'ok' : 'limite';
  } catch (e) { return 'error'; }
}

const RECHAZO = {
  sesion: [401, 'Inicia sesión en la app para usar la IA.'],
  limite: [429, 'Llegaste al tope de análisis de hoy (app_limite_diario).'],
  error: [503, 'No pude comprobar tu cuenta. Intenta de nuevo en un momento.']
};

function llamarGoogle(modelo, clave, cuerpo) {
  return fetch(GOOGLE + encodeURIComponent(modelo) + ':generateContent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': clave },
    body: JSON.stringify(cuerpo)
  });
}

module.exports = async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  if (req.method === 'GET') {
    res.status(200).json({ ok: true });
    return;
  }
  if (req.method !== 'POST') {
    res.status(405).json({ error: { message: 'Método no permitido.' } });
    return;
  }

  const { apiKey, model, contents, generationConfig } = req.body || {};
  if (!model || !Array.isArray(contents)) {
    res.status(400).json({ error: { message: 'Faltan model o contents.' } });
    return;
  }

  let clave = String(apiKey || '').trim();
  let modelos = [String(model)];
  if (!clave) {
    clave = String(process.env.GEMINI_API_KEY || '').trim();
    if (!clave) {
      res.status(401).json({ error: { message: 'Falta tu API key de Gemini: pégala en Ajustes → IA.' } });
      return;
    }
    const token = String((req.headers && req.headers.authorization) || '').replace(/^Bearer\s+/i, '').trim();
    const p = await permiso(token);
    if (p !== 'ok') {
      const [status, message] = RECHAZO[p];
      res.status(status).json({ error: { message } });
      return;
    }
    modelos = COMPARTIDOS;
  }

  try {
    let r;
    for (const m of modelos) {
      r = await llamarGoogle(m, clave, { contents, generationConfig });
      if (r.status !== 429 && r.status !== 404) break;
    }
    const txt = await r.text();
    res.status(r.status);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.send(txt);
  } catch (e) {
    res.status(502).json({ error: { message: 'No se pudo contactar a Gemini. Intenta de nuevo.' } });
  }
};
