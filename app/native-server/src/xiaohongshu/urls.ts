export function publicReaderUrl(value: string): string {
  if (!/^https?:\/\/(?:[a-z0-9.-]+\.)?xiaohongshu\.com[/?#]/i.test(value) || !URL.canParse(value))
    return value;
  const url = new URL(value);
  for (const key of Array.from(url.searchParams.keys())) {
    if (!/^(?:keyword|searchKeyWord)$/i.test(key)) url.searchParams.delete(key);
  }
  url.hash = '';
  return url.href;
}
