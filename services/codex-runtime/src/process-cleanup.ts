import type { ChildProcess } from 'node:child_process';

// Each POSIX job must be spawned detached so its group is isolated from the
// server and other jobs. Do not unref the child: jobs are still supervised.
export const isolateJobProcessGroup = process.platform !== 'win32';

export function createJobCleanup(child: ChildProcess, graceMs = 5_000): () => Promise<void> {
  let completion: Promise<void> | undefined;
  const signal = (value: NodeJS.Signals | 0): boolean => {
    if (!child.pid) return false; // spawn failure
    try {
      if (isolateJobProcessGroup) {
        process.kill(-child.pid, value);
        return true;
      }
      return child.kill(value);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        console.warn('[codex-runtime] job cleanup failed', (error as NodeJS.ErrnoException).code);
      }
      return false;
    }
  };
  return () => completion ??= new Promise<void>((resolve) => {
    if (!signal('SIGTERM')) {
      resolve();
      return;
    }

    const deadline = Date.now() + graceMs;
    const check = () => {
      if (!signal(0)) {
        resolve();
      } else if (Date.now() >= deadline) {
        // Descendants can survive their leader; do not guard this on exitCode.
        signal('SIGKILL');
        resolve();
      } else {
        setTimeout(check, Math.min(100, deadline - Date.now()));
      }
    };
    setTimeout(check, Math.min(100, graceMs));
  });
}
