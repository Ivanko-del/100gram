/** "Only one voice message plays at a time": starting one pauses whichever
 * was playing before. Generic over anything with pause() so it can be unit
 * tested without a DOM. */
export interface Pausable {
  pause(): void;
}

export function createExclusivePlayback<T extends Pausable>() {
  let current: T | null = null;
  return {
    /** `player` is about to play: pause the previous one. */
    claim(player: T): void {
      if (current && current !== player) current.pause();
      current = player;
    },
    /** `player` stopped / unmounted: forget it if it is the current one. */
    release(player: T): void {
      if (current === player) current = null;
    },
    current(): T | null {
      return current;
    },
  };
}

/** The app-wide registry used by the voice message player. */
export const voicePlayback = createExclusivePlayback<Pausable>();
