// Navigation context the "Current officials" list hands the office page via
// router state: where "back" goes and the office list the reader just saw,
// which the office page shows as its rail. Same rules as detailNavContext:
// router state is ephemeral and can hold a shape from any past deploy, so it
// is validated on read. A shared or reloaded-elsewhere link has none.

import type { CurrentOfficialEntry } from "@voteapp/api-client";
import { formatDistrictName } from "@voteapp/api-client";
import type { BackTo } from "./detailNavContext";
import { safeInternalPath } from "./safeInternalPath";

/** One office of the list, with the label the list showed for it. */
export type NavOffice = { office_id: string; district_id: string; label: string };

export type OfficeNavState = { backTo: BackTo; offices: NavOffice[] };

export function officePath(officeId: string, districtId: string): string {
  return `/offices/${officeId}/districts/${districtId}`;
}

/** The office name, with its district where that says which seat it is
 * ("U.S. Representative · Congressional District 4"). A statewide office's
 * district is just the state, so it is left off. */
export function officeLabel(entry: CurrentOfficialEntry): string {
  return entry.district_type === "statewide"
    ? entry.office_name
    : `${entry.office_name} · ${formatDistrictName(entry.district_name)}`;
}

function isFilled(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/** null unless the whole state is usable: the rail is its only reader, and a
 * partially valid list would show offices the reader never saw. The backTo
 * check mirrors detailNavContext's (no external or protocol-relative href). */
export function readOfficeNavState(state: unknown): OfficeNavState | null {
  if (typeof state !== "object" || state === null) {
    return null;
  }
  const { backTo, offices } = state as Record<string, unknown>;
  if (typeof backTo !== "object" || backTo === null) {
    return null;
  }
  const { path, label } = backTo as Record<string, unknown>;
  if (typeof path !== "string" || safeInternalPath(path) === null || !isFilled(label)) {
    return null;
  }
  if (!Array.isArray(offices)) {
    return null;
  }
  const list: NavOffice[] = [];
  for (const entry of offices) {
    if (typeof entry !== "object" || entry === null) {
      return null;
    }
    const raw = entry as Record<string, unknown>;
    if (!isFilled(raw.office_id) || !isFilled(raw.district_id) || !isFilled(raw.label)) {
      return null;
    }
    list.push({ office_id: raw.office_id, district_id: raw.district_id, label: raw.label });
  }
  return { backTo: { path, label }, offices: list };
}
