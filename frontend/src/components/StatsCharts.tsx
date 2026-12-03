// The headline numbers on /stats. The tables below them are the full, exact
// view of the same counts.

const n = (value: number) => value.toLocaleString("en-US");

export type StatTile = { label: string; value: number };

/** Headline numbers: a label over one big figure each. */
export function StatTiles({ tiles }: { tiles: StatTile[] }) {
  return (
    <dl className="grid grid-cols-2 gap-2 sm:grid-cols-5">
      {tiles.map((tile) => (
        <div key={tile.label} className="rounded-lg border border-line bg-surface px-3 py-2">
          <dt className="text-xs text-ink-soft">{tile.label}</dt>
          <dd className="text-xl font-semibold text-ink">{n(tile.value)}</dd>
        </div>
      ))}
    </dl>
  );
}
