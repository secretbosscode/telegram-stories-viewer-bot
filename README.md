# Telegram Stories Viewer Bot

This project packages a Telegram bot for anonymously viewing stories. It is based on the original work by **Kamol Khamidov**, but most of the codebase has been rewritten to run completely inside a Docker container.

## Quick start

1. Copy `.env.example` to `.env` and fill out the existing required values:
   - `DEV_BOT_TOKEN` or `PROD_BOT_TOKEN` – your bot token from BotFather
   - `USERBOT_API_ID` and `USERBOT_API_HASH` – obtain these from my.telegram.org
   - `USERBOT_PHONE_NUMBER` – the phone number of the account that acts as the userbot
   - Optionally `USERBOT_PASSWORD` if that account has two-factor authentication enabled
   - Leave `USERBOT_PHONE_CODE` empty on the first run
   - Set `BOT_ADMIN_ID` to the Telegram ID of the bot administrator
   - Optional: `LOG_FILE` to change where runtime errors are stored. Set `DEBUG_LOG=true` to mirror console output to `/data/debug.log`.

2. Build and start the container:

```bash
docker compose up
```

The container stores runtime files in `/data`. Map a persistent host directory to this path. Because the application always writes to `/data`, no `DATA_DIR` environment variable is required.

The compose file sets `stdin_open: true` and `tty: true` so the first userbot login code can be entered in the terminal. After the session is saved to `/data/userbot-session`, future starts do not require a code and the service can run with `docker compose up -d`.

Logs are available with `docker logs ghost-stories-bot` and in the file selected by `LOG_FILE`. When `DEBUG_LOG` is enabled, console output is also mirrored to `/data/debug.log`.

## Files over 50 MB

Telegram's hosted Bot API refuses uploads over 50 MB. The image therefore includes Telegram's own [Bot API server](https://github.com/tdlib/telegram-bot-api), which has no such limit, and runs it inside the bot's container. It needs no setup: it reuses `USERBOT_API_ID` and `USERBOT_API_HASH`, keeps its state in `/data/bot-api`, and listens only inside the container.

Files up to 300 MB are sent as files, and larger ones as links. Files are held in memory while they are sent, so raise `MAX_FILE_MB` (up to 2000) only if the container has the RAM for it.

On each start the bot checks that the local server can log it in. If it can, the bot logs out of the hosted API once, which Telegram requires for the move. If it cannot, the bot uses the hosted API and sends links for large files.

To turn the local server off, set `LOCAL_BOT_API=false`. Telegram blocks logging in to the hosted API for 10 minutes after the logout, so switching back sooner, or going back to an older image, makes the bot restart until the time is up.

To use a server you run yourself, set `BOT_API_ROOT` to its URL. It must run in `--local` mode.

## Telegram Stars payments

The normal production mode uses Telegram Stars to sell verified result bundles:

1. A user searches for a profile or story as usual.
2. The bot checks for results for free.
3. When no results exist, the user is told that nothing was found and no invoice is created.
4. When results exist, the bot shows the result count with blurred previews of up to nine stories and offers a native Telegram Stars invoice.
5. After Telegram confirms payment, the bot automatically delivers the exact story IDs included in the offer.
6. Delivery retries survive restarts. If the purchased bundle becomes impossible to deliver, the bot automatically issues a full Stars refund.

Stars do not require a payment-provider token, merchant environment variables, or a separate wallet configuration. The existing Telegram bot token is used.

### Administration

Use the admin-only command:

```text
/starsadmin
```

The panel shows:

- whether Stars purchases are enabled
- the current result-unlock price
- purchases and Stars earned
- pending deliveries
- failed or refund-pending deliveries
- completed refunds

The price can be changed immediately with the panel buttons or:

```text
/setstarsprice 25
```

New offers use the new price. Existing offers retain the price shown when they were created. No container restart or `.env` edit is required.

Routine payment support is handled privately inside the bot through `/paysupport`. The command checks delivery status, requeues pending delivery, and reports completed refunds without exposing the operator's identity.

### Automatic upgrade behavior

The database migration is additive and runs automatically at startup. Existing users, Premium expiration dates, monitoring configuration, queue data, and BTC payment history are preserved.

Installations with no completed BTC payments start in Telegram Stars mode automatically. Active Premium users and the administrator continue to bypass result payments. Existing Premium or trial expiration dates are honored, but new free trials are not issued in Stars mode.

No new environment variables are required to upgrade an existing installation.

## Legacy BTC mode

The existing BTC Premium implementation remains available as a rollback path when a fixed wallet or extended public key is configured. BTC variables are optional and are no longer required for the bot to start.

In Stars mode:

- no BTC invoices are generated
- BTC polling is disabled
- `/verify` is removed from the customer command menu
- free-trial and BTC payment references are removed from help and customer messaging

An administrator with an existing BTC configuration can select the legacy provider from `/starsadmin`. This is intended as an operational fallback; Telegram Stars is the normal in-bot payment method for digital results.

## Environment variables

| Name | Required | Description |
| ---- | -------- | ----------- |
| `DEV_BOT_TOKEN` | when `NODE_ENV=development` | Bot token used in development mode. |
| `PROD_BOT_TOKEN` | when not in development | Bot token used in production and test mode. |
| `USERBOT_API_ID` | yes | API ID from my.telegram.org. |
| `USERBOT_API_HASH` | yes | API hash from my.telegram.org. |
| `USERBOT_PHONE_NUMBER` | yes | Phone number of the userbot account. |
| `USERBOT_PASSWORD` | optional | Two-factor authentication password for the userbot account. |
| `USERBOT_PHONE_CODE` | first login only | Login code for the initial userbot session. |
| `BOT_ADMIN_ID` | yes | Telegram ID of the bot administrator. |
| `LOCAL_BOT_API` | optional | Set to `false` to stop using the built-in Bot API server. Files over 50 MB are then sent as links. |
| `MAX_FILE_MB` | optional | Largest file to send when a local Bot API server is in use; defaults to 300, at most 2000. |
| `BOT_API_ROOT` | optional | Base URL of a Bot API server you run yourself, used instead of the built-in one. |
| `BTC_WALLET_ADDRESS` | optional legacy | Fixed address for legacy BTC Premium mode. |
| `BTC_XPUB` | optional legacy | Extended public key for legacy BTC mode. |
| `BTC_YPUB` | optional legacy | Extended public key in YPUB format. |
| `BTC_ZPUB` | optional legacy | Extended public key in ZPUB format. |
| `LOG_FILE` | optional | Runtime error log path; defaults to `/data/error.log`. |
| `DEBUG_LOG` | optional | Set to `true` or `1` to mirror console output to `/data/debug.log`. |
| `ENABLE_STEALTH_MODE` | optional | Set to `true` or `1` to activate Telegram stealth mode (Premium account only). Off by default: the bot never registers a story view, so anonymity does not depend on it. |
| `DISABLE_STEALTH_MODE` | optional | Legacy override; when set it always disables stealth mode. |

Stars prices, payment enablement, bundle lifetime, delivery state, and statistics are stored in SQLite and managed by the bot. They are intentionally not environment variables.

## Usage

Send the bot a username, phone number, or direct story link. The bot checks for available stories and, in Stars mode, offers the verified result bundle for purchase only when results exist.

Active Premium users and administrators retain the existing bypass behavior. Premium users can retrieve archived stories with `/archive <@username>` and monitor up to five profiles using `/monitor` and `/unmonitor`. Administrators can also fetch the global stories feed with `/globalstories`.

## Live stories and real-time capture

A live story has no file until it ends, when Telegram replaces it with a recording. The bot remembers live stories it sees and checks them every two minutes. It sends the recording to the account's `/monitor` subscribers, and to administrators, Premium users, and (outside Stars mode) anyone who asked for that account while it was live. Users who pay per result are told to search again after it ends. Recordings over 300 MB are sent as a link, or over 2000 MB with the self-hosted server from [Files over 50 MB](#files-over-50-mb). The bot stops waiting after 48 hours.

Monitored stories are also captured as soon as Telegram announces them, which can save a story deleted before the next hourly check. Telegram announces stories only for some accounts, mainly the userbot's contacts, and the hourly check still covers the rest. Administrators can send `/realtime` to see, for each monitored account, how many new stories arrived this way in the last 30 days.

## Development

The application is written in TypeScript. Install Node.js and run:

```bash
npm install -g npm@11.4.1
npm install --legacy-peer-deps
npm run build
npm test
```

To check that the saved userbot login still works after a Telegram library change, stop the bot and run `node dist/tools/check-userbot.js @username` in the new image, with the same `.env` and `/data`. It only reads: it sends no messages and does not write to `/data`.

---

This fork is a heavy rewrite of the original project and aims to provide a simple container-based deployment. See the [LICENSE](LICENSE) for copyright details.

## Profile photo archive

Telegram keeps a user's previous avatars in their photo history until they delete them, and a deleted photo leaves the API for good. Each time monitoring fetches a target's photo history it records every photo it can see and stores a copy under `/data/profile-archive/<target_id>/` the first time each one appears. When a previously seen photo disappears from a complete history read, subscribers receive the archived copy with a deletion notice, and `/profile` appends archived deleted photos after the current ones. `/profile` also shows the public fallback photo a privacy-restricted account chose to display when no regular photos are visible.

Storage is bounded to 100 photos per target and 10 new downloads per cycle. Archives for targets nobody monitors any more are purged after 30 days. Only photos the userbot could already see are ever stored.
