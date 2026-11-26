import { count } from "drizzle-orm";
import { MySqlTable, TableConfig, getTableConfig } from "drizzle-orm/mysql-core";
import { fccLicenseAm, fccLicenseEn, fccLicenseHd } from "../../db/schema.js";
import { closeDb, getDb } from "../db-helper.js";
import { COUNTRY_CA, MIN_IMPORT_ROWS_CA, MIN_IMPORT_ROWS_US } from "../constants.js";
import { assertCountryCode } from "../utils.js";
import logger from "../logger.js";

const IMPORT_TABLES: MySqlTable<TableConfig>[] = [
  fccLicenseHd,
  fccLicenseEn,
  fccLicenseAm,
];

// Verify the freshly imported staging tables are fully populated.
//
// The update and delete steps that follow an import treat these tables as the
// complete picture of active licenses, so an empty or partial table would have
// them delete most of ham_station and cascade into ham_address and
// ham_location. Returns true only if every table is above the floor.
//
// The floor is per country: the two files differ in size by more than an order of
// magnitude, so one shared minimum would either wave a broken FCC import through or
// reject every Canadian one.
export async function checkImportCounts(countryCode: string): Promise<boolean> {
  const country = assertCountryCode(countryCode);
  const minimumRows = country === COUNTRY_CA ? MIN_IMPORT_ROWS_CA : MIN_IMPORT_ROWS_US;
  const db = await getDb();
  let allOk = true;

  try {
    for (const table of IMPORT_TABLES) {
      const { name: tableName } = getTableConfig(table);
      const rows = await db.select({ value: count() }).from(table);
      const rowCount = rows[0].value;

      if (rowCount < minimumRows) {
        allOk = false;
        const msg = `${tableName} has ${rowCount} rows, below the ${country} minimum of ${minimumRows}`;
        console.error(msg);
        logger.error(msg);
        continue;
      }

      const msg = `${tableName} has ${rowCount} rows`;
      console.log(msg);
      logger.info(msg);
    }
  } finally {
    await closeDb();
  }

  if (!allOk) {
    const msg = `${country} import row counts failed the sanity check`;
    console.error(msg);
    logger.error(msg);
  }

  return allOk;
}
