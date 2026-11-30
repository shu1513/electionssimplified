import { Link } from "react-router";
import type { CurrentOfficialEntry, CurrentOfficialHolder } from "@voteapp/api-client";
import { partyColorClass } from "@voteapp/api-client";
import type { BackTo } from "../lib/detailNavContext";
import { officeLabel, officePath, type OfficeNavState } from "../lib/officeNavContext";

function HolderText({ holder }: { holder: CurrentOfficialHolder }) {
  if (holder.vacancy) {
    return <>Vacant</>;
  }
  return (
    <>
      {holder.name}
      {holder.party ? (
        <>
          {" ("}
          <span className={partyColorClass(holder.party) || undefined}>{holder.party}</span>
          {")"}
        </>
      ) : null}
    </>
  );
}

/**
 * "Current officials" on the ballot pages (docs/plans/current-officials.md):
 * who holds each office for the searched districts today. One line per
 * office, in the order the API sends (ballot order); an office with several
 * holders (U.S. Senate) lists them under its name. Each office links to the
 * office page and hands it this list as router state, which that page shows
 * as its rail. Renders nothing when the list is empty or missing (demo mode,
 * an older cached response, a state with no researched seats).
 */
export function CurrentOfficialsSection({
  officials,
  backTo,
}: {
  officials: CurrentOfficialEntry[] | undefined;
  /** Where the office page's rail returns: the calling list page's own URL. */
  backTo: BackTo;
}) {
  if (!officials || officials.length === 0) {
    return null;
  }
  const navState: OfficeNavState = {
    backTo,
    offices: officials.map((entry) => ({
      office_id: entry.office_id,
      district_id: entry.district_id,
      label: officeLabel(entry),
    })),
  };
  return (
    <section className="mt-[29px]">
      <h2 className="text-heading font-bold text-ink">Current officials</h2>
      <ul className="mt-2 space-y-1.5 text-sm text-ink">
        {officials.map((entry) => (
          <li key={`${entry.office_id}:${entry.district_id}`}>
            <Link
              to={officePath(entry.office_id, entry.district_id)}
              state={navState}
              className="font-medium underline hover:text-rausch"
            >
              {officeLabel(entry)}
            </Link>
            {entry.holders.length === 1 ? (
              <>
                {" — "}
                <HolderText holder={entry.holders[0]} />
              </>
            ) : (
              <ul className="mt-1 list-disc space-y-1 pl-5">
                {entry.holders.map((holder, index) => (
                  <li key={index}>
                    <HolderText holder={holder} />
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
