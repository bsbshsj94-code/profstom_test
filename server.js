'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const compression = require('compression');

// ---------- Настройки (переменные окружения) ----------
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHANNEL_ID = process.env.TELEGRAM_CHANNEL_ID; // @username канала или числовой id вида -100XXXXXXXXXX
const CHANNEL_URL = process.env.TELEGRAM_CHANNEL_URL || ''; // необязательно: ссылка для кнопки «Подписаться»
const PORT = process.env.PORT || 3000;
const INIT_DATA_MAX_AGE_SEC = Number(process.env.INIT_DATA_MAX_AGE_SECONDS) || 24 * 60 * 60;

if (!BOT_TOKEN || !CHANNEL_ID) {
  console.warn('[WARN] Не заданы TELEGRAM_BOT_TOKEN и/или TELEGRAM_CHANNEL_ID — доступ к вопросам будет закрыт.');
}

// ---------- Вопросы (загружаются один раз при старте) ----------
const PUBLIC_DIR = path.join(__dirname, 'public');
const QUESTIONS_PATH = path.join(PUBLIC_DIR, 'questions.json');
const QUESTIONS = JSON.parse(fs.readFileSync(QUESTIONS_PATH, 'utf8'));
console.log(`[INFO] Загружено вопросов: ${QUESTIONS.length}`);

// ---------- Проверка initData Telegram Mini App ----------
// https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
function validateInitData(initData) {
  if (!initData || typeof initData !== 'string') return null;

  const params = new URLSearchParams(initData);
  const receivedHash = params.get('hash');
  if (!receivedHash || !/^[0-9a-f]{64}$/i.test(receivedHash)) return null;
  params.delete('hash');

  const dataCheckString = Array.from(params.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const calculatedHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest();
  const receivedBuf = Buffer.from(receivedHash, 'hex');

  if (receivedBuf.length !== calculatedHash.length || !crypto.timingSafeEqual(receivedBuf, calculatedHash)) {
    return null;
  }

  const authDate = Number(params.get('auth_date'));
  if (!authDate) return null;
  const ageSec = Math.floor(Date.now() / 1000) - authDate;
  if (ageSec > INIT_DATA_MAX_AGE_SEC || ageSec < -60) return null;

  try {
    const user = JSON.parse(params.get('user') || 'null');
    if (!user || typeof user.id !== 'number') return null;
    return user;
  } catch (e) {
    return null;
  }
}

// ---------- Вызовы Telegram Bot API ----------
async function telegramApi(method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8000)
  });
  let data = null;
  try {
    data = await res.json();
  } catch (e) {}
  return data || { ok: false, description: `HTTP ${res.status}` };
}

// true / false — подписан ли пользователь; бросает ошибку, если Telegram ответил сбоем
async function isSubscribed(userId) {
  const data = await telegramApi('getChatMember', { chat_id: CHANNEL_ID, user_id: userId });

  if (!data.ok) {
    const description = String(data.description || '').toLowerCase();
    if (description.includes('user not found') || description.includes('participant_id_invalid')) {
      return false;
    }
    throw new Error(`getChatMember: ${data.description || 'unknown error'}`);
  }

  const member = data.result || {};
  if (['creator', 'administrator', 'member'].includes(member.status)) return true;
  if (member.status === 'restricted' && member.is_member === true) return true;
  return false; // left, kicked, restricted без участия
}

let cachedChannelUrl = CHANNEL_URL || '';
async function resolveChannelUrl() {
  if (cachedChannelUrl) return cachedChannelUrl;

  if (String(CHANNEL_ID).startsWith('@')) {
    cachedChannelUrl = `https://t.me/${String(CHANNEL_ID).slice(1)}`;
    return cachedChannelUrl;
  }

  try {
    const data = await telegramApi('getChat', { chat_id: CHANNEL_ID });
    if (data.ok && data.result) {
      if (data.result.username) {
        cachedChannelUrl = `https://t.me/${data.result.username}`;
      } else if (data.result.invite_link) {
        cachedChannelUrl = data.result.invite_link;
      }
    }
  } catch (e) {
    console.error('[ERROR] getChat:', e.message);
  }
  return cachedChannelUrl;
}

// ---------- Express ----------
const app = express();
app.disable('x-powered-by');
app.use(compression());

// Проверка работоспособности для Render
app.get('/healthz', (req, res) => res.type('text/plain').send('ok'));

// public/questions.json не отдаётся напрямую — только через /api/questions после проверки подписки
app.use((req, res, next) => {
  let decoded;
  try {
    decoded = decodeURIComponent(req.path);
  } catch (e) {
    return res.status(400).end();
  }
  const resolved = path.resolve(PUBLIC_DIR, '.' + path.posix.normalize('/' + decoded));
  if (resolved === QUESTIONS_PATH) return res.status(404).end();
  next();
});

// Клиентская часть
app.get('/', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});
app.use(express.static(PUBLIC_DIR, { index: false }));

// Вопросы: только для подписчиков канала
app.get('/api/questions', async (req, res) => {
  res.set('Cache-Control', 'no-store');

  if (!BOT_TOKEN || !CHANNEL_ID) {
    return res.status(500).json({ error: 'server_misconfigured' });
  }

  const auth = String(req.get('Authorization') || '');
  const initData = auth.startsWith('tma ') ? auth.slice(4) : '';
  const user = validateInitData(initData);
  if (!user) {
    return res.status(401).json({ error: 'invalid_init_data' });
  }

  try {
    const subscribed = await isSubscribed(user.id);
    if (!subscribed) {
      const channelUrl = await resolveChannelUrl();
      return res.status(403).json({ error: 'not_subscribed', channelUrl });
    }
    return res.json({ questions: QUESTIONS });
  } catch (e) {
    console.error('[ERROR]', e.message);
    return res.status(502).json({ error: 'telegram_api_error' });
  }
});

app.listen(PORT, () => {
  console.log(`[INFO] Сервер запущен на порту ${PORT}`);
});
