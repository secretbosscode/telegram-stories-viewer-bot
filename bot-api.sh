#!/bin/sh
# Sourced by entrypoint.sh. Runs a Telegram Bot API server inside this
# container so the bot can upload files over the hosted API's 50 MB limit.
#
# BOT_API_ROOT is exported only when the server has proved that it can log this
# bot in. Otherwise the server is stopped and the bot starts on Telegram's
# hosted API, exactly as it would without this file.

BOT_API_PORT=18081

# Keeps the server running. If it cannot stay up, stops the bot ($1) so that
# the container restarts and the check below falls back to the hosted API.
supervise_bot_api() {
  failures=0
  while :; do
    started=$(date +%s)
    telegram-bot-api --local \
      --http-ip-address=127.0.0.1 --http-port="$BOT_API_PORT" \
      --dir=/data/bot-api --temp-dir=/tmp/bot-api || true
    if [ $(($(date +%s) - started)) -ge 60 ]; then failures=0; fi
    failures=$((failures + 1))
    echo "[BotApi] The local server exited (failure $failures of 5)."
    if [ "$failures" -ge 5 ]; then
      echo "[BotApi] The local server cannot stay up; restarting the bot."
      kill -TERM "$1"
      return
    fi
    sleep 2
  done
}

# Usage: start_bot_api [command prefix that drops privileges]
start_bot_api() {
  case "$(echo "${LOCAL_BOT_API:-true}" | tr '[:upper:]' '[:lower:]')" in
    0 | false | no | off) return 0 ;;
  esac
  # An external server was configured, or there is nothing to log in with.
  if [ -n "$BOT_API_ROOT" ] || [ -z "$USERBOT_API_ID" ] || [ -z "$USERBOT_API_HASH" ]; then
    return 0
  fi

  "$@" mkdir -p /data/bot-api /tmp/bot-api || return 0
  # Passed in the environment so they do not show up in the process list.
  export TELEGRAM_API_ID="$USERBOT_API_ID" TELEGRAM_API_HASH="$USERBOT_API_HASH"
  "$@" setsid sh -c '. /usr/local/bin/bot-api.sh; supervise_bot_api "$1"' bot-api "$$" &
  supervisor=$!

  root="http://127.0.0.1:$BOT_API_PORT"
  if "$@" node /usr/local/bin/bot-api-check.js "$root"; then
    export BOT_API_ROOT="$root"
  else
    echo "[BotApi] Using Telegram's hosted Bot API; files over 50 MB will be sent as links."
    # setsid made the supervisor a group leader, so this stops the server too.
    kill -KILL "-$supervisor" 2>/dev/null || true
  fi
  unset TELEGRAM_API_ID TELEGRAM_API_HASH
}
