# VITRANO Telegram Bot

Standalone Telegram channel publishing bot. Secrets are provided only through Render environment variables and must never be committed to Git.

## Required Render environment variables

- `BOT_TOKEN` — token from @BotFather.
- `ADMIN_ID` — numeric Telegram user ID of the store owner. Send `/id` to the bot to display it.
- `CHANNEL_ID` — VITRANO channel username (for example `@channel_name`) or numeric channel ID.
- `MARKETMIX_CHANNEL_ID` — optional Market Mix channel username or numeric channel ID.

## Render service

- Runtime: Python
- Build command: `pip install -r bot/requirements.txt`
- Start command: `python bot/main.py`
- Health endpoint: `/health`
- Webhook: configured automatically on startup at `/telegram/webhook`.

## Publishing workflow

1. Send `/start` to the bot.
2. Send `/post` and choose the destination channel.
3. Choose the color of the store button: blue, green, or red.
4. Send a product photo with its complete caption (product name, description, verified price and availability). Telegram photo captions are limited to 1024 characters.
5. The bot publishes the photo and caption to the selected channel and adds the corresponding store link button automatically.

For VITRANO the button opens `https://vitrano-storefront-git.pages.dev/`. For Market Mix it opens `https://t.me/marketmixua_bot`.

The bot must be an administrator in each destination channel and have permission to publish messages. Keep prices, availability and product links accurate.
