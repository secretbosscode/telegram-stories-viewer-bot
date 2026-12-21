import { Api } from 'teleproto';

export type StoryUpdateListener = (update: Api.UpdateStory) => void | Promise<void>;

/**
 * Connects the userbot's update handler to the services that act on story
 * updates. The services import the userbot, so the userbot cannot import them.
 */
const listeners = new Set<StoryUpdateListener>();

export function onStoryUpdate(listener: StoryUpdateListener): void {
  listeners.add(listener);
}

/** Runs every listener; one that fails never affects the others or the caller. */
export async function emitStoryUpdate(update: Api.UpdateStory): Promise<void> {
  await Promise.all(
    [...listeners].map(async (listener) => {
      try {
        await listener(update);
      } catch (error) {
        console.error('[StoryUpdates] Listener failed:', error);
      }
    }),
  );
}
