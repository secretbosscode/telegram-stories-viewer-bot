// Exits 0 once the Bot API server at argv[2] has logged this bot in, or 1 if it
// has not within the time limit. Never prints the token.
const token = process.env.NODE_ENV === 'development'
  ? process.env.DEV_BOT_TOKEN
  : process.env.PROD_BOT_TOKEN;
const deadline = Date.now() + (Number(process.env.BOT_API_CHECK_MS) || 45_000);

function fail(reason) {
  console.log(`[BotApi] The local server is not usable: ${reason}.`);
  process.exit(1);
}

(async () => {
  if (!token) fail('no bot token is set');
  let reason = 'no answer';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${process.argv[2]}/bot${token}/getMe`, {
        signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
      });
      const body = await response.json();
      if (body.ok && body.result?.is_bot) process.exit(0);
      reason = String(body.description ?? 'unexpected answer');
      if (body.error_code === 401) break;
    } catch {
      // Still starting, or still logging in.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  fail(reason);
})();
