// Diagnostics for player-request failures. Everything here is safe to log:
// cookie names and sizes only, never cookie values or tokens.

// Summarize a Cookie header without exposing any value.
export function cookieDiagnostics(cookieHeader) {
  const header = typeof cookieHeader === 'string' ? cookieHeader : '';
  const names = [];
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (name) names.push(name);
  }
  return {
    cookieBytes: Buffer.byteLength(header, 'utf8'),
    cookieCount: names.length,
    cookieNames: names,
    hasSapisid: names.includes('SAPISID') || names.includes('__Secure-3PAPISID')
  };
}

// Flatten an error response body into one bounded log line.
export function truncateBody(body, maxLength = 500) {
  if (body === undefined || body === null) return '';
  const text = (typeof body === 'string' ? body : JSON.stringify(body))
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength)}...[truncated ${text.length - maxLength} chars]`;
}
