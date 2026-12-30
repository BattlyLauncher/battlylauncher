import type { ModInstallRequest } from '../../shared/mods/mod-contract';
import { curseForgeProjectId } from '../../shared/mods/mod-contract';
import { redactSupportText } from './redaction';

/** Public catalogue identifiers only. Never copy IPC arguments, destinations or world names. */
export function modIncidentContext(request: ModInstallRequest) {
  const { projectId, versionId, gameVersion, projectType, loader, packModLoader } = request;
  const provider = curseForgeProjectId(projectId) ? 'curseforge' : 'modrinth';
  const options = ['provider=' + provider, 'projectType=' + projectType];
  const publicId = /^(?:curseforge-\d{1,10}|[a-zA-Z0-9]{8}|\d{1,10})$/;
  if (publicId.test(projectId)) {
    options.push('projectId=' + projectId);
  }
  if (versionId && publicId.test(versionId)) {
    options.push('versionId=' + versionId);
  }
  const gameLoader = packModLoader || loader;
  return {
    ...(/^(?:\d{1,2}\.\d+(?:\.\d+)?(?:[- ](?:pre|rc|snapshot)[- ]?\d+)?|\d{2}w\d{2}[a-z])$/i.test(
      gameVersion,
    )
      ? { version: gameVersion }
      : {}),
    ...(/^(?:fabric|forge|neoforge|quilt|vanilla|optifine|iris|sodium|minecraft)$/i.test(gameLoader)
      ? { loader: gameLoader }
      : {}),
    options,
  };
}

function safeField(error: unknown, key: string): unknown {
  if (!error || typeof error !== 'object') {
    return undefined;
  }
  return Object.getOwnPropertyDescriptor(error, key)?.value;
}

// Only stack frames are copied from a stack. Error headers can contain request bodies,
// local paths or console output, so reconstruct them from the sanitized message below.
function frame(line: string): string {
  const text = line.trim();
  if (!text.startsWith('at ') || text.length > 1500) {
    return '';
  }
  const body = text.slice(3).replace(/\)$/, '');
  const paren = body.indexOf(' (');
  const name = paren > 0 ? body.slice(0, paren) : '';
  const location = body.slice(paren < 0 ? 0 : paren + 2);
  const file = location.slice(Math.max(location.lastIndexOf('/'), location.lastIndexOf('\\')) + 1);
  if (!/^[\w.-]{1,100}\.[cm]?[jt]s:\d{1,8}:\d{1,6}$/.test(file)) {
    return '';
  }
  return '    at ' + (/^[\w.$#<> -]{1,140}$/.test(name) ? name + ' (' + file + ')' : file);
}

function cleanMessage(text: string, token: string): string {
  const line = text
    .slice(0, 2048)
    .split(/[\r\n]/, 1)[0]
    .replace(/(?:[a-z]{2,12}:\/\/|www\.)\S+/gi, '[REDACTED_URL]');
  if (
    /authorization|cookie|credentials?|bearer|password|contraseña|session[_ -]?id|secret|\b(?:chat|login|username|passwd|pin|otp|jwt|xuid)\b|token|api[_ -]?key|private key|--\w+|\[chat\]/i.test(
      line,
    )
  ) {
    return '';
  }
  return redactSupportText(
    line.replace(/(?:[a-z]:[\\/]|\\\\|(?:^|[\s"'(=:])\/)[^\r\n]*/i, ' [REDACTED_PATH]'),
    token,
  )
    .replace(/\p{Cc}/gu, ' ')
    .replace(
      /(?:[A-Za-z0-9_-]{32,}|[a-f0-9-]{32,}|(?:[0-9a-f]{0,4}:){4,}[0-9a-f:]+)/gi,
      '[REDACTED]',
    )
    .replace(/[^\s]*@[^\s]*/g, '[REDACTED]')
    .trim();
}

export function operationIncident(
  operation: string,
  category: string,
  error: unknown,
  token: string,
) {
  // For account services and private user content only the fixed category is useful.
  const privateOperation =
    /^(?:accounts?|auth|social|mybattly|google-drive|music|settings):/.test(operation) ||
    category === 'authentication';
  if (privateOperation) {
    return { operation, category, message: operation + ' (' + category + ')' };
  }
  const lines: string[] = [];
  let message = '',
    errorName = '',
    code = '',
    truncated = false;
  const seen = new Set<unknown>();
  for (
    let current: unknown = error;
    current && !seen.has(current) && seen.size < 5;
    current = safeField(current, 'cause')
  ) {
    seen.add(current);
    const rawName =
      safeField(current, 'name') ?? (current instanceof Error ? current.name : undefined);
    const name =
      typeof rawName === 'string' &&
      /^[A-Za-z_][A-Za-z0-9_]{0,75}(?:Error|Exception)$/.test(rawName)
        ? rawName
        : 'Error';
    const rawCode = safeField(current, 'code') ?? safeField(current, 'status');
    if (
      !code &&
      ((typeof rawCode === 'string' && /^[a-z][a-z0-9_.-]{0,30}$/i.test(rawCode)) ||
        (typeof rawCode === 'number' &&
          Number.isInteger(rawCode) &&
          rawCode >= 100 &&
          rawCode <= 599))
    ) {
      code = String(rawCode);
    }
    const raw =
      typeof current === 'string'
        ? current
        : (safeField(current, 'message') ?? safeField(current, 'error'));
    const clean = typeof raw === 'string' ? cleanMessage(raw, token) : '';
    if (clean.length > 1400 || (typeof raw === 'string' && raw.length > 2048)) {
      truncated = true;
    }
    const summary = clean.slice(0, 1400) || operation + ' (' + category + ')';
    message ||= summary;
    errorName ||= name;
    lines.push((seen.size > 1 ? 'Caused by: ' : '') + name + ': ' + summary);
    // Recent V8 builds materialize Error.stack through a lazy getter.
    const stack = current instanceof Error ? current.stack : safeField(current, 'stack');
    if (typeof stack === 'string') {
      if (stack.length > 16000) {
        truncated = true;
      }
      for (const line of stack.slice(0, 16000).split('\n', 100)) {
        const sanitized = frame(line);
        if (sanitized && !sanitized.includes(token)) {
          lines.push(sanitized);
        }
      }
    }
  }
  const stack = lines.join('\n');
  return {
    operation,
    category,
    message: message || operation + ' (' + category + ')',
    ...(errorName ? { errorName } : {}),
    ...(code ? { code } : {}),
    ...(lines.length > 1 ? { stack: stack.slice(0, 9000) } : {}),
    ...(truncated || stack.length > 9000 ? { truncated: true } : {}),
  };
}
