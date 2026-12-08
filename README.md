# VITRANO — онлайн-магазин

Окремий україномовний магазин VITRANO. Не пов'язаний із MarketMix UA, Universal Marketplace UA або NORD.

## Інфраструктура

- Код: GitHub; гілка `main` збережена, `cloudflare-migration` — окрема гілка перенесення.
- База: окремий проєкт Neon `vitrano-store`, production branch `production`, database `neondb`.
- Цільова платформа: Cloudflare Pages + Pages Functions + Hyperdrive.
- Цільовий домен Pages: https://vitrano-storefront-git.pages.dev
- Старі Render-ресурси не видаляються цією міграцією.

## Перевірені дані Neon

На 8 грудня 2026 року read-only запитами перевірено:
- 71 товар; у всіх заповнено основний URL зображення;
- 16 категорій;
- 20 замовлень і 27 позицій замовлень;
- 18 клієнтів;
- 6 постачальників;
- 4 відгуки;
- 26 повідомлень підтримки;
- 231 подію аналітики.

Це підрахунок записів у наявній production-базі; вміст не змінювався.

## Розгортання Cloudflare

1. Створити Hyperdrive-конфігурацію для Neon production / neondb; не зберігати DATABASE_URL у GitHub.
2. Підключити Hyperdrive як `HYPERDRIVE` до Pages Functions для production і preview.
3. Додати `ADMIN_API_TOKEN` у Cloudflare Pages як Secret.
4. Додати `ALLOWED_ORIGIN=https://vitrano-storefront-git.pages.dev`.
5. Залишити `OPEN_ADMIN_ACCESS=false` та `SIGA_IMPORT_ON_START=false`.
6. Перевірити `/api/health`, `/api/products`, тестове замовлення та вхід до адмін-панелі перед зміною основного домену.

## Функціональність і безпека

API обслуговує каталог, пропозиції постачальників, відгуки, профілі та адреси клієнтів, замовлення, ТТН, підтримку, PWA-інсталяції, аналітику й адміністративні операції. Не зберігати DATABASE_URL, ADMIN_API_TOKEN або інші секрети в публічному репозиторії. Не вмикати відкриту адмін-панель. Не підключати VITRANO до бази MarketMix UA. Не видаляти Neon або Render до завершення тестування нової платформи.


## Cloudflare database binding

Cloudflare Hyperdrive binding: `HYPERDRIVE` → `vitrano-neon-hyperdrive`.

Pages project: `vitrano-storefront-git`. This binding is configured in both production and preview environments.
