// Preserve hidden link targets and bare domains recognized by Telegram in the prompt text.
export function withTelegramLinks(
  text: string,
  entities:
    | readonly {
        className: string;
        url?: string;
        offset?: number;
        length?: number;
      }[]
    | null = [],
): string {
  const links = new Set<string>();
  for (const entity of entities ?? []) {
    const raw =
      entity.className === 'MessageEntityTextUrl'
        ? entity.url
        : entity.className === 'MessageEntityUrl' &&
            entity.offset !== undefined &&
            entity.length !== undefined
          ? text.slice(entity.offset, entity.offset + entity.length)
          : undefined;
    if (!raw) continue;
    try {
      const url = new URL(/^[\w+.-]+:\/\//.test(raw) ? raw : 'https://' + raw);
      if (['http:', 'https:'].includes(url.protocol) && !text.includes(url.href))
        links.add(url.href);
    } catch {
      /* Ignore malformed URL metadata. */
    }
  }
  return links.size ? text + '\n\n链接：\n' + [...links].join('\n') : text;
}
