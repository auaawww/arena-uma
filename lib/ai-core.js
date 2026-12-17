'use strict';
/**
 * Ядро серверной функции «Арена Ума».
 * Принимает { prompt, tier } от игры, вызывает Yandex AI Studio (OpenAI-совместимый API)
 * и возвращает { data: <JSON-объект от модели> }. Никаких оффлайн-заглушек:
 * при любой ошибке возвращается код ошибки, а игра показывает «Проверьте интернет и попробуйте снова».
 */
const crypto = require('crypto');

const BASE = (process.env.YANDEX_BASE_URL || 'https://ai.api.cloud.yandex.net/v1').replace(/\/$/, '');
const MODEL_MAIN = process.env.YANDEX_MODEL || 'yandexgpt/latest';
const MODEL_FAST = process.env.YANDEX_MODEL_FAST || MODEL_MAIN;
const MAX_PROMPT = 14000;
const DAILY_LIMIT = Number(process.env.DAILY_LIMIT) || 250;     // запросов к ИИ в сутки на пользователя
const MINUTE_LIMIT = Number(process.env.MINUTE_LIMIT) || 20;    // запросов в минуту на пользователя
const TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS) || 28000;

// Лимиты хранятся в памяти инстанса: это «лучшее из возможного» без базы данных.
const hits = new Map();
function rateLimit(key) {
  const now = Date.now();
  const day = Math.floor(now / 864e5);
  let h = hits.get(key);
  if (!h || h.day !== day) { h = { day, n: 0, t: [] }; hits.set(key, h); }
  h.t = h.t.filter((x) => now - x < 60000);
  if (h.n >= DAILY_LIMIT) return 'day';
  if (h.t.length >= MINUTE_LIMIT) return 'minute';
  h.n++; h.t.push(now);
  if (hits.size > 5000) hits.clear();
  return null;
}

// Проверка подписи Telegram WebApp initData (включается, если задан TELEGRAM_BOT_TOKEN).
function checkInitData(initData, botToken) {
  if (!initData) return null;
  const p = new URLSearchParams(initData);
  const hash = p.get('hash');
  if (!hash) return null;
  p.delete('hash');
  const dcs = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const calc = crypto.createHmac('sha256', secret).update(dcs).digest('hex');
  if (calc.length !== hash.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(calc), Buffer.from(hash))) return null;
  const age = Date.now() / 1000 - Number(p.get('auth_date') || 0);
  if (!(age < 86400)) return null;
  let id = 'tg';
  try { id = String(JSON.parse(p.get('user') || '{}').id || 'tg'); } catch (e) { /* ignore */ }
  return id;
}

function extractJson(text) {
  const t = String(text || '').replace(/```json|```/gi, '').trim();
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(t.slice(a, b + 1)); } catch (e) { return null; }
}

async function callYandex(model, prompt, folder, apiKey, authScheme) {
  const ac = new AbortController();
  const to = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    return await fetch(`${BASE}/chat/completions`, {
      method: 'POST',
      signal: ac.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `${authScheme} ${apiKey}`,
        'OpenAI-Project': folder,
      },
      body: JSON.stringify({
        model: model.startsWith('gpt://') ? model : `gpt://${folder}/${model}`,
        temperature: 0.7,
        max_tokens: 700,
        messages: [
          { role: 'system', content: 'Ты отвечаешь строго одним валидным JSON-объектом на русском языке, без пояснений и без markdown.' },
          { role: 'user', content: prompt },
        ],
      }),
    });
  } finally { clearTimeout(to); }
}

async function askModel(prompt, tier) {
  const apiKey = process.env.YANDEX_API_KEY;
  const folder = process.env.YANDEX_FOLDER_ID;
  const model = tier === 'quick' ? MODEL_FAST : MODEL_MAIN;
  let res = await callYandex(model, prompt, folder, apiKey, 'Bearer');
  if (res.status === 401 || res.status === 403) res = await callYandex(model, prompt, folder, apiKey, 'Api-Key');
  return res;
}

async function handle({ method, headers, body }) {
  headers = headers || {};
  if (method === 'OPTIONS') return { status: 204, body: '' };
  if (method !== 'POST') return { status: 405, body: { error: 'method_not_allowed' } };
  if (!process.env.YANDEX_API_KEY || !process.env.YANDEX_FOLDER_ID) {
    return { status: 500, body: { error: 'server_not_configured' } };
  }

  let payload;
  try { payload = typeof body === 'string' ? JSON.parse(body || '{}') : body || {}; } catch (e) { return { status: 400, body: { error: 'bad_request' } }; }
  const prompt = payload.prompt;
  if (typeof prompt !== 'string' || !prompt.trim()) return { status: 400, body: { error: 'bad_request' } };
  if (prompt.length > MAX_PROMPT) return { status: 413, body: { error: 'prompt_too_long' } };

  let who = 'ip:' + String(headers['x-forwarded-for'] || headers['x-nf-client-connection-ip'] || 'anon').split(',')[0].trim();
  if (process.env.TELEGRAM_BOT_TOKEN) {
    const id = checkInitData(headers['x-tg-init-data'], process.env.TELEGRAM_BOT_TOKEN);
    if (!id) return { status: 401, body: { error: 'unauthorized' } };
    who = 'tg:' + id;
  }
  const limited = rateLimit(who);
  if (limited) return { status: 429, body: { error: 'rate_limit', kind: limited } };

  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await askModel(prompt, payload.tier);
      if (res.status === 429) return { status: 429, body: { error: 'upstream_rate_limit' } };
      if (!res.ok) return { status: 502, body: { error: 'upstream_error', status: res.status } };
      const j = await res.json();
      const text = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
      const data = extractJson(text);
      if (data) return { status: 200, body: { data } };
    }
    return { status: 502, body: { error: 'bad_json' } };
  } catch (e) {
    return { status: 504, body: { error: 'timeout_or_network' } };
  }
}

module.exports = { handle, extractJson, checkInitData };
