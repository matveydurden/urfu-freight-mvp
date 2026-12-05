// Адаптер уведомлений Telegram.
//  - мок (по умолчанию, нет TELEGRAM_BOT_TOKEN): сообщения пишутся в журнал driver_notifications и в память (outbox);
//  - бой (TELEGRAM_BOT_TOKEN задан): Bot API sendMessage; входящие /start <код> — через вебхук
//    (POST /api/driver/telegram/webhook, заголовок X-Telegram-Bot-Api-Secret-Token = TELEGRAM_WEBHOOK_SECRET)
//    или long polling (TELEGRAM_POLLING=1) для стенда без публичного адреса.
// Привязка: пользователь получает invite-код в PWA → пишет боту «/start КОД» (или открывает t.me/<бот>?start=КОД)
// → chat_id сохраняется в users.telegram_chat_id. ПДн в Telegram не уходят: только номер рейса, статус и суммы.
import { inviteCode } from '../lib/ids.mjs';

export const INVITE_TTL_MS = 24 * 3600e3;

export function createTelegramNotifier({ repo, cfg, fetchImpl = globalThis.fetch, log, clock } = {}) {
  const real = Boolean(cfg.telegramToken);
  const outbox = [];
  const nowMs = () => (clock?.nowMs ? clock.nowMs() : Date.now());
  let pollTimer = null;
  let pollOffset = 0;
  let stopped = false;

  async function api(method, body) {
    const url = `${cfg.telegramApiBase}/bot${cfg.telegramToken}/${method}`;
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), method === 'getUpdates' ? 35000 : 10000);
    try {
      const res = await fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctrl.signal });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.ok === false) throw Object.assign(new Error(data.description || `Telegram HTTP ${res.status}`), { statusCode: res.status });
      return data.result;
    } finally {
      clearTimeout(to);
    }
  }

  async function deliver(chatId, text) {
    if (!real) return { status: 'mock' };
    const r = await api('sendMessage', { chat_id: chatId, text, disable_web_page_preview: true });
    return { status: 'sent', providerMessageId: r?.message_id != null ? String(r.message_id) : null };
  }

  const notifier = {
    provider: real ? 'telegram' : 'mock',
    real,
    /** send({ userId | chatId, text, orderId, kind }) — интерфейс адаптера 'notify' ядра. */
    async send({ userId, chatId, text, orderId, kind = 'info' }) {
      const chat = chatId || (userId ? await repo.getUserChat(userId) : null);
      const entry = { userId: userId || null, chatId: chat, orderId: orderId || null, kind, text, provider: notifier.provider, at: new Date(nowMs()).toISOString() };
      if (!chat) {
        entry.status = 'no_chat';
      } else {
        try {
          Object.assign(entry, await deliver(chat, text));
        } catch (e) {
          entry.status = 'error';
          entry.error = e.message;
          log?.warn?.('telegram send failed', e.message);
        }
      }
      outbox.push(entry);
      if (outbox.length > 500) outbox.shift();
      await repo.logNotification(entry).catch((e) => log?.warn?.('notification log failed', e.message));
      return entry;
    },
    outbox: () => outbox.slice(),

    async createInvite(userId) {
      const code = inviteCode();
      const expiresAt = new Date(nowMs() + INVITE_TTL_MS);
      await repo.createInvite({ code, userId, expiresAt: expiresAt.toISOString() });
      return { code, expiresAt: expiresAt.toISOString(), deepLink: `https://t.me/${cfg.telegramBotName}?start=${code}`, botName: cfg.telegramBotName, mode: notifier.provider };
    },

    /** Обработка апдейта Bot API (вебхук, polling или мок). Возвращает { linked, userId?, reply }. */
    async handleUpdate(update) {
      const msg = update?.message || update?.edited_message;
      const chatId = msg?.chat?.id;
      const text = String(msg?.text || '').trim();
      if (!chatId || !text) return { linked: false, ignored: true };
      const m = text.match(/^\/start(?:@\w+)?\s+([A-Z0-9]{6,12})$/i) || text.match(/^([A-Z0-9]{8})$/i);
      if (!m) {
        const reply = text.startsWith('/stop')
          ? await unlink(chatId)
          : 'Чтобы получать уведомления о рейсах, откройте приложение водителя РейсКонтроль → «Telegram» и отправьте сюда код привязки.';
        await deliver(chatId, reply).catch(() => {});
        return { linked: false, reply };
      }
      const code = m[1].toUpperCase();
      const inv = await repo.getInvite(code);
      let reply;
      let linked = false;
      if (!inv) reply = 'Код не найден. Получите новый в приложении водителя.';
      else if (inv.used_at) reply = 'Этот код уже использован.';
      else if (new Date(inv.expires_at).getTime() < nowMs()) reply = 'Срок действия кода истёк. Получите новый в приложении.';
      else {
        await repo.useInvite(code, chatId);
        await repo.setUserChat(inv.user_id, chatId);
        linked = true;
        reply = 'Готово: уведомления РейсКонтроль подключены (назначение рейса, статусы, простой, споры). Отключить — /stop.';
      }
      await notifier.send({ chatId, userId: linked ? inv.user_id : null, text: reply, kind: 'link' });
      return { linked, userId: linked ? inv.user_id : null, reply };
    },

    startPolling() {
      if (!real || pollTimer) return false;
      stopped = false;
      const loop = async () => {
        if (stopped) return;
        try {
          const updates = await api('getUpdates', { offset: pollOffset, timeout: 30, allowed_updates: ['message'] });
          for (const u of updates || []) {
            pollOffset = u.update_id + 1;
            await notifier.handleUpdate(u).catch((e) => log?.warn?.('telegram update failed', e.message));
          }
        } catch (e) {
          log?.warn?.('telegram polling error', e.message);
          await new Promise((r) => setTimeout(r, 5000));
        }
        pollTimer = setTimeout(loop, 100);
      };
      pollTimer = setTimeout(loop, 0);
      return true;
    },
    stopPolling() { stopped = true; if (pollTimer) clearTimeout(pollTimer); pollTimer = null; },
  };

  async function unlink(chatId) {
    const u = await repo.getUserByChat(chatId);
    if (!u) return 'Этот чат не привязан.';
    await repo.setUserChat(u.id, null);
    return 'Уведомления отключены. Подключить снова — новый код в приложении.';
  }

  return notifier;
}
