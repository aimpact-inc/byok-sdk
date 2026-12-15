const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** https, or http on this computer, with no spaces, user name, password or fragment. */
export function toolAddress(raw: string): URL | undefined {
  const text = raw.trim();
  if (text === '' || /\s/u.test(text) || !URL.canParse(text)) return undefined;
  const url = new URL(text);
  if (url.username || url.password || url.hash) return undefined;
  return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)) ? url : undefined;
}

/** Letters A to Z, numbers, spaces, dots and hyphens, up to 40 characters. The toolset id is the name's slug. */
export function toolNameId(raw: string): string | undefined {
  const name = raw.trim();
  if (!/^[A-Za-z0-9 .-]{1,40}$/u.test(name)) return undefined;
  const id = name.toLowerCase().split(/[ .-]+/u).filter(Boolean).join('-');
  return id === '' ? undefined : id;
}
