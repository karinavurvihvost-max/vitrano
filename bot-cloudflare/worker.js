const BOT_WEBHOOK_PATH = "/telegram/webhook";
const API_BASE = "https://vitrano-storefront-git.pages.dev";
const STORE_BASE = "https://vitrano-storefront-git.pages.dev";
const WORKER_BASE = "https://vitrano-telegram-publisher.nord-tobacco-market.workers.dev";
const SESSION_TTL = 60 * 60;
const DRAFT_TTL = 60 * 60 * 24 * 30;
const EVENT_TTL = 60 * 60 * 24 * 90;
const UPDATE_TTL = 60 * 60 * 24;
const CATALOG_CHECK_INTERVAL = 30 * 60 * 1000;
const ORDER_STATUS_LABELS = {
  new: "Нове",
  checking: "Перевірка",
  confirmed: "Підтверджено",
  sent_to_supplier: "Передано постачальнику",
  shipped: "Відправлено",
  delivered: "Доставлено",
  cancelled: "Скасовано",
  returned: "Повернення"
};
const TEMPLATE_LABELS = {
  standard: "Звичайна публікація",
  promo: "Акція",
  new: "Новинка",
  set: "Набір"
};
const ROLE_LABELS = {
  publisher: "Публікатор",
  moderator: "Модератор",
  analyst: "Аналітик",
  order_manager: "Менеджер замовлень"
};

function json(data, status) {
  return new Response(JSON.stringify(data, null, 2), {
    status: status || 200,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  });
}

function escapeHtml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function cleanText(value, maxLength) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, maxLength || 500);
}

function formatMoney(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return "—";
  return new Intl.NumberFormat("uk-UA", { maximumFractionDigits: 2 }).format(amount) + " грн";
}

async function digestHex(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), function (b) {
    return b.toString(16).padStart(2, "0");
  }).join("");
}

async function webhookSecret(token) {
  return (await digestHex(token + ":vitrano-webhook")).slice(0, 40);
}

async function resolveSecrets(env) {
  const values = await Promise.all([
    env.BOT_TOKEN && env.BOT_TOKEN.get(),
    env.ADMIN_ID && env.ADMIN_ID.get(),
    env.CHANNEL_ID && env.CHANNEL_ID.get(),
    env.MARKETMIX_CHANNEL_ID && env.MARKETMIX_CHANNEL_ID.get()
  ]);
  return {
    STATE: env.STATE,
    BOT_TOKEN: values[0] || "",
    ADMIN_ID: values[1] || "",
    CHANNEL_ID: values[2] || "",
    MARKETMIX_CHANNEL_ID: values[3] || ""
  };
}

async function telegram(env, method, payload) {
  if (!env.BOT_TOKEN) throw new Error("BOT_TOKEN is not configured");
  const response = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/" + method, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload || {})
  });
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error("Telegram returned HTTP " + response.status);
  }
  if (!response.ok || !data.ok) {
    throw new Error(data.description || ("Telegram API error " + response.status));
  }
  return data.result;
}

async function sendMessage(env, chatId, text, replyMarkup, options) {
  const payload = Object.assign({
    chat_id: chatId,
    text: text
  }, options || {});
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return telegram(env, "sendMessage", payload);
}

async function sendPhoto(env, chatId, photo, caption, replyMarkup, options) {
  const payload = Object.assign({
    chat_id: chatId,
    photo: photo,
    caption: caption
  }, options || {});
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return telegram(env, "sendPhoto", payload);
}

function isOwner(env, userId) {
  return Boolean(env.ADMIN_ID) && String(userId) === String(env.ADMIN_ID).trim();
}

async function getAdmins(env) {
  return (await env.STATE.get("config:admins", "json")) || {};
}

async function getRole(env, userId) {
  if (isOwner(env, userId)) return "owner";
  const admins = await getAdmins(env);
  return admins[String(userId)] || "";
}

function canRole(role, permission) {
  if (role === "owner") return true;
  if (permission === "publish") return role === "publisher" || role === "moderator";
  if (permission === "approve") return role === "publisher";
  if (permission === "orders") return role === "order_manager" || role === "analyst";
  if (permission === "analytics") return role === "analyst" || role === "order_manager";
  if (permission === "drafts") return role === "publisher" || role === "moderator";
  return false;
}

async function can(env, userId, permission) {
  return canRole(await getRole(env, userId), permission);
}

async function requirePermission(env, userId, chatId, permission) {
  if (await can(env, userId, permission)) return true;
  await sendMessage(env, chatId, "У вас немає дозволу для цієї дії. Зверніться до власника бота.");
  return false;
}

async function getSession(env, userId) {
  return env.STATE.get("session:" + userId, "json");
}

async function saveSession(env, userId, session) {
  await env.STATE.put("session:" + userId, JSON.stringify(session), { expirationTtl: SESSION_TTL });
}

async function deleteSession(env, userId) {
  await env.STATE.delete("session:" + userId);
}

async function getDraft(env, draftId) {
  return env.STATE.get("draft:" + draftId, "json");
}

async function saveDraft(env, draft) {
  draft.updatedAt = new Date().toISOString();
  await env.STATE.put("draft:" + draft.id, JSON.stringify(draft), { expirationTtl: DRAFT_TTL });
}

async function listKeys(env, prefix, maxItems) {
  const result = [];
  let cursor;
  do {
    const page = await env.STATE.list({ prefix: prefix, limit: Math.min(1000, maxItems || 100) , cursor: cursor });
    result.push.apply(result, page.keys || []);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor && result.length < (maxItems || 100));
  return result.slice(0, maxItems || 100);
}

async function apiRequest(env, pathname, options) {
  const headers = Object.assign({ "accept": "application/json", "x-telegram-bot-token": env.BOT_TOKEN }, (options && options.headers) || {});
  const response = await fetch(API_BASE + pathname, Object.assign({
    method: "GET",
    headers: headers,
    cache: "no-store",
    signal: AbortSignal.timeout(15000)
  }, options || {}, { headers: headers }));
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error("VITRANO API returned an invalid response.");
  }
  if (!response.ok) {
    throw new Error(data.error || ("VITRANO API HTTP " + response.status));
  }
  return data;
}

async function fetchCatalog(query, offset) {
  const params = new URLSearchParams();
  params.set("limit", "24");
  params.set("offset", String(offset || 0));
  if (query) params.set("q", cleanText(query, 80));
  const response = await fetch(API_BASE + "/api/products?" + params.toString(), {
    method: "GET",
    cache: "no-store",
    headers: { "accept": "application/json" },
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error("Каталог відповів помилкою HTTP " + response.status);
  const data = await response.json();
  if (!Array.isArray(data.products)) throw new Error("Не вдалося прочитати список товарів.");
  return data;
}

async function fetchCategories() {
  const response = await fetch(API_BASE + "/api/categories", {
    method: "GET",
    cache: "no-store",
    headers: { "accept": "application/json" },
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw new Error("Не вдалося завантажити категорії.");
  const data = await response.json();
  return Array.isArray(data.categories) ? data.categories : [];
}

function availableOffers(product) {
  return (product.offers || []).filter(function (offer) {
    return offer && offer.id && offer.availability === "available" && Number(offer.retail_price) > 0;
  });
}

function activePromotionPrice(product, basePrice) {
  const promo = Number(product.promo_price);
  if (!(promo > 0 && promo < Number(basePrice || 0))) return Number(basePrice) || 0;
  const now = Date.now();
  const start = product.promotion_start ? new Date(product.promotion_start).getTime() : 0;
  const end = product.promotion_end ? new Date(product.promotion_end).getTime() : Infinity;
  if ((start && now < start) || (end && now > end)) return Number(basePrice) || 0;
  return promo;
}

function imageList(product) {
  const list = [];
  if (product.main_image_url) list.push(product.main_image_url);
  (Array.isArray(product.image_urls) ? product.image_urls : []).forEach(function (url) {
    if (url && !list.includes(url)) list.push(url);
  });
  return list.filter(function (url) {
    return typeof url === "string" && url.startsWith("https://");
  }).slice(0, 10);
}

function buildCatalogCaption(product, offer, template, locale) {
  const russian = locale === "ru";
  const name = escapeHtml(cleanText(product.name, 120));
  const description = escapeHtml(cleanText(product.description, 420));
  const category = Array.isArray(product.categories) && product.categories.length
    ? cleanText(product.categories[0].name || product.categories[0], 50)
    : "";
  const basePrice = Number(offer.retail_price) || 0;
  const price = activePromotionPrice(product, basePrice);
  const inPromo = price < basePrice;
  let label = "";
  if (template === "promo") label = russian ? "🔥 <b>АКЦИЯ VITRANO</b>\n" : "🔥 <b>АКЦІЯ VITRANO</b>\n";
  if (template === "new") label = russian ? "✨ <b>НОВИНКА</b>\n" : "✨ <b>НОВИНКА</b>\n";
  if (template === "set") label = russian ? "🎁 <b>НАБОР</b>\n" : "🎁 <b>НАБІР</b>\n";
  let priceLine = "💰 <b>" + formatMoney(price) + "</b>";
  if (inPromo || template === "promo") {
    priceLine = "💰 <s>" + formatMoney(basePrice) + "</s>  <b>" + formatMoney(price) + "</b>";
  }
  const stockLabel = russian ? "В НАЛИЧИИ" : "В НАЯВНОСТІ";
  const orderLabel = russian
    ? "Заказ оформляется на сайте VITRANO."
    : "Замовлення оформлюється на сайті VITRANO.";
  const parts = [
    label + "🛍 <b>" + name + "</b>",
    description,
    priceLine,
    "✅ <b>" + stockLabel + "</b> · " + escapeHtml(cleanText(offer.supplier_name || (russian ? "Склад" : "Склад"), 40))
  ];
  if (category) parts.push("#VITRANO #" + category.replace(/[^\p{L}\p{N}_]+/gu, "_"));
  parts.push("<i>" + orderLabel + "</i>");
  return parts.filter(Boolean).join("\n\n").slice(0, 1024);
}

function buildManualCaption(caption, template, locale) {
  const russian = locale === "ru";
  const safeCaption = escapeHtml(cleanText(caption, 900));
  const labels = russian ? {
    standard: "",
    promo: "🔥 <b>АКЦИЯ</b>\n",
    new: "✨ <b>НОВИНКА</b>\n",
    set: "🎁 <b>НАБОР</b>\n"
  } : {
    standard: "",
    promo: "🔥 <b>АКЦІЯ</b>\n",
    new: "✨ <b>НОВИНКА</b>\n",
    set: "🎁 <b>НАБІР</b>\n"
  };
  return (labels[template] || "") + safeCaption;
}

function trackedProductUrl(productId, channel) {
  return WORKER_BASE + "/go/" + encodeURIComponent(productId) + "?channel=" + encodeURIComponent(channel || "vitrano");
}

function storeUrlForDraft(draft) {
  if (draft.product && draft.channel === "vitrano") return trackedProductUrl(draft.product.id, "vitrano");
  if (draft.channel === "marketmix") return "https://t.me/marketmixua_bot";
  return STORE_BASE;
}

function draftButtonMarkup(draftId, canPublish, galleryCount) {
  const rows = [];
  if (canPublish) rows.push([{ text: "✅ ОПУБЛІКУВАТИ", callback_data: "preview:publish:" + draftId }]);
  rows.push([
    { text: "💾 ЗБЕРЕГТИ ЧЕРНЕТКУ", callback_data: "preview:draft:" + draftId },
    { text: "🕒 ЗАПЛАНУВАТИ", callback_data: "preview:schedule:" + draftId }
  ]);
  if (galleryCount > 1) rows.push([{ text: "🖼 ГАЛЕРЕЯ: УВІМКНУТИ", callback_data: "preview:gallery:" + draftId }]);
  rows.push([{ text: "❌ СКАСУВАТИ", callback_data: "preview:cancel:" + draftId }]);
  return { inline_keyboard: rows };
}

async function sendDraftPreview(env, userId, draft) {
  const role = await getRole(env, userId);
  const isPublisher = canRole(role, "approve");
  const images = draft.images || [];
  const photo = draft.photoFileId || images[0] || "";
  const caption = draft.captionHtml || escapeHtml(draft.captionText || "");
  const template = TEMPLATE_LABELS[draft.template] || "Публікація";
  const details = "\n\n<em>Попередній перегляд · " + escapeHtml(template) + "</em>";
  const fullCaption = (caption + details).slice(0, 1024);
  const markup = draftButtonMarkup(draft.id, isPublisher, images.length);
  if (photo) {
    return sendPhoto(env, userId, photo, fullCaption, markup, { parse_mode: "HTML" });
  }
  return sendMessage(env, userId, fullCaption, markup, { parse_mode: "HTML" });
}

async function publishDraft(env, draftId) {
  const draft = await getDraft(env, draftId);
  if (!draft) throw new Error("Чернетку не знайдено.");
  if (draft.status === "published") return { alreadyPublished: true, draft: draft };
  const lockKey = "publish-lock:" + draftId;
  if (await env.STATE.get(lockKey)) throw new Error("Публікація вже виконується. Перевірте канал за хвилину.");
  await env.STATE.put(lockKey, "1", { expirationTtl: 90 });
  try {
    const chatId = draft.channelId;
    if (!chatId) throw new Error("Для каналу не налаштований ID.");
    const button = {
      text: "🛒 ЗАМОВИТИ",
      url: storeUrlForDraft(draft),
      style: "primary"
    };
    let publishedMessage;
    if (draft.gallery === true && Array.isArray(draft.images) && draft.images.length > 1) {
      const media = draft.images.slice(0, 10).map(function (url, index) {
        const item = { type: "photo", media: url };
        if (index === 0) {
          item.caption = draft.captionHtml;
          item.parse_mode = "HTML";
        }
        return item;
      });
      await telegram(env, "sendMediaGroup", { chat_id: chatId, media: media });
      publishedMessage = await sendMessage(env, chatId, "🛒 <b>ЗАМОВИТИ</b>", {
        inline_keyboard: [[button]]
      }, { parse_mode: "HTML" });
    } else {
      const photo = draft.photoFileId || (draft.images || [])[0];
      if (photo) {
        publishedMessage = await sendPhoto(env, chatId, photo, draft.captionHtml || draft.captionText || "", {
          inline_keyboard: [[button]]
        }, draft.parseMode === "HTML" ? { parse_mode: "HTML" } : {});
      } else {
        publishedMessage = await sendMessage(env, chatId, draft.captionHtml || draft.captionText || "", {
          inline_keyboard: [[button]]
        }, draft.parseMode === "HTML" ? { parse_mode: "HTML" } : {});
      }
    }
    draft.status = "published";
    draft.publishedAt = new Date().toISOString();
    draft.messageId = publishedMessage.message_id;
    draft.galleryButtonMessage = draft.gallery === true;
    await saveDraft(env, draft);
    const record = {
      draftId: draft.id,
      productId: draft.product ? draft.product.id : "",
      offerId: draft.offer ? draft.offer.id : "",
      channel: draft.channel,
      channelId: chatId,
      messageId: publishedMessage.message_id,
      isGalleryButton: draft.gallery === true,
      template: draft.template,
      locale: draft.locale || "uk",
      captionHtml: draft.captionHtml || draft.captionText || "",
      productName: draft.product ? draft.product.name : "Ручна публікація",
      createdAt: draft.publishedAt,
      currentPrice: draft.offer ? Number(draft.offer.retail_price) : null,
      availability: "available"
    };
    await env.STATE.put("published:" + draft.id, JSON.stringify(record), { expirationTtl: EVENT_TTL });
    if (record.productId) {
      await env.STATE.put("product-name:" + String(record.productId), JSON.stringify({ name: record.productName }), { expirationTtl: EVENT_TTL });
    }
    await env.STATE.put("pub:" + draft.id, JSON.stringify({
      draftId: draft.id, productId: record.productId, channel: draft.channel, createdAt: draft.publishedAt
    }), { expirationTtl: EVENT_TTL });
    const count = Number(await env.STATE.get("analytics:published")) || 0;
    await env.STATE.put("analytics:published", String(count + 1));
    return { published: true, draft: draft, message: publishedMessage };
  } finally {
    await env.STATE.delete(lockKey);
  }
}

async function saveCatalogDraft(env, userId, session, product, offer) {
  const images = imageList(product);
  const locale = (await env.STATE.get("config:locale")) || "uk";
  const id = crypto.randomUUID();
  const draft = {
    id: id,
    ownerId: String(userId),
    channel: session.channel,
    channelId: session.channelId,
    template: session.template || "standard",
    locale: locale,
    product: {
      id: product.id,
      sku: product.sku,
      name: product.name,
      slug: product.slug,
      description: product.description,
      categories: product.categories,
      promo_price: product.promo_price,
      promotion_start: product.promotion_start,
      promotion_end: product.promotion_end
    },
    offer: {
      id: offer.id,
      supplier_name: offer.supplier_name,
      retail_price: Number(offer.retail_price),
      availability: offer.availability
    },
    images: images,
    captionHtml: buildCatalogCaption(product, offer, session.template || "standard", locale),
    captionText: "",
    status: "draft",
    gallery: false,
    parseMode: "HTML",
    createdAt: new Date().toISOString()
  };
  await saveDraft(env, draft);
  await env.STATE.put("product-name:" + String(product.id), JSON.stringify({ name: product.name }), { expirationTtl: EVENT_TTL });
  return draft;
}

async function sendChannelSelection(env, chatId) {
  const buttons = [];
  if (env.CHANNEL_ID) buttons.push([{ text: "VITRANO · КАТАЛОГ", callback_data: "channel:vitrano" }]);
  if (env.MARKETMIX_CHANNEL_ID) buttons.push([{ text: "MARKET MIX · РУЧНА ПУБЛІКАЦІЯ", callback_data: "channel:marketmix" }]);
  if (!buttons.length) {
    await sendMessage(env, chatId, "Канали ще не налаштовані. Перевірте CHANNEL_ID та MARKETMIX_CHANNEL_ID у Secret Store.");
    return;
  }
  await sendMessage(env, chatId, "Де створюємо публікацію?", { inline_keyboard: buttons });
}

async function sendTemplateSelection(env, chatId) {
  await sendMessage(env, chatId, "Оберіть шаблон публікації:", {
    inline_keyboard: [
      [{ text: "🛍 Звичайний товар", callback_data: "template:standard" }],
      [{ text: "🔥 Акція", callback_data: "template:promo" }],
      [{ text: "✨ Новинка", callback_data: "template:new" }],
      [{ text: "🎁 Набір", callback_data: "template:set" }]
    ]
  });
}

async function showCatalogResults(env, chatId, userId, query, offset) {
  const data = await fetchCatalog(query, offset);
  const products = (data.products || []).filter(function (product) {
    return availableOffers(product).length > 0;
  });
  const session = (await getSession(env, userId)) || {};
  session.stage = "search";
  session.query = query;
  session.offset = offset || 0;
  session.results = products.slice(0, 10);
  await saveSession(env, userId, session);
  if (!products.length) {
    await sendMessage(env, chatId, "Не знайшов товарів із позначкою «В наявності». Спробуйте іншу назву або артикул.");
    return;
  }
  const buttons = products.slice(0, 10).map(function (product) {
    const offer = availableOffers(product)[0];
    const name = cleanText(product.name, 45);
    return [{ text: name + " · " + formatMoney(offer.retail_price), callback_data: "p:" + product.id }];
  });
  if (Number(data.totalCount) > (offset || 0) + 24) {
    buttons.push([{ text: "➡️ ЩЕ ТОВАРИ", callback_data: "search:more" }]);
  }
  await sendMessage(env, chatId, "Результати каталогу (" + (data.totalCount || products.length) + "). Оберіть товар:", {
    inline_keyboard: buttons
  });
}

async function showOfferSelection(env, chatId, userId, product) {
  const offers = availableOffers(product);
  if (!offers.length) {
    await sendMessage(env, chatId, "Для цього товару зараз немає складу з підтвердженою наявністю. Публікацію не створено.");
    return;
  }
  const session = await getSession(env, userId);
  session.stage = "offer";
  session.selectedProduct = product;
  session.results = undefined;
  await saveSession(env, userId, session);
  const buttons = offers.slice(0, 5).map(function (offer) {
    return [{
      text: cleanText(offer.supplier_name || "Склад", 30) + " · " + formatMoney(offer.retail_price),
      callback_data: "o:" + offer.id
    }];
  });
  await sendMessage(env, chatId, "Обрати склад і ціну для товару «" + cleanText(product.name, 80) + "»:", {
    inline_keyboard: buttons
  });
}

async function createManualDraft(env, userId, session, message) {
  const photos = message.photo || [];
  const caption = cleanText(message.caption, 900);
  if (!photos.length || !caption) {
    await sendMessage(env, message.chat.id, "Надішліть фото товару з описом у підписі до фотографії.");
    return;
  }
  const locale = (await env.STATE.get("config:locale")) || "uk";
  const id = crypto.randomUUID();
  const draft = {
    id: id,
    ownerId: String(userId),
    channel: session.channel,
    channelId: session.channelId,
    template: session.template || "standard",
    locale: locale,
    photoFileId: photos[photos.length - 1].file_id,
    captionText: caption,
    captionHtml: buildManualCaption(caption, session.template || "standard", locale),
    parseMode: "HTML",
    images: [],
    gallery: false,
    status: "draft",
    createdAt: new Date().toISOString()
  };
  await saveDraft(env, draft);
  await deleteSession(env, userId);
  await sendDraftPreview(env, userId, draft);
}

async function orderApiRequest(env, method, path, body) {
  const options = {
    method: method,
    headers: {
      "accept": "application/json",
      "content-type": "application/json",
      "x-telegram-bot-token": env.BOT_TOKEN
    },
    cache: "no-store",
    signal: AbortSignal.timeout(12000)
  };
  if (body) options.body = JSON.stringify(body);
  const response = await fetch(API_BASE + path, options);
  let data;
  try { data = await response.json(); } catch { throw new Error("API замовлень повернув некоректну відповідь."); }
  if (!response.ok) throw new Error(data.error || ("API замовлень HTTP " + response.status));
  return data;
}

function orderCardText(order) {
  const items = Array.isArray(order.items) ? order.items : [];
  const itemLines = items.slice(0, 8).map(function (item) {
    return "• " + escapeHtml(cleanText(item.name, 70)) + " × " + Number(item.quantity || 1);
  });
  return "📦 <b>Замовлення №" + escapeHtml(order.order_number) + "</b>\n"
    + "Статус: <b>" + escapeHtml(ORDER_STATUS_LABELS[order.status] || order.status) + "</b>\n"
    + "Склад: " + escapeHtml(order.warehouse_name || "—") + "\n"
    + "Сума: <b>" + formatMoney(order.subtotal) + "</b>\n\n"
    + itemLines.join("\n");
}

async function sendOrderCard(env, chatId, order) {
  const buttons = [];
  if (order.status === "new" || order.status === "checking") {
    buttons.push([
      { text: "✅ Підтвердити", callback_data: "order:" + order.id + ":confirmed" },
      { text: "⛔ Скасувати", callback_data: "order:" + order.id + ":cancelled" }
    ]);
  } else if (order.status === "confirmed") {
    buttons.push([{ text: "📦 Передати постачальнику", callback_data: "order:" + order.id + ":sent_to_supplier" }]);
  } else if (order.status === "sent_to_supplier") {
    buttons.push([{ text: "🚚 Позначити відправленим", callback_data: "order:" + order.id + ":shipped" }]);
  }
  await sendMessage(env, chatId, orderCardText(order), buttons.length ? { inline_keyboard: buttons } : null, { parse_mode: "HTML" });
}

async function notifyOrderAdmins(env, order) {
  if (order && order.id) {
    const marker = "order:notified:" + String(order.id);
    if (await env.STATE.get(marker)) return true;
  }
  const admins = await getAdmins(env);
  const recipients = new Set([String(env.ADMIN_ID)]);
  Object.keys(admins).forEach(function (id) {
    if (canRole(admins[id], "orders")) recipients.add(String(id));
  });
  let activeRecipients = 0;
  let delivered = false;
  for (const chatId of recipients) {
    try {
      const settings = await getNotificationPreferences(env, chatId);
      if (settings.orders === false) continue;
      activeRecipients += 1;
      await sendOrderCard(env, chatId, order);
      delivered = true;
    } catch (error) {
      console.error("Order notification failed for an admin:", error.message);
    }
  }
  if (activeRecipients === 0 || delivered) {
    if (order && order.id) {
      await env.STATE.put("order:notified:" + String(order.id), "1", { expirationTtl: EVENT_TTL });
    }
    return true;
  }
  return false;
}

async function showOrders(env, chatId) {
  const data = await orderApiRequest(env, "GET", "/api/bot/orders?recent=1&limit=10");
  const orders = Array.isArray(data.orders) ? data.orders : [];
  if (!orders.length) {
    await sendMessage(env, chatId, "За останню добу нових активних замовлень немає.");
    return;
  }
  await sendMessage(env, chatId, "Останні замовлення VITRANO (" + orders.length + "):");
  for (const order of orders) await sendOrderCard(env, chatId, order);
}

async function showStats(env, chatId) {
  const summaryResult = await orderApiRequest(env, "GET", "/api/bot/summary");
  const summary = summaryResult.summary || {};
  const sourceRows = Array.isArray(summaryResult.sources_7d) ? summaryResult.sources_7d : [];
  const sourceText = sourceRows.length
    ? sourceRows.map(function (item) {
        const label = item.source === "direct" ? "Прямі переходи / без UTM" : cleanText(item.source, 60);
        return "• " + escapeHtml(label) + " — " + Number(item.orders || 0) + " замовл., " + formatMoney(item.revenue || 0);
      }).join("\\n")
    : "Поки немає даних про джерела замовлень.";
  const clickKeys = await listKeys(env, "click:", 1000);
  const productCounts = {};
  let clicks7d = 0;
  const since = Date.now() - 7 * 24 * 60 * 60 * 1000;
  for (const item of clickKeys) {
    const event = await env.STATE.get(item.name, "json");
    if (!event) continue;
    if (new Date(event.createdAt).getTime() >= since) clicks7d += 1;
    const key = event.productName || "Товар";
    productCounts[key] = (productCounts[key] || 0) + 1;
  }
  const top = Object.entries(productCounts).sort(function (a, b) { return b[1] - a[1]; }).slice(0, 5);
  const topText = top.length
    ? top.map(function (pair, index) { return (index + 1) + ". " + escapeHtml(pair[0]) + " — " + pair[1] + " кліків"; }).join("\\n")
    : "Поки немає переходів із кнопок Telegram.";
  const published = Number(await env.STATE.get("analytics:published")) || 0;
  const text = "📊 <b>АНАЛІТИКА VITRANO</b>\\n\\n"
    + "Публікацій через бота: <b>" + published + "</b>\\n"
    + "Кліків по кнопці за 7 днів: <b>" + clicks7d + "</b>\\n"
    + "Замовлень за 7 днів: <b>" + Number(summary.orders_7d || 0) + "</b>\\n"
    + "Очікують обробки: <b>" + Number(summary.currently_pending || 0) + "</b>\\n"
    + "Сума замовлень за 7 днів: <b>" + formatMoney(summary.revenue_7d || 0) + "</b>\\n\\n"
    + "<b>Замовлення за джерелом за 7 днів:</b>\\n" + sourceText + "\\n\\n"
    + "<b>Популярні товари за кліками:</b>\\n" + topText;
  await sendMessage(env, chatId, text, null, { parse_mode: "HTML" });
}

async function showDrafts(env, chatId) {
  const keys = await listKeys(env, "draft:", 40);
  const drafts = [];
  for (const key of keys) {
    const draft = await getDraft(env, key.name.slice("draft:".length));
    if (draft && (draft.status === "draft" || draft.status === "needs_approval")) drafts.push(draft);
  }
  drafts.sort(function (a, b) { return String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)); });
  if (!drafts.length) {
    await sendMessage(env, chatId, "Чернеток поки немає. Створіть нову публікацію командою /post.");
    return;
  }
  await sendMessage(env, chatId, "Чернетки (" + drafts.length + "):");
  for (const draft of drafts.slice(0, 10)) {
    const title = draft.product ? draft.product.name : (draft.captionText || "Ручна публікація").slice(0, 50);
    const label = draft.status === "needs_approval" ? " · очікує підтвердження" : "";
    await sendMessage(env, chatId, escapeHtml(title) + label, {
      inline_keyboard: [[
        { text: "👁 Переглянути", callback_data: "draft:view:" + draft.id },
        { text: "✅ Опублікувати", callback_data: "draft:publish:" + draft.id }
      ],[
        { text: "🕒 Запланувати", callback_data: "draft:schedule:" + draft.id },
        { text: "🗑 Видалити", callback_data: "draft:delete:" + draft.id }
      ]]
    }, { parse_mode: "HTML" });
  }
}

async function showSchedules(env, chatId) {
  const keys = await listKeys(env, "scheduled:", 50);
  const scheduled = [];
  for (const key of keys) {
    const item = await env.STATE.get(key.name, "json");
    if (item) scheduled.push(item);
  }
  scheduled.sort(function (a, b) { return new Date(a.runAt) - new Date(b.runAt); });
  if (!scheduled.length) {
    await sendMessage(env, chatId, "Запланованих публікацій немає. Їх можна додати з попереднього перегляду поста.");
    return;
  }
  for (const item of scheduled.slice(0, 15)) {
    const draft = await getDraft(env, item.draftId);
    const title = draft && draft.product ? draft.product.name : "Публікація";
    await sendMessage(env, chatId,
      "🕒 " + escapeHtml(title) + "\n" + escapeHtml(new Date(item.runAt).toLocaleString("uk-UA", { timeZone: "Europe/Kyiv" })),
      { inline_keyboard: [[{ text: "Скасувати", callback_data: "schedule:cancel:" + item.keyId }]] },
      { parse_mode: "HTML" }
    );
  }
}

async function listPublishedPosts(env, chatId) {
  const keys = await listKeys(env, "published:", 50);
  const entries = [];
  for (const key of keys) {
    const value = await env.STATE.get(key.name, "json");
    if (value) entries.push(value);
  }
  entries.sort(function (a, b) { return String(b.createdAt).localeCompare(String(a.createdAt)); });
  if (!entries.length) {
    await sendMessage(env, chatId, "Опублікованих через цього бота постів поки немає.");
    return;
  }
  for (const post of entries.slice(0, 10)) {
    await sendMessage(env, chatId, escapeHtml(post.productName || "Публікація") + "\n" + escapeHtml(new Date(post.createdAt).toLocaleString("uk-UA")),
      { inline_keyboard: [
        [{ text: "✏️ РЕДАГУВАТИ ТЕКСТ", callback_data: "posted:edit:" + post.draftId }],
        [{ text: "🔄 ОНОВИТИ ЦІНУ/НАЯВНІСТЬ", callback_data: "posted:refresh:" + post.draftId }]
      ] },
      { parse_mode: "HTML" }
    );
  }
}

async function replacePublishedCaption(env, draftId, nextCaptionText) {
  const record = await env.STATE.get("published:" + draftId, "json");
  if (!record || !record.channelId || !record.messageId) throw new Error("Опублікований пост не знайдено.");
  const plain = String(nextCaptionText || "").trim().slice(0, 900);
  if (!plain) throw new Error("Текст публікації не може бути порожнім.");
  const captionHtml = escapeHtml(plain);
  const draft = await getDraft(env, draftId);
  const photo = draft && (draft.photoFileId || (draft.images || [])[0]);
  let buttonUrl = STORE_BASE;
  if (record.channel === "vitrano" && record.productId) {
    buttonUrl = trackedProductUrl(record.productId, "vitrano");
  } else if (record.channel === "marketmix") {
    buttonUrl = "https://t.me/marketmixua_bot";
  }
  const replyMarkup = { inline_keyboard: [[{ text: "🛒 ЗАМОВИТИ", url: buttonUrl, style: "primary" }]] };
  const payload = {
    chat_id: record.channelId,
    message_id: record.messageId,
    parse_mode: "HTML",
    reply_markup: replyMarkup
  };
  if (record.isGalleryButton) {
    payload.text = captionHtml;
    await telegram(env, "editMessageText", payload);
  } else if (photo) {
    payload.caption = captionHtml;
    await telegram(env, "editMessageCaption", payload);
  } else {
    payload.text = captionHtml;
    await telegram(env, "editMessageText", payload);
  }
  record.captionHtml = captionHtml;
  record.updatedAt = new Date().toISOString();
  await env.STATE.put("published:" + draftId, JSON.stringify(record), { expirationTtl: EVENT_TTL });
  if (draft) {
    draft.captionText = plain;
    draft.captionHtml = captionHtml;
    await saveDraft(env, draft);
  }
  return record;
}

async function updatePublishedPost(env, record, product, offer) {
  const available = offer.availability === "available";
  const nextPrice = activePromotionPrice(product, Number(offer.retail_price));
  const caption = buildCatalogCaption(product, offer, record.template, record.locale || "uk");
  let nextCaption = caption;
  if (!available) {
    nextCaption = record.locale === "ru"
      ? caption.replace("✅ <b>В НАЛИЧИИ</b>", "⛔ <b>НЕТ В НАЛИЧИИ</b>")
      : caption.replace("✅ <b>В НАЯВНОСТІ</b>", "⛔ <b>НЕМАЄ В НАЯВНОСТІ</b>");
    nextCaption = nextCaption.slice(0, 1024);
  }
  if (record.isGalleryButton) {
    await telegram(env, "editMessageText", {
      chat_id: record.channelId,
      message_id: record.messageId,
      text: available ? "🛒 <b>ЗАМОВИТИ</b>" : "⛔ <b>НЕМАЄ В НАЯВНОСТІ</b>",
      parse_mode: "HTML",
      reply_markup: available ? {
        inline_keyboard: [[{ text: "🛒 ЗАМОВИТИ", url: trackedProductUrl(product.id, record.channel) }]]
      } : { inline_keyboard: [] }
    });
  } else {
    await telegram(env, "editMessageCaption", {
      chat_id: record.channelId,
      message_id: record.messageId,
      caption: nextCaption,
      parse_mode: "HTML",
      reply_markup: available ? {
        inline_keyboard: [[{ text: "🛒 ЗАМОВИТИ", url: trackedProductUrl(product.id, record.channel), style: "primary" }]]
      } : { inline_keyboard: [] }
    });
  }
  record.currentPrice = nextPrice;
  record.availability = offer.availability;
  record.captionHtml = nextCaption;
  record.productName = product.name;
  record.updatedAt = new Date().toISOString();
  await env.STATE.put("published:" + record.draftId, JSON.stringify(record), { expirationTtl: EVENT_TTL });
}

async function checkCatalogChanges(env) {
  const last = Number(await env.STATE.get("catalog:last-check")) || 0;
  if (Date.now() - last < CATALOG_CHECK_INTERVAL) return;
  await env.STATE.put("catalog:last-check", String(Date.now()));
  let offset = 0;
  let total = 0;
  const changed = [];
  do {
    const data = await fetchCatalog("", offset);
    const products = data.products || [];
    total = Number(data.totalCount) || products.length;
    for (const product of products) {
      for (const offer of (product.offers || [])) {
        const key = "catalog:offer:" + offer.id;
        const previous = await env.STATE.get(key, "json");
        const current = {
          productId: product.id,
          productName: product.name,
          offerId: offer.id,
          warehouseName: offer.supplier_name,
          price: Number(offer.retail_price),
          availability: offer.availability
        };
        if (previous && (
          Number(previous.price) !== current.price ||
          String(previous.availability) !== String(current.availability)
        )) {
          changed.push({ previous: previous, current: current });
        }
        await env.STATE.put(key, JSON.stringify(current), { expirationTtl: EVENT_TTL });
      }
    }
    offset += products.length;
    if (!products.length) break;
  } while (offset < total && offset < 500);
  if (!changed.length) return;
  const admins = await getAdmins(env);
  const recipients = new Set([String(env.ADMIN_ID)]);
  Object.keys(admins).forEach(function (id) {
    if (canRole(admins[id], "analytics")) recipients.add(String(id));
  });
  for (const change of changed) {
    const old = change.previous;
    const cur = change.current;
    const priceChanged = Number(old.price) !== Number(cur.price);
    const availabilityChanged = old.availability !== cur.availability;
    const message = "🔔 <b>Зміна в каталозі VITRANO</b>\n"
      + escapeHtml(cur.productName) + "\n"
      + escapeHtml(cur.warehouseName || "Склад") + "\n"
      + (priceChanged ? "Ціна: " + formatMoney(old.price) + " → " + formatMoney(cur.price) + "\n" : "")
      + (availabilityChanged ? "Наявність: " + escapeHtml(old.availability) + " → " + escapeHtml(cur.availability) : "");
    for (const recipient of recipients) {
      try {
        const settings = await getNotificationPreferences(env, recipient);
        if (settings.catalog === false) continue;
        await sendMessage(env, recipient, message, null, { parse_mode: "HTML" });
      } catch (error) {
        console.error("Catalog alert failed:", error.message);
      }
    }
    const publishedKeys = await listKeys(env, "published:", 100);
    for (const key of publishedKeys) {
      const record = await env.STATE.get(key.name, "json");
      if (!record || record.productId !== cur.productId || record.offerId !== cur.offerId) continue;
      try {
        const productData = await fetchCatalog(cur.productName, 0);
        const currentProduct = (productData.products || []).find(function (item) { return String(item.id) === String(cur.productId); });
        const currentOffer = currentProduct && (currentProduct.offers || []).find(function (item) { return String(item.id) === String(cur.offerId); });
        if (currentProduct && currentOffer) await updatePublishedPost(env, record, currentProduct, currentOffer);
      } catch (error) {
        console.error("Published post refresh failed:", error.message);
      }
    }
  }
}

async function pollQueuedOrderEvents(env) {
  const keys = await listKeys(env, "order:event:", 100);
  for (const key of keys) {
    const event = await env.STATE.get(key.name, "json");
    if (!event || !event.order_id || !event.order_number) {
      await env.STATE.delete(key.name);
      continue;
    }
    const order = {
      id: event.order_id,
      order_number: event.order_number,
      status: "new",
      subtotal: event.subtotal,
      created_at: event.created_at,
      warehouse_name: event.warehouse || "",
      items: Array.isArray(event.items) ? event.items : []
    };
    const processed = await notifyOrderAdmins(env, order);
    if (processed) await env.STATE.delete(key.name);
  }
}

async function pollNewOrders(env) {
  if (!env.CHANNEL_ID) return;
  let cursor = await env.STATE.get("orders:last-cursor");
  if (!cursor) {
    await env.STATE.put("orders:last-cursor", new Date().toISOString());
    return;
  }
  const path = "/api/bot/orders?since=" + encodeURIComponent(cursor) + "&limit=30";
  const data = await orderApiRequest(env, "GET", path);
  const orders = Array.isArray(data.orders) ? data.orders : [];
  if (!orders.length) return;
  let allProcessed = true;
  for (const order of orders) {
    if (!(await notifyOrderAdmins(env, order))) allProcessed = false;
  }
  if (!allProcessed) return;
  const latest = orders.reduce(function (value, item) {
    return String(item.created_at) > value ? String(item.created_at) : value;
  }, cursor);
  await env.STATE.put("orders:last-cursor", latest);
}

async function processDueSchedules(env) {
  const keys = await listKeys(env, "scheduled:", 100);
  const now = Date.now();
  for (const key of keys) {
    const item = await env.STATE.get(key.name, "json");
    if (!item || new Date(item.runAt).getTime() > now) continue;
    try {
      await publishDraft(env, item.draftId);
      await env.STATE.delete(key.name);
      await sendMessage(env, item.ownerId, "✅ Запланована публікація опублікована.");
    } catch (error) {
      console.error("Scheduled post failed:", error.message);
      item.attempts = (Number(item.attempts) || 0) + 1;
      if (item.attempts >= 3) {
        await env.STATE.delete(key.name);
        await sendMessage(env, item.ownerId, "⛔ Не вдалося опублікувати запланований пост після 3 спроб. Чернетка збережена.");
      } else {
        await env.STATE.put(key.name, JSON.stringify(item), { expirationTtl: DRAFT_TTL });
      }
    }
  }
}

async function activateWebhook(env, workerUrl) {
  const missing = ["BOT_TOKEN", "ADMIN_ID", "CHANNEL_ID"].filter(function (key) { return !env[key]; });
  if (missing.length) return { configured: false, missing: missing };
  const secretToken = await webhookSecret(env.BOT_TOKEN);
  const marker = workerUrl + ":" + await digestHex(env.BOT_TOKEN);
  const existing = await env.STATE.get("config:webhook-target");
  if (existing !== marker) {
    await telegram(env, "setWebhook", {
      url: workerUrl + BOT_WEBHOOK_PATH,
      secret_token: secretToken,
      allowed_updates: ["message", "callback_query"],
      drop_pending_updates: false
    });
    await env.STATE.put("config:webhook-target", marker);
  }
  await telegram(env, "setMyCommands", {
    commands: [
      { command: "start", description: "Головне меню VITRANO" },
      { command: "menu", description: "Відкрити головне меню" },
      { command: "notifications", description: "Налаштувати сповіщення" },
      { command: "post", description: "Створити публікацію з каталогу" },
      { command: "catalog", description: "Знайти товар у каталозі" },
      { command: "manual", description: "Створити ручну публікацію з фото" },
      { command: "drafts", description: "Чернетки та погодження" },
      { command: "schedule", description: "Заплановані публікації" },
      { command: "posts", description: "Опубліковані пости" },
      { command: "categories", description: "Категорії магазину" },
      { command: "stats", description: "Аналітика переходів і замовлень" },
      { command: "orders", description: "Перегляд замовлень" },
      { command: "admins", description: "Адміністратори бота" },
      { command: "addadmin", description: "Додати адміністратора" },
      { command: "removeadmin", description: "Видалити адміністратора" },
      { command: "lang", description: "Мова публікацій" },
      { command: "cancel", description: "Скасувати поточну дію" },
      { command: "id", description: "Показати Telegram ID" }
    ]
  });
  return {
    configured: true,
    alreadyConfigured: existing === marker,
    webhookUrl: workerUrl + BOT_WEBHOOK_PATH
  };
}

async function startCatalogFlow(env, chatId, userId) {
  await saveSession(env, userId, {
    stage: "channel",
    channel: "",
    channelId: "",
    template: "standard"
  });
  await sendChannelSelection(env, chatId);
}

async function getNotificationPreferences(env, userId) {
  return (await env.STATE.get("notifications:" + String(userId), "json")) || {
    orders: true,
    catalog: true
  };
}

async function showNotificationSettings(env, chatId, userId) {
  const settings = await getNotificationPreferences(env, userId);
  const toggle = function (key, title) {
    return {
      text: (settings[key] === false ? "🔕 " : "🔔 ") + title + ": " + (settings[key] === false ? "ВЫКЛ" : "ВКЛ"),
      callback_data: "notify:toggle:" + key
    };
  };
  await sendMessage(env, chatId,
    "🔔 <b>УВЕДОМЛЕНИЯ</b>\n\n"
    + "Включите только те сообщения, которые нужны именно этому администратору. Настройки не меняют уведомления других участников.",
    { inline_keyboard: [
      [toggle("orders", "Нові замовлення")],
      [toggle("catalog", "Зміни ціни та наявності")],
      [{ text: "↩️ ГОЛОВНЕ МЕНЮ", callback_data: "start:menu" }]
    ] },
    { parse_mode: "HTML" }
  );
}

async function sendMainMenu(env, chatId, userId) {
  const rows = [
    [
      { text: "🛍 КАТАЛОГ", callback_data: "start:catalog" },
      { text: "🎨 КОНСТРУКТОР", callback_data: "start:post" }
    ],
    [
      { text: "📝 ЧЕРНЕТКИ", callback_data: "start:drafts" },
      { text: "🕒 РОЗКЛАД", callback_data: "start:schedule" }
    ],
    [
      { text: "📢 ОПУБЛІКОВАНІ", callback_data: "start:posts" },
      { text: "🖼 РУЧНИЙ ПОСТ", callback_data: "start:manual" }
    ],
    [
      { text: "📦 ЗАМОВЛЕННЯ", callback_data: "start:orders" },
      { text: "📊 АНАЛІТИКА", callback_data: "start:stats" }
    ],
    [
      { text: "🔔 СПОВІЩЕННЯ", callback_data: "start:notifications" },
      { text: "👥 АДМІНІСТРАТОРИ", callback_data: "start:admins" }
    ]
  ];
  await sendMessage(env, chatId,
    "✦ <b>VITRANO SHOP ASSISTANT</b>\n\n"
    + "Єдиний центр публікацій, каталогу, замовлень та аналітики.\n"
    + "Оберіть потрібний розділ нижче. Доступні дії залежать від вашої ролі.",
    { inline_keyboard: rows },
    { parse_mode: "HTML" }
  );
}

async function handleCallback(env, callback) {
  const userId = callback.from && callback.from.id;
  const chatId = callback.message && callback.message.chat && callback.message.chat.id;
  const data = callback.data || "";
  await telegram(env, "answerCallbackQuery", { callback_query_id: callback.id });

  if (data.startsWith("start:")) {
    const section = data.slice(6);
    if (section === "menu") {
      await sendMainMenu(env, chatId, userId);
      return;
    }
    if (section === "post" || section === "catalog") {
      if (!(await requirePermission(env, userId, chatId, "publish"))) return;
      await startCatalogFlow(env, chatId, userId);
      return;
    }
    if (section === "manual") {
      if (!(await requirePermission(env, userId, chatId, "publish"))) return;
      await saveSession(env, userId, { stage: "channel", manual: true, channel: "", channelId: "", template: "standard" });
      await sendChannelSelection(env, chatId);
      return;
    }
    if (section === "drafts") {
      if (!(await requirePermission(env, userId, chatId, "drafts"))) return;
      await showDrafts(env, chatId);
      return;
    }
    if (section === "schedule") {
      if (!(await requirePermission(env, userId, chatId, "approve"))) return;
      await showSchedules(env, chatId);
      return;
    }
    if (section === "posts") {
      if (!(await requirePermission(env, userId, chatId, "publish"))) return;
      await listPublishedPosts(env, chatId);
      return;
    }
    if (section === "orders") {
      if (!(await requirePermission(env, userId, chatId, "orders"))) return;
      await showOrders(env, chatId);
      return;
    }
    if (section === "stats") {
      if (!(await requirePermission(env, userId, chatId, "analytics"))) return;
      await showStats(env, chatId);
      return;
    }
    if (section === "notifications") {
      if (!await getRole(env, userId)) {
        await sendMessage(env, chatId, "Розділ доступний адміністраторам бота.");
        return;
      }
      await showNotificationSettings(env, chatId, userId);
      return;
    }
    if (section === "admins") {
      if (!isOwner(env, userId)) {
        await sendMessage(env, chatId, "Керувати адміністраторами може лише власник бота.");
        return;
      }
      const admins = await getAdmins(env);
      const lines = ["Власник: " + env.ADMIN_ID];
      Object.entries(admins).forEach(function (entry) {
        lines.push(entry[0] + " — " + (ROLE_LABELS[entry[1]] || entry[1]));
      });
      await sendMessage(env, chatId, lines.join("\\n"));
      return;
    }
  }

  if (data.startsWith("notify:toggle:")) {
    const key = data.slice("notify:toggle:".length);
    if (!["orders", "catalog"].includes(key)) return;
    if (!await getRole(env, userId)) {
      await sendMessage(env, chatId, "Розділ доступний адміністраторам бота.");
      return;
    }
    const settings = await getNotificationPreferences(env, userId);
    settings[key] = settings[key] === false;
    await env.STATE.put("notifications:" + String(userId), JSON.stringify(settings));
    await showNotificationSettings(env, chatId, userId);
    return;
  }

  if (data.startsWith("channel:")) {
    if (!(await requirePermission(env, userId, chatId, "publish"))) return;
    const channel = data.slice(8);
    const channelId = channel === "vitrano" ? env.CHANNEL_ID : (channel === "marketmix" ? env.MARKETMIX_CHANNEL_ID : "");
    if (!channelId) {
      await sendMessage(env, chatId, "Обраний канал не налаштований.");
      return;
    }
    const session = (await getSession(env, userId)) || {};
    session.stage = "template";
    session.channel = channel;
    session.channelId = channelId;
    await saveSession(env, userId, session);
    await sendTemplateSelection(env, chatId);
    return;
  }

  if (data.startsWith("template:")) {
    if (!(await requirePermission(env, userId, chatId, "publish"))) return;
    const template = data.slice(9);
    if (!Object.prototype.hasOwnProperty.call(TEMPLATE_LABELS, template)) return;
    const session = await getSession(env, userId);
    if (!session || !session.channelId) {
      await sendMessage(env, chatId, "Почніть створення з команди /post.");
      return;
    }
    session.template = template;
    session.stage = session.channel === "vitrano" ? "search" : "manual";
    await saveSession(env, userId, session);
    if (session.channel === "vitrano") {
      await sendMessage(env, chatId, "Введіть назву товару або артикул. Я знайду його в актуальному каталозі VITRANO. Можна також вибрати категорію командою /categories.");
    } else {
      await sendMessage(env, chatId, "Надішліть фото Market Mix з готовим підписом. Бот покаже попередній перегляд перед публікацією.");
    }
    return;
  }

  if (data === "search:more") {
    if (!(await requirePermission(env, userId, chatId, "publish"))) return;
    const session = await getSession(env, userId);
    if (!session || session.stage !== "search") return;
    await showCatalogResults(env, chatId, userId, session.query, (Number(session.offset) || 0) + 24);
    return;
  }

  if (data.startsWith("cat:")) {
    if (!(await requirePermission(env, userId, chatId, "publish"))) return;
    const slug = data.slice(4);
    const categories = await fetchCategories();
    const category = categories.find(function (item) { return item.slug === slug; });
    if (!category) {
      await sendMessage(env, chatId, "Категорію не знайдено.");
      return;
    }
    const session = (await getSession(env, userId)) || { channel: "vitrano", channelId: env.CHANNEL_ID, template: "standard" };
    session.category = category.slug;
    session.query = category.name;
    session.stage = "search";
    await saveSession(env, userId, session);
    await showCatalogResults(env, chatId, userId, category.name, 0);
    return;
  }

  if (data.startsWith("p:")) {
    if (!(await requirePermission(env, userId, chatId, "publish"))) return;
    const id = data.slice(2);
    const session = await getSession(env, userId);
    const product = session && (session.results || []).find(function (item) { return String(item.id) === id; });
    if (!product) {
      await sendMessage(env, chatId, "Результат застарів. Виконайте пошук товару ще раз.");
      return;
    }
    await showOfferSelection(env, chatId, userId, product);
    return;
  }

  if (data.startsWith("o:")) {
    if (!(await requirePermission(env, userId, chatId, "publish"))) return;
    const id = data.slice(2);
    const session = await getSession(env, userId);
    const product = session && session.selectedProduct;
    if (!product) {
      await sendMessage(env, chatId, "Спочатку оберіть товар у каталозі.");
      return;
    }
    const offer = availableOffers(product).find(function (item) { return String(item.id) === id; });
    if (!offer) {
      await sendMessage(env, chatId, "Ця пропозиція вже недоступна. Оновіть пошук.");
      return;
    }
    const draft = await saveCatalogDraft(env, userId, session, product, offer);
    await deleteSession(env, userId);
    await sendDraftPreview(env, userId, draft);
    return;
  }

  if (data.startsWith("preview:")) {
    const parts = data.split(":");
    const action = parts[1];
    const draftId = parts[2];
    const draft = await getDraft(env, draftId);
    if (!draft) {
      await sendMessage(env, chatId, "Чернетку не знайдено або термін її зберігання завершився.");
      return;
    }
    if (action === "publish") {
      if (!(await requirePermission(env, userId, chatId, "approve"))) return;
      const result = await publishDraft(env, draftId);
      await sendMessage(env, chatId, result.alreadyPublished ? "Ця публікація вже була опублікована." : "✅ Опубліковано в " + (draft.channel === "vitrano" ? "VITRANO" : "Market Mix") + ". Кнопка: 🛒 ЗАМОВИТИ");
      return;
    }
    if (action === "draft") {
      draft.status = (await getRole(env, userId)) === "moderator" ? "needs_approval" : "draft";
      await saveDraft(env, draft);
      await sendMessage(env, chatId, draft.status === "needs_approval" ? "Чернетку збережено. Вона очікує підтвердження публікатора." : "Чернетку збережено. Переглянути її можна командою /drafts.");
      return;
    }
    if (action === "schedule") {
      if (!(await requirePermission(env, userId, chatId, "approve"))) return;
      await saveSession(env, userId, { stage: "schedule_time", draftId: draftId });
      await sendMessage(env, chatId, "Надішліть дату та час у форматі ISO 8601 з часовим поясом Києва, наприклад:\n2026-12-10T18:30:00+02:00\nПублікація має бути не раніше ніж через хвилину.");
      return;
    }
    if (action === "gallery") {
      draft.gallery = !draft.gallery;
      await saveDraft(env, draft);
      await sendDraftPreview(env, userId, draft);
      return;
    }
    if (action === "cancel") {
      await deleteSession(env, userId);
      await sendMessage(env, chatId, "Створення публікації скасовано. Чернетку не опубліковано.");
      return;
    }
  }

  if (data.startsWith("draft:")) {
    const parts = data.split(":");
    const action = parts[1];
    const draftId = parts[2];
    const draft = await getDraft(env, draftId);
    if (!draft) {
      await sendMessage(env, chatId, "Чернетку не знайдено.");
      return;
    }
    if (action === "view") {
      await sendDraftPreview(env, userId, draft);
      return;
    }
    if (action === "publish") {
      if (!(await requirePermission(env, userId, chatId, "approve"))) return;
      await publishDraft(env, draftId);
      await sendMessage(env, chatId, "✅ Чернетку опубліковано.");
      return;
    }
    if (action === "schedule") {
      if (!(await requirePermission(env, userId, chatId, "approve"))) return;
      await saveSession(env, userId, { stage: "schedule_time", draftId: draftId });
      await sendMessage(env, chatId, "Надішліть дату й час ISO 8601 із часовим поясом, наприклад 2026-12-10T18:30:00+02:00.");
      return;
    }
    if (action === "delete") {
      await env.STATE.delete("draft:" + draftId);
      await sendMessage(env, chatId, "Чернетку видалено.");
      return;
    }
  }

  if (data.startsWith("schedule:cancel:")) {
    const keyId = data.slice("schedule:cancel:".length);
    await env.STATE.delete("scheduled:" + keyId);
    await sendMessage(env, chatId, "Заплановану публікацію скасовано.");
    return;
  }

  if (data.startsWith("order:")) {
    if (!(await requirePermission(env, userId, chatId, "orders"))) return;
    const parts = data.split(":");
    const orderId = parts[1];
    const status = parts[2];
    const response = await orderApiRequest(env, "PATCH", "/api/bot/orders/" + encodeURIComponent(orderId) + "/status", { status: status });
    await sendMessage(env, chatId, "✅ Замовлення №" + response.order.order_number + ": " + (ORDER_STATUS_LABELS[status] || status));
    return;
  }

  if (data.startsWith("posted:edit:")) {
    if (!(await requirePermission(env, userId, chatId, "publish"))) return;
    const draftId = data.slice("posted:edit:".length);
    const record = await env.STATE.get("published:" + draftId, "json");
    if (!record) {
      await sendMessage(env, chatId, "Опублікований пост не знайдено.");
      return;
    }
    await saveSession(env, userId, { stage: "edit_published_caption", draftId: draftId });
    await sendMessage(env, chatId, "Надішліть новий текст для публікації. Поточний текст буде замінено, а кнопка «🛒 ЗАМОВИТИ» залишиться.");
    return;
  }

  if (data.startsWith("posted:refresh:")) {
    if (!(await requirePermission(env, userId, chatId, "publish"))) return;
    const draftId = data.slice("posted:refresh:".length);
    const record = await env.STATE.get("published:" + draftId, "json");
    if (!record || !record.productId || !record.offerId) {
      await sendMessage(env, chatId, "Для цього поста немає зв'язку з карткою товару.");
      return;
    }
    const dataResult = await fetchCatalog(record.productName, 0);
    const product = (dataResult.products || []).find(function (item) { return String(item.id) === String(record.productId); });
    const offer = product && (product.offers || []).find(function (item) { return String(item.id) === String(record.offerId); });
    if (!product || !offer) {
      await sendMessage(env, chatId, "Товар або склад більше не доступний у каталозі.");
      return;
    }
    await updatePublishedPost(env, record, product, offer);
    await sendMessage(env, chatId, "✅ Пост оновлено за актуальними ціною та наявністю.");
    return;
  }
}

async function handleMessage(env, message) {
  const chatId = message.chat && message.chat.id;
  const userId = message.from && message.from.id;
  const text = (message.text || "").trim();
  const command = text ? text.split(/\s+/)[0].split("@")[0].toLowerCase() : "";
  const role = await getRole(env, userId);

  if (command === "/id") {
    await sendMessage(env, chatId, "Ваш Telegram ID: " + userId);
    return;
  }
  if (command === "/start" || command === "/help" || command === "/menu") {
    await sendMainMenu(env, chatId, userId);
    return;
  }
  if (!role) {
    await sendMessage(env, chatId, "Цей бот доступний лише адміністраторам VITRANO. Якщо потрібен доступ, зверніться до власника магазину.");
    return;
  }

  if (command === "/cancel") {
    await deleteSession(env, userId);
    await sendMessage(env, chatId, "Поточну дію скасовано.");
    return;
  }

  if (command === "/post" || command === "/catalog") {
    if (!(await requirePermission(env, userId, chatId, "publish"))) return;
    await startCatalogFlow(env, chatId, userId);
    return;
  }

  if (command === "/notifications") {
    if (!role) {
      await sendMessage(env, chatId, "Цей розділ доступний лише адміністраторам.");
      return;
    }
    await showNotificationSettings(env, chatId, userId);
    return;
  }

  if (command === "/manual") {
    if (!(await requirePermission(env, userId, chatId, "publish"))) return;
    await saveSession(env, userId, { stage: "channel", manual: true, channel: "", channelId: "", template: "standard" });
    await sendChannelSelection(env, chatId);
    return;
  }

  if (command === "/categories") {
    if (!(await requirePermission(env, userId, chatId, "publish"))) return;
    const categories = await fetchCategories();
    if (!categories.length) {
      await sendMessage(env, chatId, "У каталозі немає видимих категорій.");
      return;
    }
    const keyboard = categories.slice(0, 50).map(function (category) {
      return [{ text: cleanText(category.name, 50), callback_data: "cat:" + category.slug }];
    });
    await sendMessage(env, chatId, "Оберіть категорію товарів:", { inline_keyboard: keyboard });
    return;
  }

  if (command === "/drafts") {
    if (!(await requirePermission(env, userId, chatId, "drafts"))) return;
    await showDrafts(env, chatId);
    return;
  }

  if (command === "/schedule") {
    if (!(await requirePermission(env, userId, chatId, "approve"))) return;
    await showSchedules(env, chatId);
    return;
  }

  if (command === "/posts") {
    if (!(await requirePermission(env, userId, chatId, "publish"))) return;
    await listPublishedPosts(env, chatId);
    return;
  }

  if (command === "/stats") {
    if (!(await requirePermission(env, userId, chatId, "analytics"))) return;
    await showStats(env, chatId);
    return;
  }

  if (command === "/orders") {
    if (!(await requirePermission(env, userId, chatId, "orders"))) return;
    await showOrders(env, chatId);
    return;
  }

  if (command === "/admins") {
    if (!isOwner(env, userId)) {
      await sendMessage(env, chatId, "Керувати адміністраторами може лише власник.");
      return;
    }
    const admins = await getAdmins(env);
    const lines = ["Власник: " + env.ADMIN_ID];
    Object.entries(admins).forEach(function (entry) {
      lines.push(entry[0] + " — " + (ROLE_LABELS[entry[1]] || entry[1]));
    });
    await sendMessage(env, chatId, lines.join("\n"));
    return;
  }

  if (command === "/addadmin") {
    if (!isOwner(env, userId)) {
      await sendMessage(env, chatId, "Додавати адміністраторів може лише власник.");
      return;
    }
    const parts = text.split(/\s+/);
    const targetId = parts[1] || "";
    const targetRole = parts[2] || "publisher";
    if (!/^\d{5,18}$/.test(targetId) || !Object.prototype.hasOwnProperty.call(ROLE_LABELS, targetRole)) {
      await sendMessage(env, chatId, "Формат: /addadmin TELEGRAM_ID publisher|moderator|analyst|order_manager");
      return;
    }
    const admins = await getAdmins(env);
    admins[targetId] = targetRole;
    await env.STATE.put("config:admins", JSON.stringify(admins));
    await sendMessage(env, chatId, "Адміністратора додано: " + targetId + " · " + ROLE_LABELS[targetRole]);
    return;
  }

  if (command === "/removeadmin") {
    if (!isOwner(env, userId)) {
      await sendMessage(env, chatId, "Видаляти адміністраторів може лише власник.");
      return;
    }
    const targetId = (text.split(/\s+/)[1] || "").trim();
    const admins = await getAdmins(env);
    if (!admins[targetId]) {
      await sendMessage(env, chatId, "Такого адміністратора немає.");
      return;
    }
    delete admins[targetId];
    await env.STATE.put("config:admins", JSON.stringify(admins));
    await sendMessage(env, chatId, "Доступ видалено для " + targetId + ".");
    return;
  }

  if (command === "/lang") {
    const language = (text.split(/\s+/)[1] || "").toLowerCase();
    if (!["uk", "ru"].includes(language)) {
      await sendMessage(env, chatId, "Мова публікацій: /lang uk або /lang ru");
      return;
    }
    await env.STATE.put("config:locale", language);
    await sendMessage(env, chatId, language === "uk" ? "Українську мову встановлено." : "Русский язык установлен.");
    return;
  }

  if (role === "moderator" && command === "/publish") {
    await sendMessage(env, chatId, "Публікацію має підтвердити адміністратор із правом публікації. Чернетки доступні командою /drafts.");
    return;
  }

  const session = await getSession(env, userId);
  if (!session) {
    await sendMessage(env, chatId, "Використайте /post, щоб створити публікацію, або /help для списку команд.");
    return;
  }

  if (session.stage === "edit_published_caption") {
    if (!text || text.startsWith("/")) {
      await sendMessage(env, chatId, "Надішліть текст повідомленням або використайте /cancel для скасування.");
      return;
    }
    if (!(await requirePermission(env, userId, chatId, "publish"))) return;
    try {
      await replacePublishedCaption(env, session.draftId, text);
      await deleteSession(env, userId);
      await sendMessage(env, chatId, "✅ Текст опублікованого поста оновлено. Кнопка замовлення збережена.");
    } catch (error) {
      await sendMessage(env, chatId, "Не вдалося оновити пост: " + cleanText(error.message, 250));
    }
    return;
  }

  if (session.stage === "search") {
    if (!text || text.startsWith("/")) {
      await sendMessage(env, chatId, "Введіть назву товару або артикул. Для скасування використайте /cancel.");
      return;
    }
    await showCatalogResults(env, chatId, userId, text, 0);
    return;
  }

  if (session.stage === "manual") {
    await createManualDraft(env, userId, session, message);
    return;
  }

  if (session.stage === "schedule_time") {
    const timestamp = Date.parse(text);
    if (!Number.isFinite(timestamp) || !/[+-]\d{2}:\d{2}$/.test(text) || timestamp < Date.now() + 60_000) {
      await sendMessage(env, chatId, "Не вдалося розпізнати дату. Використайте ISO 8601 із часовим поясом, наприклад 2026-12-10T18:30:00+02:00. Час має бути принаймні через хвилину.");
      return;
    }
    const draft = await getDraft(env, session.draftId);
    if (!draft) {
      await deleteSession(env, userId);
      await sendMessage(env, chatId, "Чернетку не знайдено. Створіть нову публікацію.");
      return;
    }
    const keyId = crypto.randomUUID();
    const scheduled = {
      keyId: keyId,
      draftId: draft.id,
      ownerId: String(userId),
      runAt: new Date(timestamp).toISOString(),
      attempts: 0
    };
    await env.STATE.put("scheduled:" + keyId, JSON.stringify(scheduled), { expirationTtl: DRAFT_TTL });
    draft.status = "scheduled";
    await saveDraft(env, draft);
    await deleteSession(env, userId);
    await sendMessage(env, chatId, "🕒 Публікацію заплановано на " + new Date(timestamp).toLocaleString("uk-UA", { timeZone: "Europe/Kyiv" }) + " за київським часом.");
    return;
  }
}

async function processUpdate(env, update) {
  const updateId = update.update_id;
  const updateKey = Number.isInteger(updateId) ? "update:" + updateId : "";
  if (updateKey && await env.STATE.get(updateKey)) return { duplicate: true };
  if (update.callback_query) {
    await handleCallback(env, update.callback_query);
  } else if (update.message) {
    await handleMessage(env, update.message);
  }
  if (updateKey) await env.STATE.put(updateKey, "1", { expirationTtl: UPDATE_TTL });
  return { ok: true };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    let config;
    try {
      config = await resolveSecrets(env);
    } catch (error) {
      console.error("Secret Store read failed:", error.message);
      return json({ status: "error", error: "Не вдалося прочитати секрети Cloudflare Secret Store." }, 503);
    }

    if (request.method === "GET" && url.pathname === "/") {
      return new Response("VITRANO Telegram Publisher is online.", {
        headers: { "content-type": "text/plain; charset=utf-8" }
      });
    }

    if (request.method === "GET" && url.pathname === "/health") {
      const missing = ["BOT_TOKEN", "ADMIN_ID", "CHANNEL_ID"].filter(function (key) { return !config[key]; });
      return json({
        status: "ok",
        service: "vitrano-telegram-publisher",
        configured: missing.length === 0,
        missing: missing,
        marketmixConfigured: Boolean(config.MARKETMIX_CHANNEL_ID),
        scheduledPublishing: true,
        catalogIntegration: true,
        orderIntegration: true
      });
    }

    const clickMatch = url.pathname.match(/^\/go\/([0-9a-f-]{36})$/i);
    if (request.method === "GET" && clickMatch) {
      const productId = clickMatch[1];
      const channel = url.searchParams.get("channel") === "marketmix" ? "marketmix" : "vitrano";
      const productMeta = await env.STATE.get("product-name:" + productId, "json");
      const event = {
        productId: productId,
        productName: productMeta && productMeta.name ? productMeta.name : "Товар",
        channel: channel,
        createdAt: new Date().toISOString()
      };
      const eventKey = "click:" + productId + ":" + Date.now() + ":" + crypto.randomUUID();
      await env.STATE.put(eventKey, JSON.stringify(event), { expirationTtl: EVENT_TTL });
      const target = new URL(STORE_BASE);
      target.searchParams.set("product", productId);
      target.searchParams.set("utm_source", "telegram");
      target.searchParams.set("utm_medium", "channel");
      target.searchParams.set("utm_campaign", channel);
      return Response.redirect(target.toString(), 302);
    }

    if (request.method === "GET" && url.pathname === "/setup") {
      try {
        const setup = await activateWebhook(config, url.origin);
        return json(setup, setup.configured ? 200 : 409);
      } catch (error) {
        console.error("Webhook setup failed:", error.message);
        return json({ configured: false, error: "Не вдалося активувати Telegram webhook. Перевірте Secret Store." }, 502);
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
    if (receivedSecret !== expectedSecret) return new Response("Forbidden", { status: 403 });

    let update;
    try {
      update = await request.json();
    } catch {
      return json({ ok: false, error: "Invalid JSON" }, 400);
    }

    try {
      await processUpdate(config, update);
    } catch (error) {
      console.error("Update handling failed:", error.message);
      // Return 200 to acknowledge the update and prevent an endless retry loop.
    }
    return json({ ok: true });
  },

  async scheduled(controller, env) {
    const config = await resolveSecrets(env);
    if (!config.BOT_TOKEN || !config.ADMIN_ID || !config.STATE) return;
    await pollQueuedOrderEvents(config);
    await pollNewOrders(config);
    await Promise.allSettled([
      processDueSchedules(config),
      checkCatalogChanges(config)
    ]);
  }
};
