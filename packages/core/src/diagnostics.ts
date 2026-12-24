/** Redact at the error boundary as well as at UI/CLI output (including copied reports). */
export function redactDiagnostic(input: unknown, secrets: Array<string | undefined> = []): string {
  let text = input instanceof Error ? input.message : String(input);
  for (const secret of secrets.filter((v): v is string => typeof v === 'string' && !!v).sort((a, b) => b.length - a.length)) {
    text = text.split(secret).join('[redacted]');
  }
  return text
    .replace(/(https?:\/\/)(?:[^\s/@]+@)?([^/?#\s"'<>\]]+)([/?#][^\s"'<>\]]*)?/gi,
      (_, scheme, host, rest: string = '') => {
        const endpoint = rest.split(/[?#]/)[0];
        const publicPath = /^\/(?:api\/v4\/file-urls\/batch|(?:v1\/)?chat\/completions)\/?$/.test(endpoint);
        return scheme + host + (publicPath ? endpoint : '');
      })
    .replace(/\b(Bearer|Basic)\s+[^\s,"'<>]+/gi, '$1 [redacted]')
    .replace(/(["']?(?:authorization|(?:x-)?api[-_]?key|(?:access[-_]?)?token|x-zmt-token|signature|password|secret)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,}]+)/gi, '$1[redacted]')
    .replace(/\bsk-[\w-]{6,}/gi, '[redacted]');
}
