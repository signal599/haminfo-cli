import { fccLicenseHd } from "../../db/schema.js";
import { addRowHash, importDelimitedFile, valuesType } from "./import-helper.js";
import { caCallsign, caDelimiter, caFilePath } from "./import-ca-helper.js";

/**
 * Canadian licences into fcc_license_hd.
 *
 * ISED publishes only current licences, so every row is treated as active: license_status
 * is set to 'A', which is what the SQL in sql-updates.ts filters on. There are no grant,
 * expiry or cancellation dates in the file, so those columns stay null.
 */
export async function importCaHd() {
  await importDelimitedFile(fccLicenseHd, caFilePath, {
    delimiter: caDelimiter,
    skipFirstLine: true,
    mapRow: (fields, line) => {
      const callsign = caCallsign(fields);

      if (!callsign) {
        return null;
      }

      const values: valuesType = {
        // record_type is NOT NULL with no default, so it has to be set even though the
        // Canadian file has no such column.
        recordType: "HD",
        uniqueSystemIdentifier: callsign,
        callSign: callsign,
        licenseStatus: "A",
      };

      addRowHash(line, values);

      return values;
    },
  });
}
