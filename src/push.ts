import { resolve } from "node:path";

/**
 * A shell command that runs `git push`: at line/command start, after ; && || | ( { ! then do, inside bash -c '...',
 * behind env assignments or sudo/time/command/env/exec/nohup, with /usr/bin/git, and with git options before `push`.
 * Group 1 = env/wrapper prefix, group 2 = git options (holds -C <dir>), group 3 = push args.
 */
export const PUSH =
  /(?:^|[\n;&|({!'"]|\bthen\b|\bdo\b)\s*((?:(?:sudo|time|command|env|exec|nohup)\s+|\w+=\S*\s+)*)(?:\S*\/)?git((?:\s+-[\w-]+(?:=\S+|\s+(?:"[^"\n]*"|'[^'\n]*'|(?![-;&|"'])(?!push\b)\S+))?)*)\s+push(?=$|[\s;&|)'"])([^\n;&|]*)/;

export type PushInfo = { dir: string; skip: boolean; noCopy: boolean };

/** Where the push runs and whether it can ship copy. null = not a push. */
export function parsePush(command: string, cwd: string): PushInfo | null {
  const m = command.match(PUSH);
  if (!m) return null;
  const [, prefix, gitOpts, args] = m;
  const unq = (s: string) => s.replace(/^["']|["']$/g, "");
  // `cd <dir> && git push`: the last cd before the push decides the repo.
  let dir = cwd;
  for (const c of command.slice(0, m.index).matchAll(/\bcd\s+("[^"]+"|'[^']+'|[^\s;&|]+)/g)) dir = resolve(dir, unq(c[1]));
  const c = gitOpts.match(/-C\s+("[^"]+"|'[^']+'|\S+)/);
  if (c) dir = resolve(dir, unq(c[1]));
  return {
    dir,
    skip: /\bAI_DETECTOR_SKIP=1\b/.test(prefix),
    // Deleting a remote branch ships nothing.
    noCopy: /(?:^|\s)(?:--delete|-d)(?:\s|$)|(?:^|\s):\S/.test(args),
  };
}
