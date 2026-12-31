type Origin = { authorId?: string; fromQuery?: string };
const validId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{24}$/i.test(value);

export class NoteOrigins {
  private readonly entries = new Map<string, { source: Origin; expires: number }>();

  private key(scope: string, noteId: string) {
    return JSON.stringify([scope, noteId.toLowerCase()]);
  }

  lookup(scope: string, noteId: unknown): Origin | undefined {
    if (!validId(noteId)) return;
    const key = this.key(scope, noteId);
    const entry = this.entries.get(key);
    if (entry && entry.expires > Date.now()) return { ...entry.source };
    this.entries.delete(key);
  }

  remember(scope: string, output: Record<string, unknown>) {
    const now = Date.now();
    for (const [key, row] of this.entries) if (row.expires <= now) this.entries.delete(key);
    const save = (noteId: unknown, author: unknown, query?: unknown) => {
      if (!validId(noteId)) return;
      const key = this.key(scope, noteId);
      const source: Origin = {};
      if (validId(author)) source.authorId = author.toLowerCase();
      if (
        typeof query === 'string' &&
        query.length <= 100 &&
        query.trim() &&
        !/(?:https?:\/\/|[\r\n]|xsec_|\b(?:token|session|password|api[_-]?key)\s*[:=])/i.test(query)
      )
        source.fromQuery = query;
      if (!source.authorId && !source.fromQuery) return;
      this.entries.delete(key);
      this.entries.set(key, { source, expires: now + 10 * 60_000 });
    };
    if (Array.isArray(output.notes))
      for (const note of output.notes) save(note.noteId, note.authorId, output.query);
    for (const rows of [output.citations, output.illustrations])
      if (Array.isArray(rows))
        for (const row of rows) if (row.type === 'note') save(row.id, row.authorId);
    if (validId(output.noteId) && !this.lookup(scope, output.noteId))
      save(output.noteId, (output.author as { userId?: unknown } | undefined)?.userId);
    while (this.entries.size > 500) this.entries.delete(this.entries.keys().next().value!);
  }
}
