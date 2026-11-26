import { createHash } from "crypto";
import { fccLicenseEn } from "../../db/schema.js";
import { addRowHash, importDelimitedFile, valuesType } from "./import-helper.js";
import {
  CA_FIELD,
  caCallsign,
  caDelimiter,
  caFilePath,
  isCaClub,
  normaliseCaPostalCode,
} from "./import-ca-helper.js";

/**
 * Canadian licences into fcc_license_en, which carries the name and address.
 *
 * Every row holds a person, and a club row holds a club as well, with its own address. A
 * club row takes the club's name and address and is marked applicant_type_code 'C', which
 * is what sql-updates.ts tests to move entity_name into ham_station.organization. The
 * person's name is kept either way (plan §8, D1), matching FCC club records, which carry
 * both. The individual address on a club row is dropped in favour of the club's.
 */
export async function importCaEn() {
  await importDelimitedFile(fccLicenseEn, caFilePath, {
    delimiter: caDelimiter,
    skipFirstLine: true,
    mapRow: (fields, line) => {
      const callsign = caCallsign(fields);

      if (!callsign) {
        return null;
      }

      const isClub = isCaClub(fields);

      const streetAddress = fields[isClub ? CA_FIELD.clubAddress : CA_FIELD.addressLine];
      const city = fields[isClub ? CA_FIELD.clubCity : CA_FIELD.city];
      const state = fields[isClub ? CA_FIELD.clubProvCd : CA_FIELD.provCd];
      const zipCode = normaliseCaPostalCode(
        fields[isClub ? CA_FIELD.clubPostalCode : CA_FIELD.postalCode],
      );

      const values: valuesType = {
        recordType: "EN",
        uniqueSystemIdentifier: callsign,
        // country_code is NOT NULL DEFAULT 'US', so it has to be set explicitly here.
        // Omitting it would quietly label every Canadian row as American.
        countryCode: "CA",
        applicantTypeCode: isClub ? "C" : "I",
        entityName: isClub ? clubName(fields) : null,
        firstName: fields[CA_FIELD.firstName],
        lastName: fields[CA_FIELD.surname],
        streetAddress,
        city,
        state,
        zipCode,
        addressHash: addressHash(streetAddress, city, state, zipCode),
      };

      addRowHash(line, values);

      return values;
    },
  });
}

/**
 * The club name, which the file splits across two fields.
 *
 * The second field holds continuation text rather than an alternative name — one club runs
 * to 120 characters across the two — and is never populated without the first (plan §8,
 * D2). entity_name is varchar(200), so the joined value always fits.
 */
function clubName(fields: string[]): string {
  const name = fields[CA_FIELD.clubName];
  const continuation = fields[CA_FIELD.clubName2];

  return continuation ? `${name} ${continuation}` : name;
}

/**
 * The address hash, which is how ham_station rows find their ham_address row.
 *
 * 'CA' is part of the hashed input, unlike the US formula in import-en.ts, so that an
 * identical address in the two countries does not collapse into one ham_address row. That
 * matters most for the ~20k Canadian rows with no address at all (plan §1.1), which would
 * otherwise hash the same as any addressless US row. The US formula is deliberately left
 * as it is: adding the country there would re-hash every existing US row.
 */
function addressHash(street: string, city: string, state: string, zipCode: string): string {
  return createHash("sha1")
    .update(`CA${street}${city}${state}${zipCode}`)
    .digest("hex");
}
