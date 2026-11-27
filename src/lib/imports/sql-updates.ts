import { sql } from "drizzle-orm";
import { closeDb, getDb } from "../db-helper.js";
import { COUNTRY_CA } from "../constants.js";
import { assertCountryCode } from "../utils.js";
import logger from "../logger.js";

export async function truncateTable(tableName: string) {
  const db = await getDb();
  await db.execute(sql.raw(`TRUNCATE TABLE ${tableName}`));
  await closeDb();

  const msg = `${tableName} truncated`;
  console.log(msg);
  logger.info(msg);
}

// Calculate and update a hash for the joined table result to use when
// updating the entity. Note: MySQL specific code.
export async function updateHash() {
  const db = await getDb();

  const rawSql = `
    UPDATE fcc_license_hd hd
    INNER JOIN fcc_license_en en ON en.unique_system_identifier = hd.unique_system_identifier
    INNER JOIN fcc_license_am am ON am.unique_system_identifier = hd.unique_system_identifier
    SET hd.total_hash = SHA1(CONCAT(hd.row_hash, en.row_hash, am.row_hash))`;

  const result = await db.execute(sql.raw(rawSql));
  await closeDb();

  const msg = `${result[0].affectedRows} hashes updated`;
  console.log(msg);
  logger.info(msg);
}

export async function updateLicenses() {
  const db = await getDb();

  const rawSql = `
    UPDATE ham_station hs
    INNER JOIN fcc_license_hd hd ON hd.call_sign = hs.callsign
    INNER JOIN fcc_license_en en ON en.unique_system_identifier = hd.unique_system_identifier
    INNER JOIN fcc_license_am am ON am.unique_system_identifier = hd.unique_system_identifier
    SET
    hs.first_name = en.first_name,
    hs.middle_name = en.mi,
    hs.last_name = en.last_name,
    hs.suffix = en.suffix,
    hs.organization = CASE WHEN en.applicant_type_code != 'I' THEN en.entity_name ELSE NULL END,
    hs.operator_class = am.operator_class,
    hs.previous_callsign = am.previous_callsign,
    hs.country_code = en.country_code,
    hs.total_hash = hd.total_hash,
    hs.address_hash = en.address_hash,
    hs.changed = unix_timestamp()
    WHERE hd.license_status = 'A'
    AND hs.total_hash != hd.total_hash
  `;

  const result = await db.execute(sql.raw(rawSql));
  await closeDb();

  const msg = `${result[0].affectedRows} existing licenses updated`;
  console.log(msg);
  logger.info(msg);
}

export async function importNewLicenses() {
  const db = await getDb();

  const rawSql = `
    INSERT INTO ham_station
    (callsign, first_name, middle_name, last_name, suffix,
    organization, operator_class, previous_callsign, country_code, total_hash, address_hash,
    created, changed)
    SELECT hd.call_sign AS callsign, en.first_name, en.mi AS middle_name, en.last_name, en.suffix,
    CASE WHEN en.applicant_type_code != 'I' THEN en.entity_name ELSE NULL END AS organization,
    am.operator_class, am.previous_callsign, en.country_code, hd.total_hash, en.address_hash,
    unix_timestamp() AS created, unix_timestamp() AS changed
    FROM fcc_license_hd hd
    INNER JOIN fcc_license_en en ON en.unique_system_identifier = hd.unique_system_identifier
    INNER JOIN fcc_license_am am ON am.unique_system_identifier = hd.unique_system_identifier
    WHERE hd.license_status = 'A'
    AND NOT EXISTS (SELECT id FROM ham_station hs WHERE hs.callsign = hd.call_sign)
  `;

  const result = await db.execute(sql.raw(rawSql));
  await closeDb();

  const msg = `${result[0].affectedRows} new licenses imported`;
  console.log(msg);
  logger.info(msg);
}

export async function importNewAddresses() {
  const db = await getDb();

  const rawSql = `
    INSERT INTO ham_address
    (hash,
    address__address_line1, address__locality, address__administrative_area,
    address__postal_code, address__country_code, geocode_status,
    created, changed)
    SELECT address_hash as hash,
    en.street_address AS address__address_line1, en.city AS address__locality, en.state AS address__administrative_area,
    en.zip_code AS address__postal_code, en.country_code AS address__country_code, 0 AS geocode_status,
    unix_timestamp() AS created, unix_timestamp() AS changed
    FROM fcc_license_en en
    INNER JOIN fcc_license_hd hd ON hd.unique_system_identifier = en.unique_system_identifier AND hd.license_status = 'A'
    WHERE NOT EXISTS (SELECT id FROM ham_address ha WHERE ha.hash = en.address_hash)
    AND en.unique_system_identifier = (
    SELECT MIN(en2.unique_system_identifier)
    FROM fcc_license_en en2 INNER JOIN fcc_license_hd hd2 ON hd2.unique_system_identifier = en2.unique_system_identifier
    WHERE hd2.license_status = 'A' AND en2.address_hash = en.address_hash)
  `;

  const result = await db.execute(sql.raw(rawSql));
  await closeDb();

  const msg = `${result[0].affectedRows} new addresses imported`;
  console.log(msg);
  logger.info(msg);
}

/**
 * Deletes stations of one country that no longer hold an active licence.
 *
 * The country argument is not optional and not cosmetic. The staging tables hold one
 * country at a time, so without it this statement reads "no active licence anywhere" and,
 * run after a Canadian import, would delete every US station. Scoping on
 * ham_station.country_code confines it to the country whose data was just loaded.
 *
 * The value is bound as a parameter, not interpolated, because it arrives from the command
 * line; assertCountryCode rejects anything but US or CA before that.
 */
export async function deleteInactiveStations(countryCode: string) {
  const country = assertCountryCode(countryCode);
  const db = await getDb();

  const result = await db.execute(sql`
    DELETE ham_station
    FROM ham_station
    LEFT JOIN fcc_license_hd hd ON hd.call_sign = ham_station.callsign AND hd.license_status = 'A'
    WHERE hd.unique_system_identifier IS NULL
    AND ham_station.country_code = ${country}
  `);

  await closeDb();

  const msg = `${result[0].affectedRows} inactive ${country} stations deleted`;
  console.log(msg);
  logger.info(msg);
}

export async function deleteInactiveAddresses() {
  const db = await getDb();

  const rawSql = `
    DELETE ham_address
    FROM ham_address
    LEFT JOIN ham_station hs ON hs.address_hash = ham_address.hash
    WHERE hs.id IS NULL
  `;

  const result = await db.execute(sql.raw(rawSql));
  await closeDb();

  const msg = `${result[0].affectedRows} inactive addresses deleted`;
  console.log(msg);
  logger.info(msg);
}

export async function deleteInactiveLocations() {
  const db = await getDb();

  const rawSql = `
    DELETE ham_location
    FROM ham_location
    LEFT JOIN ham_address ha ON ha.location_id = ham_location.id
    WHERE ha.id IS NULL
  `;

  const result = await db.execute(sql.raw(rawSql));
  await closeDb();

  const msg = `${result[0].affectedRows} inactive locations deleted`;
  console.log(msg);
  logger.info(msg);
}

/**
 * Flags addresses that cannot usefully be geocoded, for one country.
 *
 * `AND no_geocode = 0` keeps it idempotent and cheap to re-run, and means a row already
 * flagged by hand or as an opt-out is never re-examined.
 *
 * The rules differ by country and must not be crossed over: the US administrative areas
 * below are military and territory codes that mean nothing in Canada, and the Canadian
 * rules below would change which US addresses are excluded. So the country is required and
 * scopes the statement.
 */
export async function setPoBox(countryCode: string) {
  const country = assertCountryCode(countryCode);
  const db = await getDb();

  const result = country === COUNTRY_CA
    ? await db.execute(sql`
        UPDATE ham_address
        SET no_geocode = 1
        WHERE address__country_code = ${country}
        AND no_geocode = 0
        AND (
          -- Canadian amateurs may withhold their street address, and about 22% do. There
          -- is nothing to geocode, and these rows are shared by ~20k stations, so left
          -- alone they would resolve to a handful of province centroids and stack every
          -- one of those stations on a dozen points.
          COALESCE(address__address_line1, '') = ''
          -- PO boxes, in the many ways the file writes them: PO BOX, P.O. BOX, P O BOX,
          -- P.O.BOX, P.O BOX, C.P., CP, and the French spelled-out forms. REGEXP is case
          -- insensitive under this collation.
          --
          -- Anchored to the start, which mirrors the US rule below. An address whose
          -- street comes first and box second is therefore not flagged, and stripPoBox
          -- drops the box at geocode time. But one that leads with the box and then gives
          -- a street — "P.O. Box 237 195 Granville St." — is flagged and so never
          -- geocoded, even though the street is usable. That costs 384 of the 2,486
          -- addresses this flags; see plan §6.2 for the measurement and the fix that was
          -- deferred.
          OR address__address_line1 REGEXP '^[[:space:]]*(P[.[:space:]]*O[.[:space:]]*BOX|C[.[:space:]]*P[.[:space:]]*[0-9]|(CASE|BOITE|BOÎTE)[[:space:]]+POSTALE)'
        )`)
    : await db.execute(sql`
        UPDATE ham_address
        SET no_geocode = 1
        WHERE address__country_code = ${country}
        AND no_geocode = 0
        AND (
          address__address_line1 LIKE 'PO Box%'
          OR address__address_line1 LIKE 'P.O. Box%'
          OR address__administrative_area IN ('AA', 'AE', 'AP', 'AS', 'GU')
        )`);

  await closeDb();

  const msg = `${result[0].affectedRows} ${country} addresses set as no geocode`;
  console.log(msg);
  logger.info(msg);
}
