import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { notificationErrorCategory } from './notificationErrors.ts';
import type { Updater, UpdateOptions } from './updates.ts';
import type { UpdateErrorCategory } from './updateTracking.ts';

type PromptOptions = Pick<UpdateOptions, 'userData' | 'openExternal' | 'promptRelease' | 'showReady' |
  'confirmRestart' | 'restartAndInstall' | 'report'> & {
  installer: string;
  manual: () => boolean;
  current: (target: string) => boolean;
  failure: (error: unknown) => { outcome: 'failure'; error_category: UpdateErrorCategory };
};

// Loaded alongside the downloader on the first check. Keep the current
// version and manual intent live across asynchronous notification callbacks.
export function createUpdatePrompts({
  report, confirmRestart, restartAndInstall, showReady, userData, promptRelease,
  openExternal, installer, manual, current, failure,
}: PromptOptions) {
  const prompted = new Set<string>();

  async function offerRestart(ready: Updater, target: string) {
    const prompt = { target, prompt: 'restart' } as const;
    let restart;
    try {
      restart = await confirmRestart(target, () => report?.({ type: 'prompt_shown', ...prompt }));
    } catch (error) {
      report?.({ type: 'prompt_failed', ...prompt, action: 'show', ...failure(error) });
      return 'failed' as const;
    }
    if (restart === undefined) return;
    report?.({ type: 'prompt_choice', ...prompt, choice: restart ? 'restart_install' : 'later' });
    if (restart) await restartAndInstall(ready, target);
  }

  async function notifyReady(ready: Updater, target: string) {
    const prompt = { target, prompt: 'notification' } as const;
    let clicked = false;
    const restart = () => {
      if (clicked || !current(target)) return;
      clicked = true;
      report?.({ type: 'prompt_choice', ...prompt, choice: 'restart_install' });
      void restartAndInstall(ready, target);
    };
    const failed = (error?: unknown) => report?.({
      type: 'prompt_failed', ...prompt, action: 'show', outcome: 'failure', error_category: notificationErrorCategory(error),
    });
    try {
      await showReady(target, restart, () => report?.({ type: 'prompt_shown', ...prompt }), failed);
    } catch (error) {
      failed(error);
    }
  }

  async function offerRelease(version: string): Promise<'open' | 'failed' | void> {
    if (!manual() && prompted.has(version)) return;
    const prompt = { target: version, prompt: 'release' } as const;
    const shown = () => report?.({ type: 'prompt_shown', ...prompt });
    let action: 'show' | 'open' | 'skip' = 'show';
    try {
      const file = path.join(userData, 'skipped-release.txt');
    // fail-open: a missing or unreadable preference means no release is skipped.
      const skipped = await readFile(file, 'utf8').catch(() => '');
      if (!manual() && skipped === version) return;
      const choice = await promptRelease(version, shown);
      if (!choice) return;
      prompted.add(version);
      report?.({ type: 'prompt_choice', ...prompt,
        choice: choice === 'skip' ? 'skip_version' : choice === 'open' ? 'open_download' : 'later' });
      if (choice === 'later') return;
      action = choice;
      if (choice === 'skip') await writeFile(file, version, 'utf8');
      if (choice === 'open') await openExternal(installer);
    } catch (error) {
      report?.({ type: 'prompt_failed', ...prompt, action, ...failure(error) });
      return action === 'open' ? 'open' : 'failed';
    }
  }

  return { offerRestart, notifyReady, offerRelease };
}
