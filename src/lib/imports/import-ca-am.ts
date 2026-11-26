import { fccLicenseAm } from "../../db/schema.js";
import { addRowHash, importDelimitedFile, valuesType } from "./import-helper.js";
import { CA_FIELD, caCallsign, caDelimiter, caFilePath } from "./import-ca-helper.js";

/**
 * Canadian licences into fcc_license_am, which carries the operator class.
 *
 * The file has five qualification flags. Only three of them decide the class, and they are
 * tested in a fixed order because the qualifications are cumulative — an Advanced holder
 * also holds Basic, and 47,792 rows carry the Basic with Honours flag — so the most
 * advanced must win. The 5WPM and 12WPM flags (qual_b, qual_c) are Morse endorsements and
 * do not affect the class.
 *
 * In the 2026-11-21 file every row matches one of the three, so operatorClass is never
 * null in practice: 34,025 'a', 42,553 'bh' and 15,685 'b'.
 */
function operatorClass(fields: string[]): string | null {
  if (fields[CA_FIELD.qualD] === "D") {
    // Advanced.
    return "a";
  }

  if (fields[CA_FIELD.qualE] === "E") {
    // Basic with Honours.
    return "bh";
  }

  if (fields[CA_FIELD.qualA] === "A") {
    // Basic.
    return "b";
  }

  // No recognised qualification. The licence is still real, so the row is kept with no
  // class rather than dropped — dropping it here would also drop the station, since the
  // three staging tables are INNER JOINed afterwards.
  return null;
}

export async function importCaAm() {
  await importDelimitedFile(fccLicenseAm, caFilePath, {
    delimiter: caDelimiter,
    skipFirstLine: true,
    mapRow: (fields, line) => {
      const callsign = caCallsign(fields);

      if (!callsign) {
        return null;
      }

      const values: valuesType = {
        recordType: "AM",
        uniqueSystemIdentifier: callsign,
        // This table's own `callsign` column is left null, as the mapping in §3 specifies:
        // nothing reads it, and fcc_license_hd carries the callsign for the joins.
        operatorClass: operatorClass(fields),
      };

      addRowHash(line, values);

      return values;
    },
  });
}
