const express = require('express');
const crypto = require('crypto');
const path = require('path');

const BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const CHANNEL_ID = (process.env.TELEGRAM_CHANNEL_ID || '').trim();
// Необязательная переменная: ссылка на подписку (нужна для закрытых каналов)
const CHANNEL_URL = (process.env.TELEGRAM_CHANNEL_URL || '').trim();
const PORT = process.env.PORT || 3000;
const INIT_DATA_MAX_AGE_SEC = 24 * 60 * 60;

const PUBLIC_DIR = path.join(__dirname, 'public');
const fs = require("fs");
const questionPaths = [
  path.join(PUBLIC_DIR, 'questions.json'),
  path.join(__dirname, 'public', 'questions.json'),
  path.join(__dirname, '..', 'public', 'questions.json'),
  path.join(process.cwd(), 'public', 'questions.json'),
  path.join(__dirname, 'questions.json')
];
const questionsFile = questionPaths.find((p) => fs.existsSync(p));
if (!questionsFile) {
  throw new Error('Не найден questions.json ни по одному пути: ' + questionPaths.join(', '));
}
const questions = JSON.parse(fs.readFileSync(questionsFile, 'utf8'));

if (!BOT_TOKEN || !CHANNEL_ID) {
  console.warn('ВНИМАНИЕ: не заданы TELEGRAM_BOT_TOKEN и/или TELEGRAM_CHANNEL_ID. Тест будет недоступен.');
}

/** Проверка подписи initData (см. документацию Telegram Mini Apps). Возвращает user или null. */
function validateInitData(initData) {
  if (!initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) return null;
  params.delete('hash');

  const dataCheckString = [...params.entries()]
    .map(([key, value]) => `${key}=${value}`)
    .sort()
    .join('\n');

  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const expected = crypto.createHmac('sha256', secret).update(dataCheckString).digest();
  if (!crypto.timingSafeEqual(expected, Buffer.from(hash, 'hex'))) return null;

  const authDate = Number(params.get('auth_date'));
  if (!authDate || Date.now() / 1000 - authDate > INIT_DATA_MAX_AGE_SEC) return null;

  try {
    const user = JSON.parse(params.get('user'));
    return user && user.id ? user : null;
  } catch {
    return null;
  }
}

async function telegramApi(method, query) {
  const url = `https://api.telegram.org/bot${BOT_TOKEN}/${method}?${new URLSearchParams(query)}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
  return response.json();
}

async function isSubscribed(userId) {
  const data = await telegramApi('getChatMember', { chat_id: CHANNEL_ID, user_id: String(userId) });
  if (!data.ok) {
    // Пользователь никогда не был в канале
    if (/user not found|participant_id_invalid|member not found/i.test(data.description || '')) return false;
    throw new Error(`getChatMember: ${data.description}`);
  }
  const { status, is_member: isMember } = data.result;
  return ['creator', 'administrator', 'member'].includes(status) || (status === 'restricted' && isMember === true);
}

let cachedChannelUrl = '';
async function getChannelUrl() {
  if (CHANNEL_URL) return CHANNEL_URL;
  if (CHANNEL_ID.startsWith('@')) return `https://t.me/${CHANNEL_ID.slice(1)}`;
  if (cachedChannelUrl) return cachedChannelUrl;
  try {
    const data = await telegramApi('getChat', { chat_id: CHANNEL_ID });
    if (data.ok) {
      cachedChannelUrl = data.result.username
        ? `https://t.me/${data.result.username}`
        : data.result.invite_link || '';
    }
  } catch (err) {
    console.error('getChat:', err.message);
  }
  return cachedChannelUrl;
}

const app = express();
app.disable('x-powered-by');

// Вопросы отдаются только через /api/questions: прямой доступ к файлу закрыт
app.use((req, res, next) => {
  let decoded;
  try {
    decoded = decodeURIComponent(req.path);
  } catch {
    return res.sendStatus(400);
  }
  if (path.posix.basename(decoded.replace(/\\/g, '/')).toLowerCase() === 'questions.json') {
    return res.sendStatus(404);
  }
  next();
});

app.get('/api/questions', async (req, res) => {
  res.set('Cache-Control', 'no-store');

  if (!BOT_TOKEN || !CHANNEL_ID) {
    return res.status(500).json({ error: 'server_not_configured' });
  }

  const [scheme, initData] = (req.get('Authorization') || '').split(' ');
  const user = scheme === 'tma' ? validateInitData(initData) : null;
  if (!user) {
    return res.status(401).json({ error: 'invalid_init_data' });
  }

  try {
    if (!(await isSubscribed(user.id))) {
      return res.status(403).json({ error: 'not_subscribed', channelUrl: await getChannelUrl() });
    }
    res.json({ questions });
  } catch (err) {
    // Токен в лог не попадает: выводим только текст ошибки
    console.error('Ошибка проверки подписки:', err.message);
    res.status(502).json({ error: 'check_failed' });
  }
});

app.use(express.static(PUBLIC_DIR));
app.get('/', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));

app.listen(PORT, '0.0.0.0', () => console.log(`Сервер запущен на порту ${PORT}, вопросов: ${questions.length}`));
