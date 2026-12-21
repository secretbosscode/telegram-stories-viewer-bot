import type { Context } from 'telegraf';
import { listAllMonitors } from 'db';
import { t } from 'lib/i18n';
import { replyChunks } from 'lib/helpers';
import { formatMonitorTarget } from 'services/monitor-service';
import { getStoryCoverage } from 'services/story-coverage';

/** Shows the admin which monitored accounts send real-time story updates. */
export async function sendRealtimeReport(ctx: Context, locale: string): Promise<void> {
  const labels = new Map(
    listAllMonitors().map((monitor) => [monitor.target_id, formatMonitorTarget(monitor)]),
  );
  const coverage = getStoryCoverage();
  const lines = [...labels].map(([targetId, user]) => {
    const seen = coverage.get(targetId);
    if (!seen) return t(locale, 'realtime.noStories', { user });
    const total = seen.viaUpdate + seen.viaPoll;
    return t(locale, 'realtime.line', { user, count: seen.viaUpdate, total });
  });
  await replyChunks(
    ctx,
    lines.length > 0
      ? [t(locale, 'realtime.header'), '', ...lines].join('\n')
      : t(locale, 'realtime.noMonitors'),
  );
}
