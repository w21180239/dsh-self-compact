/**
 * Where the full pre-compaction conversation can be searched. The host keeps
 * it: the session log is append-only.
 *
 * @module dsh-self-compact/history
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Newest generation of one session's log under the shipped JSONL layout:
 * `<home>/sessions/<project>/<session id>/session[.vN].jsonl[.zstd]`.
 * @param {string} id - session id.
 * @param {string} [home] - dsh home directory.
 * @returns {string | undefined} absolute path; undefined under another layout or store.
 */
export function sessionLogFile(id, home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')) {
  const root = path.join(home, 'sessions');
  try {
    for (const project of fs.readdirSync(root)) {
      const dir = path.join(root, project, id);
      if (!fs.existsSync(dir)) continue;
      const version = (name) => Number(/^session(?:\.v(\d+))?\.jsonl(?:\.zstd)?$/.exec(name)?.[1] ?? 0);
      const logs = fs.readdirSync(dir).filter((name) => /^session(\.v\d+)?\.jsonl(\.zstd)?$/.test(name));
      const newest = logs.sort((a, b) => version(b) - version(a))[0];
      if (newest) return path.join(dir, newest);
    }
  } catch {
    // No such store.
  }
  return undefined;
}
