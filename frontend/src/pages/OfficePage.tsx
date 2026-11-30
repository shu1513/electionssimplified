import { Link, useLocation, useParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { ApiError, apiRequest, formatDistrictName, partyColorClass, type OfficeOfficials } from "@voteapp/api-client";
import { DetailRail } from "../components/DetailRail";
import { EmptyNotice, ErrorNotice, LoadingNotice } from "../components/Status";
import { pagerNeighbors } from "../lib/detailNavContext";
import { officePath, readOfficeNavState } from "../lib/officeNavContext";
import { officeSummaryLines } from "../lib/officeSummaryLines";
import { useDocumentTitle } from "../lib/useDocumentTitle";
import { useHydrated } from "../lib/useHydrated";

/**
 * One office in one district: what the office does, then who holds it today
 * (docs/plans/current-officials.md). The URL holds only IDs, so it is
 * shareable and carries no address.
 */
export function OfficePage() {
  const { officeId = "", districtId = "" } = useParams();
  const location = useLocation();
  // Same rule as ElectionPage: location.state survives reloads, but the SSR
  // pass rendered this document without it, so it reads as null until
  // hydration.
  const hydrated = useHydrated();
  const navState = hydrated ? readOfficeNavState(location.state) : null;

  const office = useQuery({
    queryKey: ["office-officials", officeId, districtId],
    queryFn: () =>
      apiRequest<OfficeOfficials>(
        `/api/offices/${encodeURIComponent(officeId)}/districts/${encodeURIComponent(districtId)}/officials`
      ),
    retry: false,
  });
  useDocumentTitle(
    office.data ? `${office.data.office_name} — ${formatDistrictName(office.data.district_name)}` : "Office"
  );

  // The rail is the office list the reader arrived with. Same gate as the
  // election page's: at least two entries, this office among them — a stale
  // list must not show a rail the reader never saw. A shared link has no
  // state and renders full-page.
  const currentId = `${officeId}:${districtId}`;
  const railEntries = (navState?.offices ?? []).map((entry) => ({
    id: `${entry.office_id}:${entry.district_id}`,
    label: entry.label,
    path: officePath(entry.office_id, entry.district_id),
  }));
  const showRail = navState !== null && pagerNeighbors(railEntries, currentId) !== null;

  const bullets = office.data ? officeSummaryLines(office.data.office_summary) : [];

  return (
    // The election page's split layout: a two-column grid (rail | detail)
    // from the rail breakpoint, the classic centered column below it (the
    // rail is display: none there) and whenever there is no rail.
    <div
      className={
        showRail
          ? "mx-auto max-w-3xl px-4 pt-[25px] sm:pt-[27px] box:px-[11px] box:pt-[11px] box:pb-[29px] rail:grid rail:max-w-6xl rail:grid-cols-[18rem_minmax(0,1fr)] rail:gap-8 rail:pt-0 lg:grid-cols-[22rem_minmax(0,1fr)]"
          : "mx-auto max-w-3xl px-4 pt-[25px] sm:pt-[27px] box:px-[11px] box:pt-[11px] box:pb-[29px]"
      }
    >
      {showRail && navState !== null ? (
        <DetailRail
          ariaLabel="Current officials"
          entries={railEntries}
          currentId={currentId}
          backTo={navState.backTo}
          // Sibling links carry the same list, so the rail survives the walk.
          siblingState={navState}
          headerSlot={<p className="text-sm font-bold text-ink lg:text-base">Current officials</p>}
        />
      ) : null}
      <div className="min-w-0 pb-8 rail:max-w-3xl rail:pt-[25px]">
        {office.isPending ? <LoadingNotice text="Loading office…" /> : null}
        {office.isError ? (
          office.error instanceof ApiError && office.error.status === 404 ? (
            <EmptyNotice text="Office not found." />
          ) : (
            <ErrorNotice error={office.error} />
          )
        ) : null}
        {office.isSuccess ? (
          <>
            <h1 className="text-title font-bold">{office.data.office_name}</h1>
            {/* Office names are often generic ("Mayor"); a shared link must
                say where. */}
            <p className="mt-1 text-sm text-ink-soft">{formatDistrictName(office.data.district_name)}</p>
            {bullets.length > 0 ? (
              <section className="mt-[29px] box:mt-[18px] rounded-xl border border-line bg-surface p-4 box:p-[11px]">
                <h2 className="text-heading font-semibold">What does this office do?</h2>
                <ul className="mt-2 list-disc space-y-1 pl-5 text-body text-ink">
                  {bullets.map((line, i) => (
                    <li key={i}>{line}</li>
                  ))}
                </ul>
              </section>
            ) : null}
            <section className="mt-[29px] box:mt-[18px]">
              <h2 className="text-heading font-semibold">Who holds this office now?</h2>
              {office.data.holders.length === 0 ? (
                // The office and district exist, but no term is current.
                <p className="mt-2 text-sm text-ink-soft">No current official on file.</p>
              ) : (
                <ul className="mt-2 space-y-1 text-body text-ink">
                  {office.data.holders.map((holder, index) => (
                    <li key={index}>
                      {holder.vacancy || holder.candidate_id === null ? (
                        "Vacant"
                      ) : (
                        <>
                          <Link
                            to={`/candidates/${holder.candidate_id}`}
                            className="font-medium underline hover:text-rausch"
                          >
                            {holder.name}
                          </Link>
                          {holder.party ? (
                            <>
                              {" ("}
                              <span className={partyColorClass(holder.party) || undefined}>{holder.party}</span>
                              {")"}
                            </>
                          ) : null}
                        </>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        ) : null}
      </div>
    </div>
  );
}

export default OfficePage;
