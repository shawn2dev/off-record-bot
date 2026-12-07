const allowedHeaders = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'content-length',
  'content-type',
  'x-discord-locale',
]);

export function sanitizeLogHeaders(headers) {
  const entries =
    headers instanceof Headers
      ? headers.entries()
      : Object.entries(
          headers && typeof headers === 'object' && !Array.isArray(headers)
            ? headers
            : {},
        );
  const safe = {};
  for (const [name, value] of entries) {
    const key = name.toLowerCase();
    if (
      allowedHeaders.has(key) &&
      typeof value === 'string' &&
      value.length <= 256 &&
      !/[\r\n]/.test(value)
    )
      safe[key] = value;
  }
  return safe;
}
