import { createWriteStream } from "fs";
import { pipeline } from "stream/promises";
import { Transform } from "stream";
import { stringify } from "csv-stringify";
import mysql from "mysql2";
import { exportJob } from "../types.js";
import { assertCountryCode } from "../utils.js";

const CSV_COLUMNS = [
  "callsign",
  "first_name",
  "last_name",
  "address",
  "city",
  "state",
  "zip",
  "operator_class",
  "is_club",
  "latitude",
  "longitude",
];

export async function writeExportCsv(job: exportJob, filePath: string): Promise<void> {
  const { where, params } = buildWhereClause(job);

  const query = `
    SELECT hs.callsign, hs.first_name, hs.last_name, hs.organization, hs.operator_class,
    ha.address__address_line1 AS address, ha.address__locality AS city,
    ha.address__administrative_area AS state, ha.address__postal_code AS zip,
    hl.latitude, hl.longitude
    FROM ham_station hs
    INNER JOIN ham_address ha ON ha.hash = hs.address_hash
    INNER JOIN ham_location hl ON hl.id = ha.location_id
    ${where}
    ORDER BY ha.address__administrative_area, hs.callsign
  `;

  const connection = mysql.createConnection(process.env.DATABASE_URL!);

  try {
    const rowStream = connection.query(query, params).stream();

    const toCsvRow = new Transform({
      objectMode: true,
      transform(row, _encoding, callback) {
        callback(null, {
          callsign: row.callsign,
          first_name: row.first_name,
          last_name: row.organization || row.last_name,
          address: row.address,
          city: row.city,
          state: row.state,
          zip: row.zip,
          operator_class: row.operator_class,
          is_club: row.organization ? 1 : 0,
          latitude: row.latitude,
          longitude: row.longitude,
        });
      },
    });

    const stringifier = stringify({
      header: true,
      columns: CSV_COLUMNS,
      delimiter: job.delimiter,
      quote: job.enclosure,
    });

    await pipeline(rowStream, toCsvRow, stringifier, createWriteStream(filePath));
  } finally {
    connection.end();
  }
}

/**
 * The filters, as SQL and bound parameters.
 *
 * Every export is of one country. The country condition is unconditional: ham_station and
 * ham_address hold both countries, so without it a request for "all states" returns
 * Canadian rows to someone who asked for the US, and vice versa. A state of '**' means the
 * whole of the selected country, which is now a filter in itself rather than no filter.
 *
 * ham_station.country_code is the column filtered on, not ham_address.address__country_code:
 * the export is of stations, and that column is NOT NULL where the address one is nullable.
 *
 * The country arrives from the export form by way of the database, so it is validated
 * rather than trusted. It is bound as a parameter, so this is about catching a value that
 * would silently export nothing: assertCountryCode throws, runExport marks the job failed
 * and the requester is emailed, instead of being sent an empty file.
 */
function buildWhereClause(job: exportJob): { where: string; params: string[] } {
  const conditions: string[] = ["hs.country_code = ?"];
  const params: string[] = [assertCountryCode(job.countryCode)];

  if (job.state && job.state !== "**") {
    conditions.push("ha.address__administrative_area = ?");
    params.push(job.state);
  }

  if (job.zip) {
    // A prefix match, unchanged, and it needs no special case for Canada: the form sends a
    // Canadian postal code as its FSA, the first three characters, and 'B3M%' matches the
    // stored 'B3M 4C9'. The collation is case insensitive, so 'b3m' matches too.
    conditions.push("ha.address__postal_code LIKE CONCAT(?, '%')");
    params.push(job.zip);
  }

  return {
    where: `WHERE ${conditions.join(" AND ")}`,
    params,
  };
}
