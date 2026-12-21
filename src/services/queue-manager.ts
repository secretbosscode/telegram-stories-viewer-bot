// src/services/queue-manager.ts

import {
  enqueueDownloadFx,
  getNextQueueItemFx,
  markProcessingFx,
  markDoneFx,
  markErrorFx,
  cleanupQueueFx,
  runMaintenanceFx,
  wasRecentlyDownloadedFx,
  getDownloadCooldownRemainingFx,
  isDuplicatePendingFx,
  getQueueStatsFx,
  findPendingJobFx,
  recordUserRequestFx,
  countRecentUserRequestsFx,
  countPendingJobsFx,
} from 'db/effects';
import { BOT_ADMIN_ID } from 'config/env-config';
import { bot } from 'index';
import { sendTemporaryMessage } from 'lib';
import { UserInfo, DownloadQueueItem, SendStoriesFxParams } from 'types';
import { t } from 'lib/i18n';
import {
  getAllStoriesFx,
  getParticularStoryFx,
  getGlobalStoriesFx,
  getArchivedStoriesFx,
} from 'controllers/get-stories';
import { sendStoriesFx } from 'controllers/send-stories';
import { isUserPremium } from 'services/premium-service';

export const PROCESSING_TIMEOUT_MS = 10 * 60 * 1000;
export const PAGINATED_PROCESSING_TIMEOUT_MS = PROCESSING_TIMEOUT_MS;
export const PAID_DELIVERY_HARD_TIMEOUT_MS = 20 * 60 * 1000;

const COOLDOWN_HOURS = { free: 12, premium: 2, admin: 0 };

function formatEta(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}m ${s}s`;
}

function getRequesterId(task: UserInfo, fallbackChatId: string): string {
  return String(task.user?.id ?? fallbackChatId);
}

function restoreRequesterEntitlement(task: UserInfo, fallbackChatId: string): UserInfo {
  const requesterId = getRequesterId(task, fallbackChatId);
  return {
    ...task,
    isPremium:
      requesterId === String(BOT_ADMIN_ID) ||
      isUserPremium(requesterId),
  };
}

export async function getQueueStatusForUser(telegram_id: string, locale = 'en'): Promise<string> {
  const jobId = await findPendingJobFx(telegram_id);
  if (!jobId) {
    return t(locale, 'queue.empty');
  }
  const { position, eta } = await getQueueStatsFx(jobId);
  return t(locale, 'queue.position', { position, eta: formatEta(eta) });
}

function getCooldownHours({ isPremium, isAdmin }: { isPremium?: boolean; isAdmin?: boolean }) {
  if (isAdmin) return COOLDOWN_HOURS.admin;
  if (isPremium) return COOLDOWN_HOURS.premium;
  return COOLDOWN_HOURS.free;
}

export async function handleNewTask(user: UserInfo) {
  const { chatId: telegram_id, link: target_username, nextStoriesIds } = user;
  const requesterId = getRequesterId(user, telegram_id);
  const is_admin = requesterId === BOT_ADMIN_ID.toString();
  const isPremium = is_admin || isUserPremium(requesterId) || Boolean(user.isPremium);
  const cooldown = getCooldownHours({ isPremium, isAdmin: is_admin });

  try {
    if (user.storyRequestType === 'global' && !is_admin) {
      await sendTemporaryMessage(
        bot,
        telegram_id,
        t(user.locale, 'global.adminOnly'),
      );
      return;
    }

    const isPaginatedRequest = Array.isArray(nextStoriesIds) && nextStoriesIds.length > 0;

    if (!is_admin && !isPaginatedRequest) {
      const recent = await countRecentUserRequestsFx({ telegram_id, window: 60 });
      if (recent >= 5) {
        await sendTemporaryMessage(
          bot,
          telegram_id,
          t(user.locale, 'queue.rateLimit'),
        );
        return;
      }

      const pending = await countPendingJobsFx(telegram_id);
      if (pending >= 3) {
        await sendTemporaryMessage(
          bot,
          telegram_id,
          t(user.locale, 'queue.pendingLimit'),
        );
        return;
      }

      await recordUserRequestFx(telegram_id);
    }

    if (!isPaginatedRequest) {
      if (await wasRecentlyDownloadedFx({ telegram_id, target_username, hours: cooldown })) {
        const remaining = await getDownloadCooldownRemainingFx({ telegram_id, target_username, hours: cooldown });
        const h = Math.floor(remaining / 3600);
        const m = Math.floor((remaining % 3600) / 60);
        await sendTemporaryMessage(
          bot,
          telegram_id,
          t(user.locale, 'queue.cooldown', { user: target_username, hours: cooldown, h, m }),
        );
        return;
      }
    }

    if (await isDuplicatePendingFx({ telegram_id, target_username, nextStoriesIds })) {
      await sendTemporaryMessage(
        bot,
        telegram_id,
        t(user.locale, 'queue.already'),
      );
      return;
    }

    const jobDetails: UserInfo = {
      ...user,
      isPremium,
      storyRequestType: Array.isArray(nextStoriesIds) && nextStoriesIds.length > 0
        ? 'paginated'
        : user.storyRequestType,
      isPaginated: Array.isArray(nextStoriesIds) && nextStoriesIds.length > 0,
    };

    const delaySeconds = isPaginatedRequest ? 60 : 0;

    const jobId = await enqueueDownloadFx({
      telegram_id,
      target_username,
      task_details: jobDetails,
      delaySeconds,
    });
    try {
      const { position, eta } = await getQueueStatsFx(jobId);
      await sendTemporaryMessage(
        bot,
        telegram_id,
        t(user.locale, 'queue.enqueued', { user: target_username, position, eta: formatEta(eta) }),
      );
    } catch (notifyError) {
      // The job is already queued; a failed acknowledgement (blocked bot,
      // deleted group) must not prevent it from being scheduled below.
      console.warn('[handleNewTask] Could not acknowledge enqueue:', notifyError);
    }

    scheduleQueueWake(delaySeconds);
  } catch (error: any) {
    console.error('[handleNewTask] Error during task validation/enqueueing:', error);
    await bot.telegram
      .sendMessage(telegram_id, t(user.locale, 'queue.enqueueError'))
      .catch(() => {});
  }
}

/**
 * Wakes the queue processor now, and again once a deferred job becomes visible.
 * getNextQueueItem ignores rows whose enqueued_ts is in the future, so a delayed
 * job needs an explicit timer or it would wait for unrelated traffic.
 */
function scheduleQueueWake(delaySeconds: number): void {
  setImmediate(() => {
    processQueue().catch((error) =>
      console.error('[QueueManager] processQueue failed:', error),
    );
  });
  if (delaySeconds > 0) {
    const timer = setTimeout(() => {
      processQueue().catch((error) =>
        console.error('[QueueManager] Delayed processQueue failed:', error),
      );
    }, delaySeconds * 1000 + 500);
    timer.unref?.();
  }
}

let isProcessing = false;
// Tracks whether the "queue is empty" notice has already been logged, so the
// periodic poll reports the transition to idle once instead of every tick.
let loggedIdle = false;

export async function processQueue() {
  // Claim the processor synchronously, before any await. Reading the flag and
  // then awaiting left a window in which a second scheduled processQueue could
  // pass the guard and pick up the same pending row, delivering it twice.
  if (isProcessing) {
    return;
  }
  isProcessing = true;

  let job: DownloadQueueItem | null = null;
  try {
    job = await getNextQueueItemFx();
  } catch (error) {
    isProcessing = false;
    console.error('[QueueManager] Failed to read the next queue item:', error);
    return;
  }

  if (!job) {
    isProcessing = false;
    if (!loggedIdle) {
      loggedIdle = true;
      console.log('[QueueManager] Queue is empty. Processor is idle.');
    }
    return;
  }
  loggedIdle = false;

  // Everything from here on must release the processor on any failure path, or
  // the queue stalls until the process restarts.
  let currentTask: UserInfo;
  try {
    await markProcessingFx(job.id);

    // getNextQueueItem historically refreshes Premium from the queue chat ID.
    // In a group that is the negative group ID, not the requesting member. Restore
    // authorization from the preserved requester before discovery/payment checks.
    currentTask = restoreRequesterEntitlement(
      { ...job.task, chatId: job.chatId, instanceId: job.id },
      job.chatId,
    );
    const requesterId = getRequesterId(currentTask, job.chatId);

    if (
      currentTask.storyRequestType === 'global' &&
      requesterId !== BOT_ADMIN_ID.toString()
    ) {
      await markErrorFx({ jobId: job.id, message: 'Admin only' });
      await sendTemporaryMessage(
        bot,
        job.chatId,
        t(currentTask.locale, 'global.adminOnly'),
      ).catch(() => {});
      isProcessing = false;
      await cleanupQueueFx();
      await runMaintenanceFx();
      setImmediate(() => {
        processQueue().catch((error) =>
          console.error('[QueueManager] processQueue failed:', error),
        );
      });
      return;
    }
  } catch (error) {
    // A failure here (DB error, or a 403 from a user who blocked the bot) must
    // not strand the processor flag.
    isProcessing = false;
    console.error(`[QueueManager] Failed to start job ${job.id}:`, error);
    await markErrorFx({ jobId: job.id, message: 'Failed to start processing' }).catch(() => {});
    setImmediate(() => {
        processQueue().catch((error) =>
          console.error('[QueueManager] processQueue failed:', error),
        );
      });
    return;
  }

  let timedOut = false;
  let deliveryStarted = false;
  let deliverySucceeded = false;
  let hardTimeoutId: NodeJS.Timeout | undefined;
  const timeoutMs = currentTask.storyRequestType === 'paginated'
    ? PAGINATED_PROCESSING_TIMEOUT_MS
    : PROCESSING_TIMEOUT_MS;

  const timeoutId = setTimeout(async () => {
    if (currentTask.starsBundleId && deliveryStarted) {
      const remainingMs = Math.max(1, PAID_DELIVERY_HARD_TIMEOUT_MS - timeoutMs);
      console.warn(
        `[QueueManager] Paid delivery ${currentTask.starsBundleId} exceeded the normal timeout; arming a hard deadline in ${remainingMs}ms.`,
      );
      hardTimeoutId = setTimeout(() => {
        if (!deliveryStarted || timedOut) return;
        timedOut = true;
        console.error(
          `[QueueManager] Paid delivery ${currentTask.starsBundleId} exceeded the hard deadline; releasing the queue but retaining its processing row until the active Telegram send exits.`,
        );
        void sendTemporaryMessage(
          bot,
          job.chatId,
          t(currentTask.locale, 'queue.processingTimeout', { user: currentTask.link }),
        ).catch(() => {});
        isProcessing = false;
        setImmediate(() => {
        processQueue().catch((error) =>
          console.error('[QueueManager] processQueue failed:', error),
        );
      });
      }, remainingMs);
      return;
    }
    timedOut = true;
    try {
      await markErrorFx({ jobId: job.id, message: 'Processing timeout' });
      await sendTemporaryMessage(
        bot,
        job.chatId,
        t(currentTask.locale, 'queue.processingTimeout', { user: currentTask.link }),
      );
    } catch (error) {
      // Never let the timeout path reject: it runs detached from the main flow,
      // and a rejection here would leave the processor claimed.
      console.error(`[QueueManager] Timeout handling failed for job ${job.id}:`, error);
    } finally {
      isProcessing = false;
      setImmediate(() => {
        processQueue().catch((error) =>
          console.error('[QueueManager] processQueue failed:', error),
        );
      });
    }
  }, timeoutMs);

  try {
    console.log(`[QueueManager] Starting processing for ${currentTask.link} (Job ID: ${job.id})`);

    const storiesResult = currentTask.storyRequestType === 'global'
      ? await getGlobalStoriesFx(currentTask)
      : currentTask.storyRequestType === 'archived'
        ? await getArchivedStoriesFx(currentTask)
        : currentTask.linkType === 'username'
          ? await getAllStoriesFx(currentTask)
          : await getParticularStoryFx(currentTask);

    if (typeof storiesResult === 'string') {
      throw new Error(storiesResult);
    }

    let taskForSend = currentTask;
    let storiesPayload: Record<string, unknown> = storiesResult as Record<string, unknown>;

    if (
      currentTask.storyRequestType === 'global' &&
      storiesResult &&
      typeof storiesResult === 'object'
    ) {
      const { globalStoriesState, globalStoriesHasMore, ...rest } = storiesResult as Record<string, unknown>;
      storiesPayload = rest;
      taskForSend = {
        ...currentTask,
        globalStoriesState: typeof globalStoriesState === 'string' ? globalStoriesState : undefined,
        globalStoriesHasMore: typeof globalStoriesHasMore === 'boolean'
          ? globalStoriesHasMore
          : Boolean(globalStoriesHasMore),
      };
    }

    const payload: SendStoriesFxParams = { task: taskForSend, ...(storiesPayload as object) };
    if (!timedOut) {
      deliveryStarted = true;
      try {
        await sendStoriesFx(payload);
        deliverySucceeded = true;
      } finally {
        deliveryStarted = false;
        if (hardTimeoutId) clearTimeout(hardTimeoutId);
        if (timedOut) {
          if (deliverySucceeded) {
            await markDoneFx(job.id).catch((error) => {
              console.error(`[QueueManager] Could not finalize late successful job ${job.id}:`, error);
            });
          } else {
            await markErrorFx({ jobId: job.id, message: 'Paid delivery failed after hard timeout' }).catch((error) => {
              console.error(`[QueueManager] Could not finalize late failed job ${job.id}:`, error);
            });
            if (currentTask.starsBundleId) {
              const { refundUndeliverableStarsBundle } = await import('./stars-payment');
              await refundUndeliverableStarsBundle(currentTask.starsBundleId).catch((error) => {
                console.error(
                  `[QueueManager] Stars refund failed after timed-out worker exit for ${currentTask.starsBundleId}:`,
                  error,
                );
              });
            }
          }
        }
      }
      if (!timedOut) {
        await markDoneFx(job.id);
        if (currentTask.starsBundleId) {
          const { finalizeDeferredStarsRefund } = await import('./stars-payment');
          await finalizeDeferredStarsRefund(currentTask.starsBundleId).catch((error) => {
            console.error(`[QueueManager] Deferred Stars refund failed for ${currentTask.starsBundleId}:`, error);
          });
        }
        console.log(`[QueueManager] Finished processing for ${currentTask.link} (Job ID: ${job.id})`);
      }
    }
  } catch (error: any) {
    if (!timedOut) {
      console.error(`[QueueManager] Error processing job ${job.id} for ${currentTask.link}:`, error);
      await markErrorFx({ jobId: job.id, message: error?.message || 'Unknown processing error' });
      if (currentTask.starsBundleId) {
        const { finalizeDeferredStarsRefund } = await import('./stars-payment');
        await finalizeDeferredStarsRefund(currentTask.starsBundleId).catch((refundError) => {
          console.error(
            `[QueueManager] Deferred Stars refund failed after error for ${currentTask.starsBundleId}:`,
            refundError,
          );
        });
      }
      await bot.telegram.sendMessage(
        job.chatId,
        t(currentTask.locale, 'queue.processingError', {
          user: currentTask.link,
          reason: error?.message || 'Unknown error',
        }),
      );
    }
  } finally {
    clearTimeout(timeoutId);
    if (hardTimeoutId) clearTimeout(hardTimeoutId);
    if (!timedOut) {
      isProcessing = false;
      await cleanupQueueFx();
      await runMaintenanceFx();
      setImmediate(() => {
        processQueue().catch((error) =>
          console.error('[QueueManager] processQueue failed:', error),
        );
      });
    } else {
      await cleanupQueueFx();
      await runMaintenanceFx();
    }
  }
}
