// Offline preview only. One fixed cohort per approved period, never an export endpoint.
export function aggregate(rows: ReadonlyArray<{ uid: string; kind: string }>) {
  if (rows.length > 1000) return null;
  const people = new Set<string>();
  for (const row of rows) {
    if (row.kind === 'match' && typeof row.uid === 'string' && row.uid.trim()) people.add(row.uid);
  }
  return people.size >= 20 ? { participants: Math.floor(people.size / 10) * 10 } : null;
}
