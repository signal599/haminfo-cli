import { projectRoot } from "../dir-helper.js";

/**
 * Shared pieces of the three Canadian importers.
 *
 * ISED publishes one semicolon-delimited file with a header row and a fixed 18 fields,
 * which the three importers each project onto a different staging table. See
 * docs/canada-import-plan.md §1 and §3.
 */

export const caFilePath = `${projectRoot}/downloads/amateur_delim.txt`;
export const caDelimiter = ";";

/** Field positions in amateur_delim.txt. There is no record type column. */
export const CA_FIELD = {
  callsign: 0,
  firstName: 1,
  surname: 2,
  addressLine: 3,
  city: 4,
  provCd: 5,
  postalCode: 6,
  qualA: 7,
  qualB: 8,
  qualC: 9,
  qualD: 10,
  qualE: 11,
  clubName: 12,
  clubName2: 13,
  clubAddress: 14,
  clubCity: 15,
  clubProvCd: 16,
  clubPostalCode: 17,
} as const;

/**
 * The callsign, which keys all three staging tables, or null to skip the row.
 *
 * All three importers must use this and nothing else to decide what to skip. The SQL that
 * runs after an import INNER JOINs the three tables on unique_system_identifier, so a row
 * one importer dropped and another kept would not fail — it would silently never reach
 * ham_station. Keeping the rule in one place is what makes the three agree.
 *
 * In the 2026-11-21 file no row has an empty callsign, so this is a guard rather than a
 * filter that does anything.
 */
export function caCallsign(fields: string[]): string | null {
  const callsign = (fields[CA_FIELD.callsign] ?? "").toUpperCase();

  return callsign === "" ? null : callsign;
}

/** True when the row describes a club rather than an individual. */
export function isCaClub(fields: string[]): boolean {
  return (fields[CA_FIELD.clubName] ?? "") !== "";
}

/**
 * "B4E2X8" -> "B4E 2X8", the correct Canadian format.
 *
 * Geocodio accepts the code either way (§6.1), so this is about storing and displaying it
 * correctly. Codes that already carry a space, and the handful of malformed ones, are left
 * alone beyond upper-casing. A six-character code is assumed to be a real postal code
 * needing the space; that also puts a space into the ~30 malformed six-character values,
 * which are not usable addresses either way.
 */
export function normaliseCaPostalCode(postalCode: string): string {
  const code = postalCode.toUpperCase();

  return code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
}
