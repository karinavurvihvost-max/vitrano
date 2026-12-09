# VITRANO Telegram Publisher — Cloudflare Worker

This is the Cloudflare Workers replacement for the previous Python/Render webhook service. The legacy `bot/main.py` is retained for rollback; it is not used by this Worker.

## Cloudflare resources

- Worker: `vitrano-telegram-publisher`
- KV namespace binding: `STATE` → `vitrano-telegram-bot-state`
- Public URL: `https://vitrano-telegram-publisher.nord-tobacco-market.workers.dev`
- Webhook: `/telegram/webhook`
- Health: `/health`
- One-time activation after setting secrets: `/setup`

## Secrets / variables to add in Worker Settings

Add these under **Settings → Variables and Secrets**:

- `BOT_TOKEN` — Secret. Copy the current value from the old Render service. Never put it in GitHub or send it in chat.
- `ADMIN_ID` — Text variable or Secret. The numeric Telegram ID of the administrator.
- `CHANNEL_ID` — Text variable or Secret. The VITRANO channel ID (for example `@channel_name` or a numeric ID).
- `MARKETMIX_CHANNEL_ID` — optional Text variable or Secret for the Market Mix channel.

After saving the values, open the Worker URL ending in `/setup` once. It registers the Telegram webhook and bot command menu. Check `/health` afterwards.

## Publishing

1. Send `/start` to `@VITRANO_ua_Bot`.
2. Send `/post` and choose VITRANO or Market Mix.
3. Choose the button color: blue, green, or red.
4. Send a product photo with its complete caption (name, verified description, price and availability; maximum 1024 characters).
5. The bot publishes it to the chosen channel with the matching store URL button labeled **🛒 ЗАМОВИТИ**.

Direct commands `/post_vitrano` and `/post_marketmix` are also available and use the blue button style.

The bot must be an administrator in each destination channel and have permission to publish messages. Session state and duplicate-update protection are stored in KV. Product catalog, orders, and shop database are not modified by this Worker.

Telegram Bot API token and all configuration values are supplied at runtime; no secrets are stored in source control.
