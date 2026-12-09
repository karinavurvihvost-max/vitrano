const BOT_WEBHOOK_PATH = "/telegram/webhook";
const SESSION_TTL = 60 * 60;
const UPDATE_TTL = 24 * 60 * 60;
const VITRANO_URL = "https://vitrano-storefront-git.pages.dev/";
const MARKETMIX_URL = "https://t.me/marketmixua_bot";

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  });
}

async function digestHex(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function webhookSecret(token) {
  return (await digestHex(token + ":vitrano-webhook")).slice(0, 40);
}

async function telegram(env, method, payload = {}) {
  if (!env.BOT_TOKEN) throw new Error("BOT_TOKEN is not configured");
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error(`Telegram returned HTTP ${response.status}`);
  }
  if (!response.ok || !data.ok) {
    throw new Error(data.description || `Telegram API error ${response.status}`);
  }
  return data.result;
}

async function sendMessage(env, chatId, text, replyMarkup) {
  const payload = { chat_id: chatId, text };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return telegram(env, "sendMessage", payload);
}

function isAdmin(env, userId) {
  return Boolean(env.ADMIN_ID) && String(userId) === String(env.ADMIN_ID).trim();
}

async function getSession(env, userId) {
  return await env.STATE.get(`session:${userId}`, "json");
}

async function saveSession(env, userId, session) {
  await env.STATE.put(`session:${userId}`, JSON.stringify(session), {
    expirationTtl: SESSION_TTL
  });
}

async function deleteSession(env, userId) {
  await env.STATE.delete(`session:${userId}`);
}

function helpText() {
  return [
    "VITRANO Shop Assistant",
    "",
    "Надішліть /post, оберіть канал і колір кнопки магазину, потім надішліть фото товару з готовим описом.",
    "",
    "/post — створити публікацію",
    "/post_vitrano — швидка публікація у VITRANO",
    "/post_marketmix — швидка публікація у Market Mix",
    "/cancel — скасувати створення",
    "/id — показати ваш Telegram ID"
  ].join("\n");
}

function channelOptions(env) {
  return {
    "publish:vitrano": {
      channelId: env.CHANNEL_ID,
      channelName: "VITRANO",
      storeUrl: VITRANO_URL,
      button: "🛍 Відкрити VITRANO"
    },
    "publish:marketmix": {
      channelId: env.MARKETMIX_CHANNEL_ID,
      channelName: "Market Mix",
      storeUrl: MARKETMIX_URL,
      button: "🛒 Перейти в магазин"
    }
  };
}

async function handleCallback(env, callback) {
  const userId = callback.from?.id;
  const callbackId = callback.id;
  const chatId = callback.message?.chat?.id;
  const data = callback.data || "";

  if (!isAdmin(env, userId)) {
    await telegram(env, "answerCallbackQuery", {
      callback_query_id: callbackId,
      text: "Нет доступа."
    });
    return;
  }

  if (data.startsWith("color:")) {
    const style = data.slice("color:".length);
    if (!["primary", "success", "danger"].includes(style)) {
      await telegram(env, "answerCallbackQuery", {
        callback_query_id: callbackId,
        text: "Неизвестный цвет."
      });
      return;
    }
    const session = await getSession(env, userId);
    if (!session || session.stage !== "color") {
      await telegram(env, "answerCallbackQuery", {
        callback_query_id: callbackId,
        text: "Начните с команды /post."
      });
      return;
    }
    session.buttonStyle = style;
    session.stage = "photo";
    await saveSession(env, userId, session);
    const names = { primary: "синий", success: "зелёный", danger: "красный" };
    await telegram(env, "answerCallbackQuery", {
      callback_query_id: callbackId,
      text: "Цвет выбран."
    });
    await sendMessage(
      env,
      chatId,
      `Выбран ${names[style]} цвет кнопки. Теперь отправьте фото товара с готовым описанием в подписи.`
    );
    return;
  }

  const selected = channelOptions(env)[data];
  if (!selected) {
    await telegram(env, "answerCallbackQuery", { callback_query_id: callbackId });
    return;
  }
  if (!selected.channelId) {
    await telegram(env, "answerCallbackQuery", {
      callback_query_id: callbackId,
      text: "Этот канал ещё не настроен."
    });
    return;
  }

  await saveSession(env, userId, {
    stage: "color",
    channelId: selected.channelId,
    channelName: selected.channelName,
    storeUrl: selected.storeUrl,
    button: selected.button
  });
  await telegram(env, "answerCallbackQuery", {
    callback_query_id: callbackId,
    text: selected.channelName
  });
  await sendMessage(env, chatId, "Выберите цвет кнопки магазина:", {
    inline_keyboard: [
      [{ text: "🔵 Синий", callback_data: "color:primary" }],
      [{ text: "🟢 Зелёный", callback_data: "color:success" }],
      [{ text: "🔴 Красный", callback_data: "color:danger" }]
    ]
  });
}

async function handleMessage(env, message) {
  const chatId = message.chat?.id;
  const userId = message.from?.id;
  const text = (message.text || "").trim();
  const command = text ? text.split(/\s+/)[0].split("@")[0].toLowerCase() : "";

  if (isAdmin(env, userId)) {
    const origin = message.forward_origin || {};
    const forwardedChat = origin.type === "channel"
      ? origin.chat
      : message.forward_from_chat;
    if (forwardedChat?.type === "channel") {
      await sendMessage(
        env,
        chatId,
        `Канал: ${forwardedChat.title || "без названия"}\nЧисловой ID: ${forwardedChat.id}`
      );
      return;
    }
  }

  if (command === "/id") {
    await sendMessage(env, chatId, `Ваш Telegram ID: ${userId}`);
    return;
  }

  if (!isAdmin(env, userId)) {
    await sendMessage(env, chatId, "Этот бот предназначен для администратора магазина.");
    return;
  }

  if (command === "/start" || command === "/help") {
    await sendMessage(env, chatId, helpText());
    return;
  }

  if (command === "/cancel") {
    await deleteSession(env, userId);
    await sendMessage(env, chatId, "Создание публикации отменено.");
    return;
  }

  if (command === "/post") {
    await deleteSession(env, userId);
    const keyboard = [];
    if (env.CHANNEL_ID) {
      keyboard.push([{ text: "VITRANO", callback_data: "publish:vitrano" }]);
    }
    if (env.MARKETMIX_CHANNEL_ID) {
      keyboard.push([{ text: "MARKET MIX", callback_data: "publish:marketmix" }]);
    }
    if (keyboard.length === 0) {
      await sendMessage(env, chatId, "Каналы ещё не настроены. Добавьте CHANNEL_ID в настройках Worker.");
      return;
    }
    await sendMessage(env, chatId, "Где публикуем товар?", { inline_keyboard: keyboard });
    return;
  }

  if (command === "/post_vitrano" || command === "/post_marketmix") {
    const isVitrano = command === "/post_vitrano";
    const selected = isVitrano
      ? channelOptions(env)["publish:vitrano"]
      : channelOptions(env)["publish:marketmix"];
    if (!selected.channelId) {
      await sendMessage(
        env,
        chatId,
        `Канал ${selected.channelName} ещё не настроен.`
      );
      return;
    }
    await saveSession(env, userId, {
      stage: "photo",
      channelId: selected.channelId,
      channelName: selected.channelName,
      storeUrl: selected.storeUrl,
      button: selected.button,
      buttonStyle: "primary"
    });
    await sendMessage(
      env,
      chatId,
      `${selected.channelName}: отправьте фото товара с готовым описанием в подписи. Кнопка магазина будет добавлена автоматически.`
    );
    return;
  }

  const session = await getSession(env, userId);
  if (!session) {
    await sendMessage(env, chatId, "Отправьте /post, чтобы создать публикацию.");
    return;
  }

  if (session.stage === "photo") {
    const photos = message.photo || [];
    const caption = (message.caption || "").trim();
    if (photos.length === 0 || !caption) {
      await sendMessage(env, chatId, "Отправьте фото товара и добавьте описание в подписи к фото.");
      return;
    }
    if (caption.length > 1024) {
      await sendMessage(env, chatId, "Подпись слишком длинная. Сократите её до 1024 символов и отправьте фото повторно.");
      return;
    }

    const button = {
      text: session.button,
      url: session.storeUrl
    };
    if (session.buttonStyle) button.style = session.buttonStyle;

    try {
      await telegram(env, "sendPhoto", {
        chat_id: session.channelId,
        photo: photos[photos.length - 1].file_id,
        caption,
        reply_markup: { inline_keyboard: [[button]] }
      });
      await deleteSession(env, userId);
      await sendMessage(
        env,
        chatId,
        `Опубликовано в ${session.channelName}. Кнопка магазина добавлена автоматически.`
      );
    } catch (error) {
      console.error("Publishing failed:", error.message);
      await sendMessage(
        env,
        chatId,
        "Не удалось опубликовать. Проверьте, что бот является администратором канала и имеет право публиковать сообщения."
      );
    }
  }
}


async function resolveSecrets(env) {
  // Secrets Store bindings are asynchronous objects. Read the secret value with .get()
  // and pass only the resolved strings to the bot logic.
  const [BOT_TOKEN, ADMIN_ID, CHANNEL_ID, MARKETMIX_CHANNEL_ID] = await Promise.all([
    env.BOT_TOKEN?.get(),
    env.ADMIN_ID?.get(),
    env.CHANNEL_ID?.get(),
    env.MARKETMIX_CHANNEL_ID?.get()
  ]);
  return {
    STATE: env.STATE,
    BOT_TOKEN: BOT_TOKEN || "",
    ADMIN_ID: ADMIN_ID || "",
    CHANNEL_ID: CHANNEL_ID || "",
    MARKETMIX_CHANNEL_ID: MARKETMIX_CHANNEL_ID || ""
  };
}

async function configureWebhook(env, workerUrl) {
  const missing = ["BOT_TOKEN", "ADMIN_ID", "CHANNEL_ID"].filter((key) => !env[key]);
  if (missing.length) {
    return { configured: false, missing };
  }

  const tokenHash = await digestHex(env.BOT_TOKEN);
  const marker = `${workerUrl}:${tokenHash}`;
  const existing = await env.STATE.get("config:webhook-target");
  if (existing === marker) {
    return { configured: true, alreadyConfigured: true, webhookUrl: workerUrl + BOT_WEBHOOK_PATH };
  }

  const secretToken = await webhookSecret(env.BOT_TOKEN);
  await telegram(env, "setWebhook", {
    url: workerUrl + BOT_WEBHOOK_PATH,
    secret_token: secretToken,
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: false
  });
  await telegram(env, "setMyCommands", {
    commands: [
      { command: "start", description: "Открыть меню бота" },
      { command: "post", description: "Создать публикацию с выбором канала и цвета" },
      { command: "post_vitrano", description: "Опубликовать в VITRANO" },
      { command: "post_marketmix", description: "Опубликовать в Market Mix" },
      { command: "cancel", description: "Отменить публикацию" },
      { command: "id", description: "Показать Telegram ID" }
    ]
  });
  await env.STATE.put("config:webhook-target", marker);
  return { configured: true, alreadyConfigured: false, webhookUrl: workerUrl + BOT_WEBHOOK_PATH };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    let config;
    try {
      config = await resolveSecrets(env);
    } catch (error) {
      console.error("Secret Store read failed:", error.message);
      return json({ status: "error", error: "Не удалось прочитать секреты Cloudflare Secret Store." }, 503);
    }

    if (request.method === "GET" && url.pathname === "/") {
      return new Response(
        "VITRANO Telegram Publisher is running. Configure Worker secrets, then open /setup once.",
        { headers: { "content-type": "text/plain; charset=utf-8" } }
      );
    }

    if (request.method === "GET" && url.pathname === "/health") {
      const missing = ["BOT_TOKEN", "ADMIN_ID", "CHANNEL_ID"].filter((key) => !config[key]);
      return json({
        status: "ok",
        service: "vitrano-telegram-publisher",
        configured: missing.length === 0,
        missing,
        marketmixConfigured: Boolean(config.MARKETMIX_CHANNEL_ID)
      });
    }

    if (request.method === "GET" && url.pathname === "/setup") {
      try {
        const setup = await configureWebhook(config, url.origin);
        return json(setup, setup.configured ? 200 : 409);
      } catch (error) {
        console.error("Webhook setup failed:", error.message);
        return json({ configured: false, error: error.message || "Не удалось подключить Telegram webhook." }, 502);
      }
    }

    if (request.method !== "POST" || url.pathname !== BOT_WEBHOOK_PATH) {
      return new Response("Not found", { status: 404 });
    }

    if (!config.BOT_TOKEN || !config.ADMIN_ID || !config.STATE) {
      return new Response("Bot is not configured", { status: 503 });
    }

    const receivedSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
    const expectedSecret = await webhookSecret(config.BOT_TOKEN);
    if (receivedSecret !== expectedSecret) {
      return new Response("Forbidden", { status: 403 });
    }

    let update;
    try {
      update = await request.json();
    } catch {
      return json({ ok: false, error: "Invalid JSON" }, 400);
    }

    if (Number.isInteger(update.update_id)) {
      const updateKey = `update:${update.update_id}`;
      const seen = await env.STATE.get(updateKey);
      if (seen) return json({ ok: true, duplicate: true });
      await env.STATE.put(updateKey, "1", { expirationTtl: UPDATE_TTL });
    }

    try {
      if (update.callback_query) {
        await handleCallback(config, update.callback_query);
      } else if (update.message) {
        await handleMessage(config, update.message);
      }
    } catch (error) {
      console.error("Update handling failed:", error.message);
      // Return 200 after catching application errors to avoid an endless Telegram retry loop.
    }

    return json({ ok: true });
  }
};
