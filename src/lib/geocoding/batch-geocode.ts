import { and, eq, inArray, sql, SQL } from "drizzle-orm";
import { MySqlColumn } from "drizzle-orm/mysql-core";
import { hamAddress, hamLocation } from "../../db/schema.js";
import { closeDb, getDb } from "../db-helper.js";
import { COUNTRY_CA, COUNTRY_US, GEOCODE_STATUS_NOT_FOUND, GEOCODE_STATUS_NOT_FOUND_RAW_ADDRESS, GEOCODE_STATUS_PENDING, GEOCODE_STATUS_SUCCESS } from "../constants.js";
import logger from "../logger.js";
import { addPostalCodeComma, addressesMatch, isEnvEnabled, stripPoBox } from "../utils.js";
import { geocodeAddress, geocodeResult } from "../types.js";
import * as geocodio from "./geocodio.js";
import * as google from "./google.js";
import { revalidateCache } from "../revalidate-cache.js";
import { deleteInactiveLocations } from "../imports/sql-updates.js";

export async function geocodeBatch() {
  if (!isEnvEnabled("BATCH_GEOCODING_ENABLED")) {
    // Logged rather than returning silently: this runs hourly from cron, so a
    // misconfigured value would otherwise stop geocoding with no trace.
    logger.warn("Batch geocoding skipped: BATCH_GEOCODING_ENABLED is not set to a value such as 'true' or '1'");
    return;
  }

  let result

  try {
    result = await doBatch();
  }
  finally {
    await closeDb();
  }

  if (result && result.total) {
    revalidateCache();
  }

  return result;
}

// Matches the scale of ham_location.latitude/longitude, DECIMAL(10,7).
const LOCATION_DECIMALS = 7;

type batchResult = {
  success: number;
  total: number;
}

async function doBatch(): Promise<batchResult> {
  const batchResult = {
    success: 0,
    total: 0,
  };

  const addressesMap = await getAddresses();
  batchResult.total = addressesMap.size;
  logger.info(`${batchResult.total} addresses to geocode`);

  if (!batchResult.total) {
    return batchResult;
  }

  let someResults = await geocodeSomeAddresses([...addressesMap.values()], addressesMap);

  if (someResults.code !== 200) {
    // Request failed. Probably exceeded daily limit so no point in retrying.
    // Do not update database.
    return batchResult;
  }

  logger.info(`${someResults.success.length} out of ${batchResult.total} addresses successfully geocoded`);

  // Collect the successful responses.
  let successResults: geocodeResult[] = someResults.success;

  // Google address cleanup is optional. When enabled, failed Geocodio lookups are sent
  // to Google for a cleaned-up address and retried at Geocodio. When disabled, failures
  // are recorded (see updateDatabase) so they can be retried once cleanup is turned back on.
  const cleanupEnabled = isEnvEnabled("GEOCODE_ADDRESS_CLEANUP_ENABLED");

  if (cleanupEnabled && someResults.failed.length) {
    logger.info(`Trying Google for ${someResults.failed.length} addresses`);

    // Some failed so see if we can get a better formatted address from Google.
    // We can't store location results from Google because of terms and conditions but
    // sometimes it can provide a cleaner address.
    const formattedAddresses = await google.batchGetFormattedAddresses(someResults.failed);
    const retryAddresses: geocodeAddress[] = [];

    // A few surviving pairs are logged each run. Google abbreviates street types where the
    // source files spell them out ("Drive" -> "Dr"), which is probably the main remaining
    // cause of retries that cannot help. Samples let that be sized from real data before
    // deciding whether to normalise abbreviations too.
    const examples: string[] = [];

    for (const address of formattedAddresses) {
      const formatted = address.address;
      const original = getGeocodeAddress(address.id, addressesMap).address;

      // Compare on substance only. Punctuation and case differences, notably the comma we
      // put before the postal code and Google never does, would otherwise mark every
      // cleaned address as different and retry the whole set.
      if (!addressesMatch(formatted, original)) {
        // We have a different address to we'll retry. Google runs the administrative area
        // and postal code together, so put it back into the format the original attempt
        // used rather than retrying in a shape Geocodio handles less well.
        const retryAddress = addPostalCodeComma(formatted);

        retryAddresses.push({
          id: address.id,
          address: retryAddress,
          originalStatus: undefined,
        })

        if (examples.length < 3) {
          examples.push(`${original} -> ${retryAddress}`);
        }
      }
    }

    const cosmetic = formattedAddresses.length - retryAddresses.length;
    logger.info(`Found ${retryAddresses.length} different addresses (${cosmetic} differed only in case or punctuation). Retrying Geocodio`);

    for (const example of examples) {
      logger.info(`Retry example: ${example}`);
    }

    if (retryAddresses.length) {
      // Retry with better addresses.
      someResults = await geocodeSomeAddresses(retryAddresses, addressesMap);

      if (someResults.success.length) {
        logger.info(`${someResults.success.length} more successfully geocoded`);
        // Add to success results.
        successResults = [...successResults, ...someResults.success];
        logger.info(`${successResults.length} out of ${batchResult.total} addresses successfully geocoded`);
      }
      else {
        logger.info("No more successes");
      }
    }
  }

  await updateDatabase(addressesMap, successResults, cleanupEnabled);
  await deleteInactiveLocations();
  batchResult.success = successResults.length;
  return batchResult;
}

async function updateDatabase(addressMap: Map<number, geocodeAddress>, successResults: geocodeResult[], cleanupEnabled: boolean) {
  const successMap = new Map<number, geocodeResult>();
  let successCount = 0;
  let preservedCount = 0;
  let notFound = 0;

  for (const address of successResults) {
    successMap.set(address.id, address);
  }

  for (const [id, address] of addressMap) {
    const successResult = successMap.get(id);

    if (successResult) {
      await updateOneAddress(id, GEOCODE_STATUS_SUCCESS, successResult.lat!, successResult.lng!)
      successCount++;
      continue;
    }

    if (address.originalStatus === GEOCODE_STATUS_SUCCESS) {
      // Never downgrade a previous success (e.g. a re-geocode that now fails). Keep the
      // coordinates and status, but bump geocode_time so the row rolls to the back of the
      // re-geocode cycle instead of being reselected every run.
      await touchGeocodeTime(id);
      preservedCount++;
      continue;
    }

    // A genuine failure. When cleanup was off, a fresh (PENDING) address is only a
    // raw-address failure worth retrying once cleanup is back on; anything else has been
    // fully exhausted.
    const status = (!cleanupEnabled && address.originalStatus === GEOCODE_STATUS_PENDING)
      ? GEOCODE_STATUS_NOT_FOUND_RAW_ADDRESS
      : GEOCODE_STATUS_NOT_FOUND;

    await updateOneAddress(id, status, null, null)
    notFound++;
  }

  logger.info(`${successCount} success | ${preservedCount} preserved | ${notFound} not found written to database`);
}

async function updateOneAddress(id: number, status: number, lat: number | null, lng: number | null) {
  const db = await getDb();
  let locationId = null;
  let provider: string | null = null;

  if ((status === GEOCODE_STATUS_SUCCESS) && lat && lng) {
    locationId = await getLocationId(lat, lng);
    // 'gc' marks a Geocodio result. Informational only, used for the odd manual query.
    provider = "gc";
  }

  const now = Math.floor(Date.now() / 1000);

  await db.update(hamAddress).set({
    locationId: locationId,
    geocodeProvider: provider,
    geocodeStatus: status,
    geocodeTime: now,
  })
    .where(eq(hamAddress.id, id));
}

// Bump geocode_time without touching the result, so a preserved row moves to the back of
// the re-geocode cycle. Used when a re-geocode fails but we keep the previous success.
async function touchGeocodeTime(id: number) {
  const db = await getDb();
  const now = Math.floor(Date.now() / 1000);

  await db.update(hamAddress).set({ geocodeTime: now })
    .where(eq(hamAddress.id, id));
}

async function getLocationId(lat: number, lng: number): Promise<number | null> {
  const db = await getDb();

  // Round to the column's scale before both the lookup and the insert. MySQL
  // rounds a longer value on insert, so searching with the unrounded one misses
  // the row it would round into, and the insert that follows then trips the
  // unique key on (latitude, longitude) and aborts the batch.
  const latitude = lat.toFixed(LOCATION_DECIMALS);
  const longitude = lng.toFixed(LOCATION_DECIMALS);

  const rows = await db.select({ id: hamLocation.id })
    .from(hamLocation)
    .where(and(
      eq(hamLocation.latitude, latitude),
      eq(hamLocation.longitude, longitude),
    ));

  if (rows.length) {
    return rows[0].id;
  }

  const now = Math.floor(Date.now() / 1000);

  const result = await db.insert(hamLocation).values({
    latitude,
    longitude,
    created: now,
    changed: now,
  });

  return result[0].insertId;
}

type resultType = {
  code: number | null,
  success: geocodeResult[],
  failed: geocodeAddress[],
}

async function geocodeSomeAddresses(addresses: geocodeAddress[], addressesMap: Map<number, geocodeAddress>): Promise<resultType> {
  const response = await geocodio.geocodeBatch(addresses);

  const results = {
    code: response.code,
    success: [],
    failed: [],
  } as resultType;

  if (response.code !== 200) {
    return results;
  }

  for (const result of response.results) {
    if (result.lat) {
      results.success.push(result);
    }
    else {
      results.failed.push({
        id: result.id,
        address: getGeocodeAddress(result.id, addressesMap).address,
        originalStatus: undefined
      });
    }
  }

  return results;
}

function getGeocodeAddress(id: number, addressMap: Map<number, geocodeAddress>): geocodeAddress {
  return addressMap.get(id)!;
}

type addressRow = {
  id: number;
  street: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  countryCode: string | null;
  geocodeStatus: number | null;
}

async function getAddresses(): Promise<Map<number, geocodeAddress>> {
  const batchSize = parseInt(process.env.GEOCODE_BATCH_SIZE!);
  const cleanupEnabled = isEnvEnabled("GEOCODE_ADDRESS_CLEANUP_ENABLED");

  // Query 1: forward geocoding. New (PENDING) addresses always; when cleanup is on, also
  // the raw-address failures parked while it was off.
  //
  // Ordering, in priority order:
  //
  //   1. geocode_status ascending, so PENDING (0) comes before
  //      NOT_FOUND_RAW_ADDRESS (2) and fresh imports beat the retry backlog.
  //   2. country, US before Canada. The weekly FCC import creates a modest number of
  //      PENDING rows, which this clears first; the much larger Canadian backlog then
  //      gets whatever capacity is left, so it works through over weeks without ever
  //      delaying a US change by more than one batch.
  //   3. administrative area, so progress can be watched by state or province.
  //   4. id, to make the order total.
  //
  // Note the country ordering has to be spelled out: 'CA' sorts before 'US'
  // alphabetically, so a plain ascending sort would do the opposite of what is wanted.
  const forwardStatuses = cleanupEnabled
    ? [GEOCODE_STATUS_PENDING, GEOCODE_STATUS_NOT_FOUND_RAW_ADDRESS]
    : [GEOCODE_STATUS_PENDING];

  const countryPriority = sql`CASE ${hamAddress.addressCountryCode}
    WHEN ${COUNTRY_US} THEN 0
    WHEN ${COUNTRY_CA} THEN 1
    ELSE 2 END`;

  const forwardRows = await selectAddresses(
    and(
      eq(hamAddress.noGeocode, 0),
      inArray(hamAddress.geocodeStatus, forwardStatuses),
    ),
    [
      hamAddress.geocodeStatus,
      countryPriority,
      hamAddress.addressAdministrativeArea,
      hamAddress.id,
    ],
    batchSize,
  );

  const result = buildAddressMap(forwardRows);

  // Query 2: fill any remaining batch capacity with the rolling re-geocode of already
  // completed rows, oldest first. Its statuses are disjoint from query 1, so no overlap.
  const remaining = batchSize - forwardRows.length;

  if (remaining > 0 && isEnvEnabled("GEOCODE_REGEOCODE_ENABLED")) {
    const regeocodeRows = await selectAddresses(
      and(
        eq(hamAddress.noGeocode, 0),
        inArray(hamAddress.geocodeStatus, [GEOCODE_STATUS_SUCCESS, GEOCODE_STATUS_NOT_FOUND]),
      ),
      [hamAddress.geocodeTime, hamAddress.id],
      remaining,
    );

    for (const [id, address] of buildAddressMap(regeocodeRows)) {
      result.set(id, address);
    }
  }

  return result;
}

type oneAddressResult = {
  id: number;
  address: string;
  geocodeStatus: number | null;
  noGeocode: number | null;
  code: number | null;
  data: any;
}

// Manual investigation aid: run a single ham_address row through Geocodio and show the
// raw response, so a failure or a rejected accuracy can be looked at in isolation. The
// address string is built exactly as the batch builds it. Nothing is written back.
export async function geocodeByAddressId(id: number): Promise<oneAddressResult | null> {
  try {
    const db = await getDb();

    const rows = await db
      .select({
        id: hamAddress.id,
        street: hamAddress.addressAddressLine1,
        city: hamAddress.addressLocality,
        state: hamAddress.addressAdministrativeArea,
        zip: hamAddress.addressPostalCode,
        countryCode: hamAddress.addressCountryCode,
        geocodeStatus: hamAddress.geocodeStatus,
        noGeocode: hamAddress.noGeocode,
      })
      .from(hamAddress)
      .where(eq(hamAddress.id, id));

    if (!rows.length) {
      return null;
    }

    const address = buildAddressMap(rows).get(id)!;
    const response = await geocodio.geocode([address.address]);

    return {
      id,
      address: address.address,
      geocodeStatus: rows[0].geocodeStatus,
      noGeocode: rows[0].noGeocode,
      code: response.code,
      data: response.data,
    };
  }
  finally {
    await closeDb();
  }
}

async function selectAddresses(where: SQL | undefined, orderBy: (SQL | MySqlColumn)[], limit: number): Promise<addressRow[]> {
  const db = await getDb();

  return await db
    .select({
      id: hamAddress.id,
      street: hamAddress.addressAddressLine1,
      city: hamAddress.addressLocality,
      state: hamAddress.addressAdministrativeArea,
      zip: hamAddress.addressPostalCode,
      countryCode: hamAddress.addressCountryCode,
      geocodeStatus: hamAddress.geocodeStatus,
    })
    .from(hamAddress)
    .where(where)
    .orderBy(...orderBy)
    .limit(limit);
}

/**
 * Builds the single-string address sent to Geocodio.
 *
 * One format for both countries — street, city, area, postal code, country — with only
 * two country-dependent values. See plan §6.1, which was settled by hand testing:
 *
 * - The country must be spelled out. "CA" is read as California.
 * - The comma before the postal code helps, and matters most for Canada, where the postal
 *   code contains a space of its own. It is used for both countries so there is one format
 *   to reason about, and addPostalCodeComma() puts it back when an address comes round
 *   again via Google's cleanup.
 * - US ZIPs are still cut to five digits. Canadian postal codes go whole.
 */
function buildAddressMap(rows: addressRow[]): Map<number, geocodeAddress> {
  const result = new Map<number, geocodeAddress>();

  rows.forEach(address => {
    const isCanada = address.countryCode === COUNTRY_CA;
    const postalCode = address.zip || "";

    const parts = [
      stripPoBox(address.street || ""),
      address.city || "",
      address.state || "",
      isCanada ? postalCode : postalCode.substring(0, 5),
      isCanada ? "Canada" : "USA",
    ];

    result.set(address.id, {
      id: address.id,
      // Empty components are dropped rather than sent as empty segments, so a sparse
      // address reads "HALIFAX, NS, Canada" and not ", HALIFAX, NS, , Canada".
      address: parts.filter(part => part !== "").join(", "),
      originalStatus: address.geocodeStatus ?? GEOCODE_STATUS_PENDING,
    });
  });

  return result;
}
