import { createHash } from "crypto";
import { MySqlTable, TableConfig } from "drizzle-orm/mysql-core";
import * as fs from "fs/promises";
import * as readline from "readline/promises";
import { isNumeric } from "../utils.js";
import { ImportColumnInfo } from "../types.js";
import { getImportSchema } from "../schema-helper.js";
import { getTableConfig } from "drizzle-orm/mysql-core";
import { closeDb, getDb } from "../db-helper.js";
import { sql } from "drizzle-orm";
import logger from "../logger.js";
import { truncateTable } from "./sql-updates.js";

export type alterValuesType = (row: string, values: valuesType) => void;
export type valueType = string | number | null;
export type valuesType = Record<string, valueType>;

/**
 * Turns one source row into a row of column values, or returns null to skip it.
 *
 * Receives the fields already split and trimmed, and also the raw line, because the row
 * hashes are taken over the line exactly as it appeared in the file.
 */
export type mapRowType = (fields: string[], line: string) => valuesType | null;

export type importOptions = {
  /** Field separator: "|" in the FCC files, ";" in the ISED file. */
  delimiter: string;
  /** The ISED file carries a header row. The FCC files do not. */
  skipFirstLine?: boolean;
  mapRow: mapRowType;
};

/**
 * Streams a delimited file into a freshly truncated table.
 *
 * The files are too large to load into memory, so the import is a small
 * producer/consumer pipeline:
 *
 *   file ReadStream -> readline -> "line" handler -> buffer -> consumer loop -> MySQL
 *                      (producer)                              (batched inserts)
 *
 * Producer: readline emits a "line" event per row. Each row is split on the
 * configured delimiter, trimmed, turned into a values object by the caller's
 * mapRow() (which also gets the raw line, e.g. for addRowHash), and pushed onto
 * `buffer`. A header line, a blank line, or a row mapRow() returns null for is
 * dropped before it reaches the buffer.
 *
 * Consumer: the while loop at the bottom of this function takes up to
 * `batchSize` rows from the front of the buffer and inserts them with a single
 * multi-row INSERT. Only one insert is ever in flight.
 *
 * Back pressure: reading a file is much faster than inserting into MySQL, so
 * without throttling the whole file would end up in `buffer`. Once the buffer
 * holds a full batch the producer calls rl.pause(), which pauses the underlying
 * file stream. The consumer calls rl.resume() only after its insert completes.
 * Note that pause() is not immediate: readline still emits the lines left in
 * the chunk it has already read, so the buffer can overshoot `batchSize` by up
 * to one stream chunk's worth of lines. That's harmless, the consumer simply
 * goes round again without waiting when the buffer still holds a full batch.
 * Memory use is therefore bounded at roughly one batch plus one chunk.
 *
 * Signalling: when the consumer needs more rows it awaits waitForLines(), which
 * parks a resolve function in `notifyConsumer`. The producer calls it when a
 * full batch is ready, and the "close" handler calls it at EOF (setting `done`)
 * so the final partial batch gets flushed. Because JS is single threaded, no
 * line event can run between the consumer checking the buffer and setting
 * `notifyConsumer`, so a wake-up can't be missed.
 */
export async function importDelimitedFile(
  table: MySqlTable<TableConfig>,
  filePath: string,
  options: importOptions,
) {
  console.time("import");

  const { name: tableName } = getTableConfig(table);
  await truncateTable(tableName);

  const db = await getDb();

  const fd = await fs.open(filePath);
  const fileStream = fd.createReadStream();

  const rl = readline.createInterface({
    input: fileStream,
    crlfDelay: Infinity,
  });

  // Rows per INSERT statement. Also the buffer level at which reading pauses.
  const batchSize = 1000;
  // Parsed rows waiting to be inserted. Filled by the line handler, drained
  // from the front by the consumer loop.
  let buffer: valuesType[] = [];
  // True while we've paused readline for back pressure.
  let paused = false;
  // Set when readline closes (EOF). No more rows will arrive.
  let done = false;
  let totalLines = 0;
  // True until the header row has been discarded, for files that have one.
  let skipNextLine = options.skipFirstLine === true;

  // Resolve function of the promise the consumer is currently awaiting, or
  // null if the consumer isn't waiting. Set by the consumer in waitForLines(),
  // called (and cleared) by the producer to wake the consumer up.
  let notifyConsumer: (() => void) | null = null;

  // Consumer side: sleep until the producer has a full batch or hits EOF.
  function waitForLines(): Promise<void> {
    return new Promise((resolve) => {
      notifyConsumer = resolve;
    });
  }

  // Producer: parse each line and add it to the buffer.
  rl.on("line", (row) => {
    if (skipNextLine) {
      // The header row. Only ever the first line of the file.
      skipNextLine = false;
      return;
    }

    if (!row.trim()) {
      // A blank line has no fields to map, and mapping it would insert a row of empty
      // values — which, for these tables, means a duplicate empty primary key.
      return;
    }

    const fields = row.split(options.delimiter).map((item) => item.trim());
    const values = options.mapRow(fields, row);

    if (!values) {
      // The mapper rejected this row.
      return;
    }

    buffer.push(values);

    if (buffer.length >= batchSize) {
      // We have at least enough for a batch. Stop reading until the consumer
      // has inserted it. Lines already read from the current chunk will still
      // arrive after this, so the buffer can grow a little past batchSize.
      if (!paused) {
        paused = true;
        rl.pause();
      }

      if (notifyConsumer) {
        // The consumer is waiting. Wake it up.
        const notify = notifyConsumer;
        notifyConsumer = null;
        notify();
      }
    }
  });

  rl.on("close", () => {
    done = true;
    if (notifyConsumer) {
      // Wake consumer so it can drain the final partial batch
      const notify = notifyConsumer;
      notifyConsumer = null;
      notify();
    }
  });

  // Consumer loop: runs until EOF has been reached and the buffer is empty.
  while (!done || buffer.length > 0) {
    // Wait for a full batch unless we're at EOF. Re-check after waking rather
    // than assuming the buffer is full.
    if (buffer.length < batchSize && !done) {
      await waitForLines();
      continue;
    }

    // Take up to batchSize lines from the front of the buffer. Any overshoot
    // stays behind for the next iteration. At EOF this may be a partial batch.
    const batch = buffer.splice(0, batchSize);

    // While this await is pending, readline is normally paused, so at most a
    // chunk's worth of extra lines can accumulate.
    await db.insert(table).values(batch);

    totalLines += batch.length;
    console.log(totalLines);

    // Resume readline if we paused it. If the buffer still holds a full batch
    // from overshoot, the line handler will pause again on the next line, and
    // this loop will insert without waiting.
    if (paused && !done) {
      paused = false;
      rl.resume();
    }
  }

  fileStream.close();
  await fd.close();
  await closeDb();

  logger.info(`${totalLines} imported into ${tableName}`);
  console.timeEnd("import");
}

/**
 * Positional import: source field N goes into columns[N].
 *
 * This is the shape the three FCC files have — a straight projection onto the table — so
 * the FCC importers keep passing their column lists and are unchanged. Imports whose
 * mapping is conditional, or that supply constants, build a mapRow() and call
 * importDelimitedFile() directly instead.
 */
export async function importFile(
  table: MySqlTable<TableConfig>,
  columns: string[],
  filePath: string,
  alterValues: alterValuesType | undefined,
) {
  // Built before the import starts, as it was when this function held the loop: it throws
  // on a column name that is not on the table, and that should happen before the table is
  // truncated rather than after.
  const importSchema = getImportSchema(table, columns);

  await importDelimitedFile(table, filePath, {
    delimiter: "|",
    mapRow: (fields, line) => {
      const values = buildValues(importSchema, columns, fields);

      if (alterValues) {
        alterValues(line, values);
      }

      return values;
    },
  });
}

function buildValues(
  schema: Record<string, ImportColumnInfo>,
  columns: string[],
  dataRow: string[],
) {
  const values: valuesType = {};

  columns.forEach((column) => {
    const columnInfo = schema[column];
    // Short rows are common in the FCC files: trailing empty fields are often
    // omitted entirely, so treat a missing field as an empty one.
    let value: valueType = dataRow[columnInfo.index] ?? "";

    if (columnInfo.dataType === "string") {
      value = (value as string).substring(0, columnInfo.length);
    } else if (columnInfo.dataType === "number") {
      value = isNumeric(value as string) ? parseInt(value as string) : null;
    }

    values[column] = value;
  });

  return values;
}

export function addRowHash(row: string, values: valuesType) {
  values.rowHash = createHash("sha1").update(row).digest("hex");
}
