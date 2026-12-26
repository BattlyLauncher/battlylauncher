import { redactSupportText } from './redaction';

export async function uploadMinecraftLog(content: unknown, fetcher = fetch): Promise<string> {
  const maximumBytes = 10 * 1024 * 1024;
  if (typeof content !== 'string' || Buffer.byteLength(content) > maximumBytes || !content.trim()) {
    throw new TypeError('Invalid Minecraft log content');
  }
  const sanitized = redactSupportText(content.split('\n').slice(-25_000).join('\n'));
  const bytes = Buffer.from(sanitized);
  const uploadContent =
    bytes.length > maximumBytes
      ? bytes.subarray(bytes.length - maximumBytes + 3).toString('utf8')
      : sanitized;
  const response = await fetcher('https://api.mclo.gs/1/log', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      source: 'Battly Launcher',
      content: uploadContent,
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    throw new Error('mclo.gs upload failed');
  }
  const result = (await response.json()) as { success?: boolean; id?: unknown } | null;
  if (
    result?.success !== true ||
    typeof result.id !== 'string' ||
    !/^[a-z0-9]{1,32}$/i.test(result.id)
  ) {
    throw new Error('Invalid mclo.gs response');
  }
  return `https://mclo.gs/${result.id}`;
}
