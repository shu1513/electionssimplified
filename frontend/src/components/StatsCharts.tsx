import { Link } from "react-router";

// The pictures on /stats: headline numbers and a ranked bar per state. Plain
// HTML and CSS, so they render on the server with no chart library; the
// tables below them stay the full, exact view of the same numbers.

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

export type StateBar = { state: string; name: string; value: number };

/** States ranked by one count: a bar from a shared left edge, the number at its tip. */
export function StateBars({ rows }: { rows: StateBar[] }) {
  const max = rows.reduce((largest, row) => Math.max(largest, row.value), 0);
  if (max === 0) {
    return <p className="text-sm text-ink-soft">No data yet.</p>;
  }
  return (
    <ol className="space-y-1.5">
      {rows.map((row) => (
        <li key={row.state} className="grid grid-cols-[8.5rem_1fr] items-center gap-2 text-sm">
          <Link to={`/browse/${row.state.toLowerCase()}`} className="truncate text-navy underline hover:text-ink">
            {row.name}
          </Link>
          <div className="flex items-center gap-2">
            <div
              aria-hidden="true"
              title={`${row.name}: ${n(row.value)}`}
              className="h-4 rounded-r bg-navy"
              style={{ width: `calc((100% - 3.5rem) * ${row.value / max})`, minWidth: "2px" }}
            />
            <span className="tabular-nums text-ink">{n(row.value)}</span>
          </div>
        </li>
      ))}
    </ol>
  );
}
