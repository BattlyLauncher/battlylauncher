import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { redactSupportText } from '../diagnostics/redaction';
import { readPrivateFileWindow } from '../files/read-private-file-window';

const serverLog = /^battly-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.log$/;

export async function serverDiagnostics(root: string, args: Record<string, unknown>, token: string) {
  const directory = join(root, 'logs');
  const info = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {return null;}
    throw error;
  });
  if (!info && args.list === true) {return { source: 'server', files: [] };}
  if (!info?.isDirectory() || info.isSymbolicLink()) {throw Error('remote_log_invalid');}
  if (args.list === true) {
    const files = (await readdir(directory, { withFileTypes: true }))
      .filter(entry => entry.isFile() && serverLog.test(entry.name))
      .map(entry => entry.name).sort().reverse().slice(0, 60)
      .map(id => ({ id, name: id.slice(7, 17) + ' · ' + id.slice(18, 26).replaceAll('-', ':') + ' UTC' }));
    return { source: 'server', files };
  }
  const { id, before } = args;
  if (typeof id !== 'string' || !serverLog.test(id) || (before !== undefined && typeof before !== 'number')) {
    throw Error('remote_log_invalid');
  }
  const path = join(directory, id);
  const file = await lstat(path);
  if (!file.isFile() || file.nlink !== 1) {throw Error('remote_log_invalid');}
  const page = await readPrivateFileWindow(path, 48_000, true, false, typeof before === 'number' ? { before } : {});
  const logs = page.content.toString('utf8').split(/\r?\n/).map(line =>
    /(?:<[^>]{1,32}> |issued server command:|\/(?:login|register|msg|tell|w)\s|rcon\.password|-----BEGIN .*KEY)/i.test(line)
      ? '[REDACTED]' : redactSupportText(line, token),
  ).join('\n');
  return { source: 'server', logs, truncated: page.truncated, before: page.before };
}
