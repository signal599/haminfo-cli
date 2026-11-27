# Canadian amateur licence import

Spec for importing ISED (Innovation, Science and Economic Development Canada) amateur
licence data into the same pipeline as the FCC data, by loading one delimited source file
into the existing `fcc_license_hd` / `fcc_license_en` / `fcc_license_am` staging tables.

Nothing in this document is implemented yet.

---

## 1. Source data

One semicolon-delimited file, `amateur_delim.txt`, 18 fields, with a header row.

```
callsign;first_name;surname;address_line;city;prov_cd;postal_code;qual_a;qual_b;qual_c;qual_d;qual_e;club_name;club_name_2;club_address;club_city;club_prov_cd;club_postal_code
VA1AA;Bill;McFadden;188 MILLWOOD DRIVE;MIDDLE SACKVILLE;NS;B4E2X8;A;;C;D;;;;;;;
VA1DAL;Colin;O'Flynn;;;;;;;;D;E;Dalhousie Space Systems Lab Amateur Radio Club;;115 Mount Edward Road;DARTMOUTH;NS;B2W3K9
```

Measured against the 2026-11-21 file (`~/Desktop/amateur_delim/amateur_delim.txt`,
6.6 MB):

| Property | Value |
| --- | --- |
| Rows | 92,263 (plus header) |
| Line endings | CRLF |
| Encoding | UTF-8, with accented Latin characters (`ALLÉE`, `Sauvé`, `Département`) |
| Field count | exactly 18 on every row |
| Delimiter | `;`, never quoted — 34 lines contain a literal `"` as data |
| Duplicate callsigns | 0 |
| Blank callsigns | 0 |

Trimmed maximum field widths, and the qualification distribution:

| # | Field | Max | Notes |
| --- | --- | --- | --- |
| 1 | `callsign` | 6 | |
| 2 | `first_name` | 33 | right-padded in the file; may hold several given names (`James Russel`) |
| 3 | `surname` | 30 | |
| 4 | `address_line` | 73 | single line; embedded commas |
| 5 | `city` | 35 | |
| 6 | `prov_cd` | 2 | 13 valid province/territory codes only, no US states |
| 7 | `postal_code` | 7 | |
| 8–12 | `qual_a` … `qual_e` | 1 | `A` 44,471 · `B` 8,400 · `C` 24,487 · `D` 34,025 · `E` 47,792 |
| 13 | `club_name` | 69 | non-empty on 3,231 rows |
| 14 | `club_name_2` | 70 | never populated without field 13; `club_name` + `club_name_2` reaches 120 chars |
| 15 | `club_address` | 71 | never blank on a club row |
| 16 | `club_city` | 27 | |
| 17 | `club_prov_cd` | 2 | |
| 18 | `club_postal_code` | 6 | |

**Those maxima are byte lengths**, measured with `awk`, so the fields holding accented
characters are shorter in characters: `address_line` is 70 characters at its longest, not
73, and the joined club name 115, not 120. The column widths in §4.3 were picked from the
byte figures, which makes them conservative — they still fit comfortably — so nothing
changes. Confirmed after importing: `CHAR_LENGTH` maxima come out at 33, 30, 35, 115 and
70, which is the arithmetic working out exactly and is itself a check that the file is being
read as UTF-8 rather than latin1.

Postal code shapes: 70,812 individual rows are `A1A1A1` (no space), 16 are `A1A 1A1`,
21,387 are blank, and ~65 are malformed (`ABC1A1`, `A1A1AB`, `A999A1`). Club postal codes
are effectively all `A1A1A1`.

### 1.1 Facts that drive the design

- **Every row maps to an operator class.** Applying the mapping in §3 in order gives
  `A` 34,025 · `BH` 42,553 · `B` 15,685 = 92,263. No row falls through, so no fallback
  branch is needed. (Rows holding only `B`/`C` CW qualifications always also hold `A`,
  `D` or `E`.)
- **Club rows always carry a person as well.** All 3,231 club rows have a populated
  `first_name`/`surname`, and 2,291 also have a populated individual address. The person's
  name is kept (decision D1), the individual address is discarded in favour of the club
  address.
- **22% of individual rows have no address at all.** 20,299 rows have blank
  `address_line`, `city` and `postal_code`; 18,659 of those have only a province. They
  collapse into **14 distinct address keys**, so ~20k stations would share ~14
  `ham_address` rows. These must never be geocoded — see §6.

  This is a deliberate opt-out, not missing data: Canadian amateurs may choose to withhold
  their street address from the public file. So the proportion is permanent — it will not
  improve with a later file, and there is no upstream fix to wait for. These stations are
  real and licensed, and should appear in the database with no mappable location, rather
  than being filtered out of the import.
- **~3,279 rows are PO boxes**, written many ways: `P.O. BOX`, `PO BOX`, `P O BOX`,
  `P.O.BOX`, `P.O BOX`, `C.P.`, `CP`. The existing `setPoBox` only matches `PO Box%` and
  `P.O. Box%`, so most of these would slip through — see §6.2.
- **Address volume.** 60,659 distinct address keys, of which 14 are the blank-street keys
  above. So roughly **57,000 new geocodable `ham_address` rows** after PO boxes are
  excluded, against the US rows already in `ham_address`.

  For rough scale, the dev database held `ham_station` 823,954, `ham_address` 780,830 and
  `ham_location` 683,486 when the §4.9 migration ran. **Dev data is old and production is
  larger**, so treat these as a floor, not a measurement of the live system. What is firm
  is the Canadian side: about 92k stations and 57k addresses added.

  Note also that these counts are *active licences*, far below the 1.69M rows in each FCC
  file, because the import keeps only `license_status = 'A'`.

### 1.2 Download source

`https://apc-cap.ic.gc.ca/datafiles/amateur_delim.zip` — the archive holds
`amateur_delim.txt`, `readme_amat_delim.txt` and `lisezmoi_amat_delim.txt`.

The URL is confirmed good — it had been used successfully shortly before this was written.
A TLS handshake failure seen from the development Mac (curl exit 35) was a transient
outage at ISED, not a problem with the URL or with the client. Still capture the real
archive size from a successful download to set the `MIN_ZIP_BYTES` floor (§7.1).

That the host goes down occasionally is itself worth designing for: the existing
`--retry 3 --retry-delay 30` covers a blip, and `set -eo pipefail` means a longer outage
fails the run cleanly without touching the staging tables. A missed weekly run is not a
problem — the next one picks up the current file.

---

## 2. Approach, and what it forces

Load the CA file into the same three staging tables the FCC files use, so
`sql-updates.ts` keeps working unchanged in shape. Three new importers
(`import-ca-hd.ts`, `import-ca-en.ts`, `import-ca-am.ts`) each read the whole file and
project it onto one table, exactly as the three FCC importers each read one file.

Four consequences fall out of sharing the staging tables, and each needs handling:

1. **`unique_system_identifier` is `decimal(9,0)` and is the primary key** of all three
   tables. A callsign cannot go in it. See §4.1.
2. **Both countries truncate the same tables.** A CA run followed by the existing
   `delete-fcc-inactive` would delete every US station, because the staging tables then
   describe only Canada. See §5.3.
3. **The runs must never overlap.** The weekly FCC cron and a weekly CA cron writing the
   same staging tables would corrupt each other. See §7.3.
4. **`check-import-counts` uses a single 1.5M-row floor.** A 92k CA import fails it.
   See §5.5.

---

## 3. Field mapping

As specified in the request. Any column not listed is left blank/NULL, except
`record_type`, which is `char(2) NOT NULL` with no default — see §4.4.

### `fcc_license_hd`

| Column | Source |
| --- | --- |
| `unique_system_identifier` | `callsign` |
| `call_sign` | `callsign` |
| `license_status` | `"A"` |
| `row_hash` | SHA1 of the raw source line |

### `fcc_license_en`

| Column | Source |
| --- | --- |
| `unique_system_identifier` | `callsign` |
| `country_code` | `"CA"` (new column, §4.2) |
| `row_hash` | SHA1 of the raw source line |
| `address_hash` | SHA1 over the address, see §4.5 |

Then, when `club_name` is empty:

| Column | Source |
| --- | --- |
| `applicant_type_code` | `"I"` |
| `first_name` | `first_name` |
| `last_name` | `surname` |
| `street_address` | `address_line` |
| `city` | `city` |
| `state` | `prov_cd` |
| `zip_code` | `postal_code`, normalised (§4.6) |

and when `club_name` is non-empty:

| Column | Source |
| --- | --- |
| `applicant_type_code` | `"C"` |
| `entity_name` | `club_name`, plus `" "` and `club_name_2` when that is non-empty (D2) |
| `first_name` | `first_name` (D1) |
| `last_name` | `surname` (D1) |
| `street_address` | `club_address` |
| `city` | `club_city` |
| `state` | `club_prov_cd` |
| `zip_code` | `club_postal_code`, normalised (§4.6) |

`applicant_type_code = "C"` satisfies the existing `en.applicant_type_code != 'I'` test in
`updateLicenses` and `importNewLicenses`, so club names land in `ham_station.organization`
with no SQL change.

Per D1 the trustee's name is carried on club rows as well, which is what FCC club records
already do — `updateLicenses` copies `en.first_name`/`en.last_name` unconditionally, so a
US club station already holds both an organisation and a contact name. CA clubs therefore
behave identically, and `export-csv.ts`'s `row.organization || row.last_name` keeps showing
the club name in the exported `last_name` column. Only the club's own address is used; the
individual address on those 2,291 rows is dropped.

### `fcc_license_am`

| Column | Source |
| --- | --- |
| `unique_system_identifier` | `callsign` |
| `operator_class` | first match of: `qual_d == "D"` → `"A"`; `qual_e == "E"` → `"BH"`; `qual_a == "A"` → `"B"` |
| `row_hash` | SHA1 of the raw source line |

Order matters: `D` is tested before `E` and `E` before `A`, because the qualifications are
cumulative and 47,792 rows hold `E`.

### 3.1 On `row_hash`

All three CA tables get the same hash — SHA1 of the same raw line — because one line feeds
all three. `updateHash` then computes
`total_hash = SHA1(CONCAT(hd.row_hash, en.row_hash, am.row_hash))`, i.e. the same hash
three times. That is harmless: any change to a source line still changes `total_hash`,
which is all the change detection in `updateLicenses` needs.

Confirmed after importing: for all 92,263 callsigns the three `row_hash` values are equal.

### 3.2 The importers (implemented and run)

`import-ca-hd.ts`, `import-ca-en.ts` and `import-ca-am.ts`, with the field positions,
file path, delimiter and the shared helpers in `import-ca-helper.ts`. Each calls
`importDelimitedFile` (§5.1) with `skipFirstLine: true` and `delimiter: ";"`. Commands
`import-ca-hd`, `import-ca-en` and `import-ca-am`.

**The three must agree on which rows they skip.** The SQL that follows an import INNER
JOINs the staging tables on `unique_system_identifier`, so a row one importer dropped and
another kept would not fail — it would silently never reach `ham_station`. So the rule
lives in one place, `caCallsign()`, and is the only thing any of them skips on. In
particular, a row with no recognised qualification is kept in `fcc_license_am` with a null
`operator_class` rather than dropped, which would otherwise lose the station entirely.
(No row in the current file hits either case.)

`fcc_license_en.country_code` is set explicitly to `'CA'`. It has to be: the column is
`NOT NULL DEFAULT 'US'` (§4.2), so omitting it would quietly label every Canadian row
American. That is the one place the convenient default is a hazard rather than a help.

**Run against the dev database** on the 2026-11-21 file, 92,263 rows into each table in
8s, 6s and 3s. Everything checked matched what §1 predicts from the raw file:

| Check | Result |
| --- | --- |
| Rows per table | 92,263, the file's 92,264 lines less the header |
| `operator_class` | `A` 34,025 · `BH` 42,553 · `B` 15,685, no nulls |
| `applicant_type_code` | `I` 89,032 · `C` 3,231 |
| `country_code` | `CA` on all 92,263 |
| Distinct `address_hash` | 60,659 |
| Rows with empty street | 20,299, sharing exactly 14 hashes (§1.1) |
| `row_hash` equal across the three tables | all 92,263 |
| `am.callsign` left null per §3 | 0 populated; `hd.call_sign` 92,263 |
| Longest values | 33 / 30 / 35 / 115 / 70 characters — nothing truncated |

Spot-checked six rows field by field against their source lines, chosen to cover each
branch: an Advanced holder who also holds Basic (`D` beating `A`), a Basic-only holder, a
Basic-with-Honours-only holder (`E` with no `A`), a row with no address but a province, and
two clubs. Both clubs took the club's name and address while keeping the trustee's name
(D1), including one where the individual address was populated and correctly discarded —
the 2,291-row case — and accented names (`Guérin`) came back intact.

Upper-casing the postal code is not cosmetic: **39 rows carry a lowercase postal code** in
the source, and without it those would have been stored lowercase and excluded by the
well-formed-postcode check. 71,765 rows end up as a properly spaced `A1A 1A1`, which
matches the file exactly once upper-casing is applied to it too.

#### Operator class case, and why it does not migrate itself

The classes are stored uppercase — `A`, `BH`, `B` — matching the FCC's own uppercase codes.
The qualification *flags* are read case-insensitively: all 92,263 rows have them uppercase
today, but the same file's 39 lowercase postal codes show its case is not guaranteed, and a
lowercase flag would otherwise produce no class at all rather than a visible error.

**Changing the case does not propagate through the pipeline**, which is worth knowing
because it is counter-intuitive. `row_hash` is taken over the raw source line, so it is
unchanged by anything the importer does with the values; `total_hash` therefore matches,
and `updateLicenses` — which only touches rows where `hs.total_hash != hd.total_hash` —
updates nothing.

Demonstrated directly rather than inferred: after re-importing `fcc_license_am` with
uppercase classes, `VA1AA`'s `row_hash` is still `9d0917e4…`, byte for byte the SHA1 of its
raw line in the source file, while its `operator_class` has changed from `a` to `A`. The
hash cannot see a change the importer makes to a derived value.

So any database that already holds Canadian stations needs a one-off fix:

```sql
UPDATE ham_station SET operator_class = UPPER(operator_class) WHERE country_code = 'CA';
```

Run on dev, changing all 92,263 rows, with the US classes untouched. **Production needs
nothing**: no Canadian data has been imported there, so its first import writes uppercase
from the start. The same reasoning applies to any future change that alters how a value is
derived rather than what the source file says — the hashes will not notice.

---

## 4. Schema changes

### 4.1 `unique_system_identifier`: `decimal(9,0)` → `varchar(10)` (required)

In all three staging tables. This is the blocking change.

Drizzle's `decimal()` has `dataType: 'string'` with no `config.length`, so
`buildValues()` passes the value straight through and MySQL rejects `'VA1AA'` for a
decimal column in strict mode. Making it `varchar(10)` holds both a 9-digit FCC
identifier and a 6-character callsign.

Impact on existing code: all three joins in `sql-updates.ts` are plain equality between
these columns, so they are unaffected. The only other use is
`MIN(en2.unique_system_identifier)` in `importNewAddresses`, which just picks one
representative row per address hash — lexical rather than numeric ordering changes which
row is picked, not the result.

Alternative considered and rejected: keep the column numeric and give CA rows the source
line number as a synthetic identifier. All three importers read the same file in the same
order, so the numbers would agree. Rejected because the identifier would then mean nothing
on inspection, and a line number can collide with a real 9-digit FCC identifier if the
tables ever hold both countries at once.

### 4.2 `fcc_license_en.country_code` `char(2)` (new, required)

`'US'` for FCC rows, `'CA'` for ISED rows. Declared `NOT NULL DEFAULT 'US'`, so the FCC
importer is correct whether or not it sets the column, and `importNewAddresses` (§5.2) can
never write a NULL country. Still worth adding to `import-en.ts`'s column list explicitly,
so the value is stated by the importer rather than left to a default.

### 4.3 Column widths

| Table.column | Now | Change to | Why |
| --- | --- | --- | --- |
| `fcc_license_am.operator_class` | `char(1)` | `char(2)` | `"BH"` |
| **`ham_station.operator_class`** | `varchar(1)` | `varchar(2)` | `updateLicenses` copies `am.operator_class` into it — without this, `"BH"` is truncated to `"B"` and 42,553 Basic-with-Honours stations become indistinguishable from Basic. Not in the original request; required. |
| `fcc_license_en.first_name` | `varchar(20)` | `varchar(50)` | source field is 50 wide, 33 used |
| `fcc_license_en.last_name` | `varchar(20)` | `varchar(50)` | 30 used |
| `fcc_license_en.city` | `varchar(20)` | `varchar(40)` | 35 used |

`street_address` (82 ≥ 73), `entity_name` (200 ≥ 120), `zip_code` (10 ≥ 7) and
`state` (2) already fit. Downstream `ham_station` and `ham_address` columns are
`varchar(255)`, so they need nothing beyond the `operator_class` widening.

Without the three `fcc_license_en` widenings the data still imports — `buildValues()`
truncates to the column length — but silently, cutting 35-character city names.

### 4.4 `record_type`

`char(2) NOT NULL` with no default, so an INSERT that omits it fails with
"Field 'record_type' doesn't have a default value" in strict mode. The CA importers must
include it in their column set. Proposed: `'HD'`, `'EN'`, `'AM'` respectively, matching
the FCC files' own record type markers.

### 4.5 `address_hash` must include the country

The current US formula is
`SHA1(street_address + city + state + zip_code)`. Two rows with identical address fields
in different countries would hash the same and share one `ham_address` row — and the ~14
blank-address CA keys would collide with any blank US address.

Use `SHA1('CA' + street_address + city + state + zip_code)` for CA rows and **leave the US
formula exactly as it is**. Changing the US input would re-hash every US row and churn
`ham_station.address_hash` and the whole `ham_address` table on the next run.

### 4.6 Postal code normalisation

6-character codes get a space inserted after the third character (`B4E2X8` → `B4E 2X8`),
which is the correct Canadian format. Codes that already contain a space, and the ~65
malformed ones, pass through unchanged after trimming and upper-casing. Width stays within
`char(10)`.

Geocodio accepts the code with or without the space (§6.1), so this is about storing the
data correctly and displaying it correctly in ham-next, not about satisfying the geocoder.

(The FCC importer's existing `12345-6789` ZIP+4 reformatting is untouched and must not run
on CA rows.)

### 4.7 `ham_station.country_code` `char(2)` (new, required — D3)

Set by `updateLicenses` and `importNewLicenses` from `en.country_code`.

The destructive delete in §5.3 needs to know which country a station belongs to. Reaching
it indirectly through `ham_address.address__country_code` via `address_hash` was the
alternative; a column on `ham_station` was chosen because it is a direct answer, survives
an address row going missing, and is what ham-next will want for filtering and exports.

Declared `NOT NULL DEFAULT 'US'`, which does two jobs: existing rows take `'US'` as part
of the `ADD COLUMN`, so no separate backfill statement is needed, and an insert made before
the import code sets the column explicitly is still correct. That matters because the
schema change lands before the import work — without the default, the next weekly FCC run
would hit a NOT NULL violation, and with the column merely nullable those rows would be
invisible to the §5.3 delete and never cleaned up.

The same reasoning applies to `fcc_license_en.country_code` (§4.2), which is declared the
same way, so the FCC importer stays correct whether or not it sets the column.

### 4.8 Charset

The source is UTF-8 with accented characters. Confirm the `fcc_license_*` and `ham_*`
tables and the mysql2 connection are `utf8mb4`; a `latin1` column would mangle `ALLÉE` and
make `buildValues()`'s character-count truncation disagree with MySQL's byte limit.

### 4.9 One-time migration SQL (applied to the dev database)

This project has no applied drizzle migrations — `drizzle/0000_yellow_firebrand.sql` is an
introspection dump and is entirely commented out — so, as with the batch-geocode work, the
DDL is hand-written here and run manually. **Run on the local dev database
(`127.0.0.1`/`haminfo`, MySQL 8.0.46). Still to run on the server.**

**The charset concern turned out not to apply.** `MODIFY` restates a column completely and
silently drops any column-level attribute not repeated, a `CHARACTER SET`/`COLLATE` clause
included — which would matter for columns about to hold accented Canadian names (§4.8).
Checked before altering: every affected column was already `utf8mb4` /
`utf8mb4_0900_ai_ci`, matching each table's own default collation, so there was no explicit
clause to preserve and the `MODIFY`s below need none. Confirmed `utf8mb4` afterwards too.
The dev and production schemas are the same — only the data differs, dev being older — so
this should hold on the server, but it costs nothing to confirm there before altering.

Execution 1 — the staging tables. `update-fcc-data.sh` truncates all three at the end of
each run, so these should be metadata-only changes on empty tables. Confirm with
`SELECT COUNT(*)` first; if a run was interrupted and left rows behind, truncate before
altering, since the primary key type is changing. On dev all three were empty and the
alters took 74ms, 22ms and 16ms.

```sql
ALTER TABLE fcc_license_hd
  MODIFY unique_system_identifier VARCHAR(10) NOT NULL;

ALTER TABLE fcc_license_am
  MODIFY unique_system_identifier VARCHAR(10) NOT NULL,
  MODIFY operator_class CHAR(2);

ALTER TABLE fcc_license_en
  MODIFY unique_system_identifier VARCHAR(10) NOT NULL,
  MODIFY first_name VARCHAR(50),
  MODIFY last_name VARCHAR(50),
  MODIFY city VARCHAR(40),
  ADD COLUMN country_code CHAR(2) NOT NULL DEFAULT 'US';
```

Execution 2 — `ham_station`. Unlike the first, this rewrites a real table. On dev that was
823,954 rows in 3.8 seconds, with the row count unchanged either side; production holds
more, so allow proportionally longer and expect the table to be locked for it. The
`DEFAULT` sets every existing row to `'US'` as part of the `ADD COLUMN`, so there is no
separate backfill.

```sql
ALTER TABLE ham_station
  MODIFY operator_class VARCHAR(2),
  ADD COLUMN country_code CHAR(2) NOT NULL DEFAULT 'US';
```

Verify:

```sql
SELECT COUNT(*) FROM ham_station WHERE country_code <> 'US';
```

Expect `0` — every row existing before this change is a US licence. A non-zero count means
the default did not apply as expected and the §5.3 delete cannot be trusted.

On dev: `0` rows not `'US'` and `0` NULL, so the `ADD COLUMN` default did backfill all
823,954 rows. Also confirmed afterwards that each staging table still has its primary key
on `unique_system_identifier` — the column whose type changed — and that every altered
column came back the intended type and `utf8mb4`.

Nothing in the existing code reads these columns in a way the changes affect: the joins in
`sql-updates.ts` are equality between the two identifier columns, and the only ordering use
is `MIN(unique_system_identifier)` picking a representative row (§4.1).

Execution 3 — `export_queue`, for the country filter on the export (§5.7). A small table
— eight rows on dev — so this is quick whatever it holds; it took 111ms there. The
`DEFAULT` backfills every existing row as a US export, which is what each of them was.

```sql
ALTER TABLE export_queue
  ADD COLUMN country_code CHAR(2) NOT NULL DEFAULT 'US' AFTER email;
```

Verify:

```sql
SELECT COUNT(*) FROM export_queue WHERE country_code <> 'US';
```

Expect `0`. On dev: `0`, with all eight rows still present, the column `NOT NULL` and
`utf8mb4_0900_ai_ci` like the rest of the table.

`zip` is deliberately left at `varchar(5)` — see §5.7 for why the FSA-only front end needs
no more than that.

**A database restored from production needs this DDL again.** Production has not had it
yet, so a fresh restore brings back `decimal(9,0)` identifiers, a one-character
`operator_class` and no `country_code` anywhere. Run all three executions before attempting
a Canadian import, or `import-ca-hd` fails on the first insert trying to put a callsign in a
decimal column — loudly, at least, rather than silently. The `ADD COLUMN ... DEFAULT 'US'`
correctly backfills every restored US row, so the migration works on a fresh copy exactly
as it did the first time.

---

## 5. Code changes

### 5.1 `import-helper.ts` — generalise `importFile`

Today `importFile(table, columns, filePath, alterValues)` assumes a `|` delimiter, no
header, and a positional source-column → target-column projection. The CA mapping is
conditional (club vs individual) and includes constants, so positional projection does not
express it.

**Implemented.** The streaming producer/consumer core (back pressure, batching, the
`notifyConsumer` handshake) is unchanged and keeps its comment; only the per-line parsing
moved behind a callback.

```ts
export type mapRowType = (fields: string[], line: string) => valuesType | null;

export type importOptions = {
  delimiter: string;
  skipFirstLine?: boolean;
  mapRow: mapRowType;
};

export async function importDelimitedFile(
  table: MySqlTable<TableConfig>,
  filePath: string,
  options: importOptions,
)
```

Two deviations from what this section first proposed, both for the better:

- **The core splits, and hands `mapRow` the fields plus the raw line**, rather than passing
  the raw line and letting each caller split it. The split-and-trim is identical for every
  import, so it stays in one place, and `mapRow` still gets the raw line because the row
  hashes are taken over it. Hence `delimiter` is a required option, not a default.
- **`importFile(table, columns, filePath, alterValues)` is kept, with its exact signature**,
  as a thin wrapper that builds a positional `mapRow` from `getImportSchema()`,
  `buildValues()` and the caller's `alterValues` hook. So the three FCC importers are
  **not modified at all** — the live weekly pipeline keeps its existing entry point. The CA
  importers call `importDelimitedFile` directly.

`buildValues()` stays private rather than being exported for the CA importers. Its contract
is positional (source field N → `columns[N]`), which does not fit a conditional mapping, and
its silent truncation to the column length is the wrong behaviour for the CA import: the
columns in §4.3 were widened to measured maxima, so a field that outgrows one should fail
loudly rather than be cut.

Header handling is `skipFirstLine` rather than sniffing for the literal `callsign;...`
header, so a future header change cannot silently import a data-shaped header row.

The core now also drops blank lines, which keeps the three CA importers from each needing
the same guard. `crlfDelay: Infinity` already handles the CRLF line endings, and the
existing `.trim()` per field covers the right-padding in the ISED `first_name`.

**Verified against the real FCC files** (`downloads/*.dat`, 1.69M lines each) that both
behaviour changes are no-ops for the existing path: **zero blank lines** in HD, EN or AM,
and a maximum `unique_system_identifier` length of **7**, comfortably inside the new
`varchar(10)` (§4.1) — so the truncation `buildValues()` now applies to that column, which
`decimal` was exempt from, cannot bite. Field counts are fixed at 59, 30 and 18.

Not verified: no import has been *run*. The insert path needs a database, and the §4.9 DDL
has not been applied yet.

### 5.2 `sql-updates.ts`

| Function | Change |
| --- | --- |
| `importNewAddresses` | `'US' AS address__country_code` → `en.country_code`. Required: otherwise CA addresses are stored as US and geocode against the wrong country. **Done.** |
| `updateLicenses`, `importNewLicenses` | add `country_code = en.country_code` (§4.7). Required: the §5.3 delete keys off it. Also qualify the bare `applicant_type_code` in their `CASE` as `en.applicant_type_code` — unambiguous today, since no other joined table has that column, but clearer and proof against one gaining it. **Done.** |
| `deleteInactiveStations` | take a country code and scope the delete (§5.3). **Done.** |
| `setPoBox` | country-aware rules (§6.2). Still to do. |
| `updateHash`, `deleteInactiveAddresses`, `deleteInactiveLocations` | unchanged |

`deleteInactiveAddresses` and `deleteInactiveLocations` are driven by `ham_station` and
`ham_address`, not by the staging tables, so they are already country-safe and must stay
as they are — they still clean up after whichever country just ran. Confirmed on dev: both
deleted 0 rows after the Canadian import, leaving the US addresses and locations alone.

The log messages lost the word "FCC" ("23 new licenses imported" rather than "23 new FCC
licenses imported"), since these functions now run for either country and the old wording
would be wrong half the time. `deleteInactiveStations` names the country it was given
instead.

**Verified end to end on dev**, with the Canadian rows already in the staging tables:

| Step | Result |
| --- | --- |
| `update-hash` | 92,263 hashes updated |
| `import-fcc-update` | 0 existing updated — no US station shares a Canadian callsign (§5.4) |
| `import-fcc-new` | 92,263 stations imported |
| `import-fcc-new-addresses` | 60,659 addresses imported, matching the distinct hash count |
| `delete-fcc-inactive CA` | 0 deleted, US count unchanged |
| `delete-fcc-inactive-addresses` / `-locations` | 0 each |

Afterwards `ham_station` holds 92,263 CA and 823,954 US rows, `ham_address` 60,659 CA and
780,830 US. The operator classes came through intact — `BH` 42,553, `A` 34,025, `B` 15,685
— which is also the first end-to-end proof that widening `ham_station.operator_class` to
two characters (§4.3) works, since `BH` would otherwise have arrived as `B`. All 3,231
clubs have `organization` set, every CA station resolves to a `ham_address` row, and
spot-checked rows carry their accents and spaced postal codes through the join.

### 5.3 `deleteInactiveStations` must be country-scoped (implemented)

As written it deleted every `ham_station` row with no matching active `fcc_license_hd`
row. Run after a CA import, that is every US station.

```sql
DELETE ham_station
FROM ham_station
LEFT JOIN fcc_license_hd hd
  ON hd.call_sign = ham_station.callsign AND hd.license_status = 'A'
WHERE hd.unique_system_identifier IS NULL
  AND ham_station.country_code = ?   -- 'US' or 'CA'
```

The country comes from the command argument (§5.6), not from the staging tables, so the
caller states its intent explicitly — consistent with how `update-fcc-data.sh` already
spells out every step. The argument is required: an un-updated caller fails loudly rather
than deleting the wrong country's stations.

**The value is bound as a parameter, not interpolated.** Every other statement in
`sql-updates.ts` is a `sql.raw()` string, which is fine while nothing in them comes from
outside, but this one takes a value straight from `argv`. So this statement uses drizzle's
`sql` template, and `assertCountryCode()` rejects anything that is not `US` or `CA` before
it gets that far. Verified: `delete-fcc-inactive XX` and
`delete-fcc-inactive "US' OR '1'='1"` are both refused with a clear message and a non-zero
exit, and a lowercase `ca` is accepted and normalised.

**The hazard was measured, not assumed.** With the Canadian data staged on dev and 823,954
US stations in `ham_station`, the unscoped predicate matched **all 823,954 US rows** — the
whole US side, one command away from deletion. Scoped to `CA` it deleted 0, correctly,
since every Canadian station had just been imported with an active licence, and the US
count was unchanged afterwards.

### 5.4 Callsign collisions between the two countries

`importNewLicenses` matches on callsign, and `ham_station.callsign` has no unique
constraint. US prefixes (A, K, N, W) and Canadian ones (VA–VG, VO, VX–VY, CF–CK, CY,
XJ–XO) do not overlap, so this should never fire. Worth a one-off check after the first
import:

```sql
SELECT callsign, COUNT(*) FROM ham_station GROUP BY callsign HAVING COUNT(*) > 1;
```

### 5.5 `check-import.ts` (implemented)

`MIN_IMPORT_ROWS = 1_500_000` would reject a 92k CA import and, with `set -e`, stop the
script — the safe failure, but it blocks the feature. The constant is now
`MIN_IMPORT_ROWS_US = 1_500_000` and `MIN_IMPORT_ROWS_CA = 80_000` (against the observed
92,263), with `checkImportCounts(countryCode)` picking between them. The gate's purpose —
refusing to let the destructive steps run against a short or empty import — is unchanged
and applies to the CA run just as much. The two files differ in size by more than an order
of magnitude, so one shared floor would either wave a broken FCC import through or reject
every Canadian one.

Verified on dev against the imported Canadian data: `check-import-counts CA` passes with
92,263 rows per table, and `check-import-counts US` on the same data fails every table
with `below the US minimum of 1500000` and exits non-zero — so the floor bites in both
directions.

### 5.6 `index.ts` commands

New:

| Command | Action |
| --- | --- |
| `import-ca-hd` | `importCaHd()` |
| `import-ca-en` | `importCaEn()` |
| `import-ca-am` | `importCaAm()` |

Changed to take a `<country>` argument (`US` or `CA`), validated against those two values:

| Command | Why |
| --- | --- |
| `check-import-counts` | row-count floor (§5.5) |
| `delete-fcc-inactive` | scoping (§5.3) |
| `set-po-box` | country-specific rules (§6.2) |

`update-fcc-data.sh` passes `US`, the new CA script passes `CA`. Making the argument
required rather than defaulting to `US` means an un-updated caller fails loudly instead of
silently deleting the wrong country's stations.

### 5.7 The export must be scoped to one country (implemented)

`ham_station` and `ham_address` now hold both countries, so an export that filters only on
administrative area and postal-code prefix returns both. `export-csv.ts`'s
`buildWhereClause` did exactly that: a request for every state got Canada too, and the
`WHERE` clause disappeared entirely when neither filter was set.

Every export is now of one country, chosen on the form.

**`export_queue.country_code char(2) NOT NULL DEFAULT 'US'`** (new; DDL in §4.9). The
default means the eight rows already in the table, and anything the front end writes before
the country field reaches it, stay US exports rather than becoming invalid.

**The country condition is unconditional**, so the `WHERE` is never empty:

```ts
const conditions: string[] = ["hs.country_code = ?"];
const params: string[] = [assertCountryCode(job.countryCode)];
```

`hs.country_code` and not `ha.address__country_code`: the export is of stations, and that
column is `NOT NULL` where the address one is nullable.

`assertCountryCode` because the value arrives from the form by way of the database. It is
bound as a parameter, so this is not about injection — it is about an unexpected value
exporting nothing at all. The throw happens inside `runExport`'s `try`, so the job is
marked failed and the requester emailed, rather than being sent an empty file.

**`state = '**'` now means the whole of the selected country**, which is a filter in itself
rather than the absence of one. Nothing in the code had to change for that — skipping the
area condition on `'**'` already did the right thing once the country condition was there.

**The postal code stays a plain prefix match.** ham-next queries on the FSA — the first
three characters, `B3M` — never a full `B3M 4C9`, so `LIKE 'B3M%'` matches the stored
seven-character value as it is, and the collation makes `b3m` work too. `export_queue.zip`
therefore needs no widening: `varchar(5)` holds a five-digit ZIP and a three-character FSA
alike. (An earlier draft of this change widened it to 7 and stripped spaces from both sides
of the comparison so that a full postal code would match however it was typed. Both were
removed once the FSA-only decision was confirmed — they solved a problem the form does not
create.)

**File names carry the country**: `CA-ALL-xkwcs-17.csv`, `US-83669-aprao-15.csv`. Without
it `ALL` no longer says what was exported, since a whole-country request is now one country
rather than everything.

Verified on dev, every filter against an independently written `COUNT(*)` for the same
predicate:

| Export | Rows | Expected |
| --- | --- | --- |
| US, all states | 756,690 | 756,690 |
| CA, all provinces | 16 | 16 |
| CA, `AB` | 16 | 16 |
| CA, `ON` | 0 | 0 |
| CA, FSA `T4H` | 3 | 3 |
| CA, FSA `t4h` | 3 | 3 |
| CA, `AB` + `T3K` | 2 | 2 |
| US, ZIP `90210` | 49 | 49 |
| US, ZIP prefix `902` | 2,510 | 2,510 |
| US, state `CA` | 92,777 | 92,777 |
| US, state `ON` | 0 | 0 |
| country `XX` | throws | — |

Two things worth drawing out of that table. **756,690 + 16 = 756,706, exactly what the
unfiltered query returned**, so the country condition partitions the rows with none lost or
duplicated. And **US + state `CA` returns 92,777 California rows and no Canadian ones** —
the one place where a state code and a country code collide textually, which is why the
filter is on `country_code` and not on the area.

The CA figures are small because only 16 Canadian addresses had been geocoded on dev at
the time; the counts match their independent predicates regardless, and will grow as
`geocode.sh` works through the backlog.

Also run through `processExportQueue` itself rather than `writeExportCsv` alone, to check
the country survives the claim: two Canadian jobs inserted as pending came back
`status = 2` with `file_name` `CA-ALL-xkwcs-17.csv` (16 rows) and `CA-T4H-jbkwi-18.csv`
(3 rows). SMTP was pointed at a dead port for that run, which also confirmed the mail
failure is swallowed and the job still completes. The test rows were deleted afterwards.

The CSV columns are unchanged, country among them: each export is one country, so a column
saying which would be the same value on every row.

---

## 6. Geocoding

### 6.1 `batch-geocode.ts` — `buildAddressMap` is US-only

```ts
parts.push(`${address.state || ""} ${zip}`);
parts.push('USA');
```

and it truncates the postal code to 5 characters. For CA rows this produces
`..., ON B4E, USA`, which is wrong in both country and postal code.

#### Verified against Geocodio

Hand-tested with mixed US and Canadian addresses in one batch. Canadian results come back
much the same as US ones. Both Canadian addresses tried returned `accuracy_type: rooftop`
at `accuracy: 1`, against `rooftop` / `0.95` for the US address in the same batch — all
inside the existing `ACCEPTED_ACCURACY_TYPES` list at `>= 0.8`, and the single- and
component-form requests returned identical coordinates.

**Decided: no Canadian variant of the accepted-types list.** Rural Canadian addresses were
looked for specifically, via Google Maps, and essentially none turned up in the source
data — so the clean-address evidence above is representative of what will actually be
geocoded, and the remaining exposure (a result landing on an excluded `place`, `county` or
`state` type) is too narrow to design around. If Canadian not-found rates come back higher
than the US ones after the first full run, `geocode-by-address-id` on a sample is the way
to check whether an accuracy type is the cause.

Findings that shape the address string:

- **The country must be `Canada`, spelled out.** `CA` is taken as California.
- **The space in the postal code makes no difference** to Geocodio. Normalise it anyway
  (§4.6), because it is the correct format for stored data — not because the geocoder needs
  it.
- **Put a comma between the province/state and the postal code**, which matters most when
  the postal code contains a space. The US path does not do this today; tested with a comma
  it works fine, so **apply it to both countries** for one consistent format.
- **Keep single-string addresses.** Geocodio's component form (`street`, `city`,
  `state_province`, `postal_code`, `country`) gives identical results and would remove any
  ambiguity, but the Google cleanup step returns a cleaned address as a single string, so
  one format throughout is simpler than converting between the two.

#### The resulting format

One shape for both countries:

```
street, city, state_or_province, postal_code, country
```

leaving just two country-dependent values — the country word (`USA` / `Canada`), and
whether the postal code is cut to 5 characters (US, unchanged) or passed in full (CA).
That is simpler than the per-country branch this section first assumed.

```
29 sleepy holw, Wilton, NH, 03086, USA
207 Cresthaven Drive, HALIFAX, NS, B3M 4B5, Canada
```

#### Changes (implemented)

- `selectAddresses` and `geocodeByAddressId` select `hamAddress.addressCountryCode`, and
  `addressRow` gains the field.
- `buildAddressMap` joins the five components with `", "`. The combined
  `` parts.push(`${state} ${zip}`) `` goes away, since state and postal code are now
  separate components.
- Omit empty components instead of pushing blanks, so a sparse address gives
  `HALIFAX, NS, Canada` rather than `, HALIFAX, NS, , Canada`. This also changes US strings
  that have an empty component — see below.
- `stripPoBox` also strips the French `C.P.`, `CP`, `CASE POSTALE` and `BOÎTE POSTALE`
  suffixes. The English alternatives are left exactly as they were: broadening them to
  catch `P O BOX` and `P.O.BOX` would change the string sent for existing US rows, and so
  possibly their coordinates — a separate decision, not a side effect of adding Canada.
  The French forms cannot affect US addresses, which never carry them. Also unchanged: all
  of these require a comma, so a dash-separated box
  (`9 CHEMIN LAC SAVARD - C.P. 123`, 9 rows) is still not stripped.

The existing batch mixes countries freely in one request, which Geocodio accepts, so no
change to batching or ordering.

**Verified through the real code path** with `geocode-by-address-id` against the imported
dev data:

```
188 MILLWOOD DRIVE, MIDDLE SACKVILLE, NS, B4E 2X8, Canada
168 DUGUAY, LA MALBAIE, QC, G5A 1B4, Canada
NS, Canada                                  <- the addressless case, and no_geocode = 1
4840 LEIST RD, AMANDA, OH, 43102, USA       <- US regression: comma added, ZIP still 5
```

The addressless row shows the empty-component filtering doing its job: `NS, Canada` rather
than `, , NS, , Canada`. The first of those was sent to Geocodio and came back
`accuracy_type: rooftop`, `accuracy: 1`, inside the accepted set — so a Canadian address
built by this code geocodes successfully end to end, not just in the hand testing.

#### Two consequences to be aware of

**The US address strings change too.** Adding the comma and dropping empty components
reshapes the string built for every existing US address row. Geocoding is unaffected
(tested).
The knock-on effect on the retry comparison turned out to be worse than "marginal" and is
dealt with separately in §6.4.

**The API version is now v2.1, set from the environment.** The hand testing above went to
`/v2.1/geocode` while `geocodio.ts` called `/v2/geocode`. Rather than re-verify on v2, the
code moves to v2.1 — the changelog holds nothing that affects this use — and the whole
endpoint URL, version included, moves out of the source into a `GEOCODIO_URL` environment
variable, so a future version bump needs no code change. **Already implemented**, see §6.3.

Once CA rows are in the database, `geocode-by-address-id` re-checks all of this through the
real code path.

### 6.2 `setPoBox` — must also catch the no-address rows (implemented)

`setPoBox(countryCode)` with a country-scoped `WHERE` and two separate rule sets. The US
rules — including the `AA`/`AE`/`AP`/`AS`/`GU` military and territory areas, which mean
nothing in Canada — are untouched, and the existing `AND no_geocode = 0` is kept, so the
statement stays idempotent and never revisits a row flagged by hand or as an opt-out. The
CA rules cover:

1. **No address at all.** The 20,299 rows with blank street, city and postal code, which
   collapse into 14 `ham_address` rows. Left unflagged they would be geocoded as
   `ON, Canada` and resolve to a province centroid, stacking ~20k stations on a dozen
   points.
2. **PO box spellings**, via one `REGEXP` rather than a list of `LIKE`s: `PO BOX`,
   `P.O. BOX`, `P O BOX`, `P.O.BOX`, `P.O BOX`, `C.P.`, `CP` and the spelled-out
   `CASE/BOITE POSTALE`. `REGEXP` is case-insensitive under this collation.

**Run on dev: 2,500 CA addresses flagged** — 14 blank-street and 2,486 PO boxes — leaving
58,159 of the 60,659 geocodable. `set-po-box US` then reported 0, confirming both the
country scoping and the idempotency, and the US counts (731,056 open / 49,774 flagged) were
unchanged.

#### A measured limitation, deferred

The PO box rule is anchored to the start of the address, mirroring the US rule. That is
right for an address whose street comes first and box second — it is not flagged, and
`stripPoBox` drops the box at geocode time. But it is wrong for one that leads with the box
and then gives a street:

```
P.O. Box 237 195 Granville St.
C.P. 158, 10, COTE KENNEDY
PO BOX 1178 10885 SEA VISTA ROAD
```

These are flagged, so never geocoded, even though the street is perfectly usable.
**Measured: 384 of the 2,486**, or 0.6% of Canadian addresses. The same limitation has
always applied to the US rule, so this is inherited rather than new, but Canadian data
writes addresses this way more often.

Fixing it properly needs two coordinated changes, which is why it was not done here:

- `setPoBox` would flag a leading box only when nothing street-like follows. A workable
  test is "the line has a second number group" — it correctly keeps all eight sampled
  box-plus-street addresses and still flags `PO BOX 2135`, `PO Box 2566 Station Terminal`
  and `PO BOX 456 STN MAIN`.
- `stripPoBox` would have to strip a *leading* box too, since otherwise the rescued
  addresses reach Geocodio with the box still in front. That change reaches US addresses
  in forms the US `LIKE` does not flag, so it is not Canada-only.

Worth doing, but as its own change with its own verification, not folded into this one.

### 6.3 `GEOCODIO_URL` (implemented)

The only part of this plan already in the code, because it is independent of the import and
makes the version easy to change by hand.

- `geocodio.ts` no longer holds `const url = "https://api.geocod.io/v2/geocode"`. A
  `getUrl()` helper reads `GEOCODIO_URL` and throws `GEOCODIO_URL is not set` when it is
  missing. The full URL is stored, version included, so nothing in the code assumes the
  `/vN/geocode` shape.
- `getUrl()` is called *outside* the `try` in `geocode()`. That function's `catch` is empty,
  so a throw inside it would have become `Geocodio response -1` in the log —
  indistinguishable from a network failure or an exhausted quota. Outside it, a missing
  variable surfaces as itself and the `run()` wrapper in `index.ts` sets exit code 1.
- `.env.example` documents it, set to `https://api.geocod.io/v2.1/geocode`.

Verified: `pnpm build` is clean, and `geocode-by-geocodio` with the variable unset exits
non-zero with `Error: GEOCODIO_URL is not set`.

**Deployment note.** `scripts/deploy.sh` only runs `git pull` and `pnpm run build`; it does
not touch `.env`. So `GEOCODIO_URL` must be added to the server's `.env` **before** this
change is deployed. Miss it and every geocode run fails from the next hourly cron onward —
loudly, which is the intended failure, but it is a manual step with no automatic reminder.

### 6.4 The retry comparison (implemented)

The Google cleanup step compared its formatted address to ours with
`formatted.toLowerCase() !== original.toLowerCase()`. Google's `formatted_address` never
puts a comma before the postal code:

```
ours:    207 Cresthaven Drive, HALIFAX, NS, B3M 4B5, Canada
Google:  207 Cresthaven Dr, Halifax, NS B3M 4B5, Canada
```

With the comma added for both countries (§6.1), that comparison would have reported **every
cleaned address as different** and retried the entire failed set at Geocodio each run,
spending lookups to re-ask about a comma.

**Where the cost actually falls.** Worth being precise, because it is not where it first
looks. `batchGetFormattedAddresses` makes one Google request per failed address,
sequentially, *before* any comparison — so the Google spend is one request per Geocodio
failure every run, and nothing here changes it. What the comma inflated is the **Geocodio
retry lookups**, which is quota on the free plan rather than money. The fix is still worth
having; it just is not a saving on the Google bill.

**Implemented** as `addressesMatch()` in `utils.ts`, used in place of the raw comparison.
It compares on substance, ignoring case, punctuation and whitespace runs. Punctuation
becomes a space rather than being deleted, so `NS,B3M` and `NS B3M` still agree.

Verified against the real strings:

| Difference | Outcome |
| --- | --- |
| comma and case only | retry skipped |
| case only (`RUE DE LA LICORNE` → `Rue de la Licorne`) | retry skipped |
| a real word fix (`sleepy holw` → `Sleepy Hollow`) | still retried |
| street type abbreviated (`Drive` → `Dr`) | still retried |

No change to recorded status: an address whose retry is skipped was already failing and
still lands on `NOT_FOUND`, exactly as it would have after a retry on a cosmetically
different string. One lookup fewer, same outcome.

**What this does not fix, and how to decide on it.** Google abbreviates street types
(`Drive` → `Dr`, `Street` → `St`, `Avenue` → `Ave`) while the FCC and ISED files spell them
out, so **abbreviations are likely the dominant remaining cause of pointless retries** —
possibly a larger share than the comma was. Expanding a short list of street types before
comparing would catch most of them at low risk, but the list has a long tail across English
and French and should be built from real data, not guessed. `doBatch()` therefore now logs
the surviving-difference count and up to three example pairs per run, which is enough to
size the problem after one run and pick the list from what actually shows up.

**One risk considered and dismissed.** Suppressing a retry would be wrong if Geocodio
parsed our comma form *worse* than Google's comma-free one, because the retry would then
have been a genuine fix we are now skipping. The hand testing in §6.1 rules this out — the
comma form returns `rooftop` at accuracy 1. And if it ever did hurt, the fix would be to
stop sending the comma, not to rely on a retry to undo it.

#### Retries are reformatted before they are sent (implemented)

A retry used to send Google's string verbatim. That is the wrong way round: Google runs the
administrative area and postal code together, which for Canada — where the postal code
carries a space of its own — is exactly the shape §6.1's testing found weakest. So a retry
was being made in a *worse* format than the attempt that had just failed.

`addPostalCodeComma()` in `utils.ts` puts the comma back, so the retry goes out in the one
format that has actually been tested. It works on the last two comma-separated segments,
recognising a Canadian `A1A 1A1`/`A1A1A1` or a US `12345`/`12345-6789`, and returns the
address untouched when the tail does not look like `<area> <postal>, <country>` rather than
guessing. Verified:

| Input | Result |
| --- | --- |
| `207 Cresthaven Dr, Halifax, NS B3M 4B5, Canada` | `..., NS, B3M 4B5, Canada` |
| `29 Sleepy Hollow, Wilton, NH 03086, USA` | `..., NH, 03086, USA` |
| `Unit 5, 1065 Av de la Medecine, Quebec, QC G1V 0A6, Canada` | comma added, unit kept |
| `..., NS, B3M 4B5, Canada` (already correct) | unchanged — idempotent |
| `Halifax, NS, Canada` (no postal code) | unchanged |
| `Halifax` (one segment) | unchanged |

This is independent of the retry decision: `addressesMatch()` ignores punctuation, so
reinstating the comma cannot change which addresses are selected to retry. It only changes
what is sent once one has been.

Minor, noted and left alone: where our own address truncates a US ZIP to 5 digits, Google
may return ZIP+4, so a retry can carry the longer form. Geocodio accepts both, and the
extra precision is if anything an improvement.

### 6.5 Batch priority: US before Canada (implemented)

Canada arrives as one lump of ~58k addresses to geocode, where the US side produces a
modest trickle of changes once a week. Left to itself, the forward query's existing
ordering would mix them, so a US change imported on Monday could sit behind tens of
thousands of Canadian rows.

The forward query (query 1 in `getAddresses`) now orders by, in priority order:

1. `geocode_status` ascending, as before, so `PENDING` (0) beats
   `NOT_FOUND_RAW_ADDRESS` (2) and fresh imports beat the retry backlog.
2. **country, US before Canada.**
3. administrative area, as before, so progress can be watched by state or province.
4. `id`, to make the order total.

The effect is that each weekly FCC import is cleared within an hour or two, and the
Canadian backlog soaks up all the remaining capacity until it is done — expected to take
a couple of months at the configured batch size — without ever delaying a US change by
more than one batch. The rolling re-geocode (query 2) is untouched and still only gets
what capacity is left after both.

**Status comes before country, deliberately.** The other way round — country first — would
put the US raw-address retry backlog ahead of fresh Canadian imports, which is the
opposite of what is wanted: that backlog is by definition addresses that have already
failed once.

**The country order has to be spelled out.** `'CA'` sorts before `'US'` alphabetically, so
ascending would do exactly the wrong thing. It is a `CASE` expression over the
`COUNTRY_US`/`COUNTRY_CA` constants, which also means an unknown country sorts last rather
than first.

Verified on dev inside a rolled-back transaction, which is the only way to get US `PENDING`
rows there — every US address is already geocoded. With three US rows forced to `PENDING`,
three to the raw-retry status, and three Canadian rows pending, the order came out
US pending, US pending, US pending, CA pending ×3, US raw ×3, and the real unrestricted
query put the three US rows ahead of the Canadian backlog. The transaction was rolled back
and the six US rows confirmed back at their original status.

(One of those US rows is in administrative area `CA` — California — which is a neat
reminder of why §6.1 spells the country out for Geocodio.)

**Cost, measured:** the `CASE` means the ordering can no longer come from the
`ham_address__forward` index, so the query plan gains a filesort — 80ms against 2ms before,
over a range of ~115k candidate rows. That is once an hour, and it shrinks as the Canadian
backlog is worked down. An index with a descending country column could avoid it, but it
would bake the alphabetical accident into the schema for no practical gain, so it was not
added.

### 6.6 Out of scope

`zip-geocode.ts` and the `zipcodes` table are US ZIP-specific. Canadian FSA (first three
characters of the postal code) geocoding is a separate piece of work and is not part of
this change.

---

## 7. Scripts and scheduling

### 7.1 `scripts/download-ca-data.sh` (implemented, untested)

Mirrors `download-fcc-data.sh`:

- `rm -f amateur_delim.zip amateur_delim.txt` in `downloads/`
- `curl --fail --location --show-error --retry 3 --retry-delay 30 <url> --remote-name`
- size floor check
- `unzip -tq` integrity check before extracting
- `unzip -o amateur_delim.zip amateur_delim.txt`

**This is the one piece nothing has exercised locally.** It works on the server and in a
browser; it fails from the development Mac with `curl: (35) Recv failure: Connection reset
by peer`. Syntax-checked only here, so **run it once by hand on the server** before
trusting the cron.

The Mac failure is a TLS-library incompatibility, not a problem with the script, the URL
or the network. Diagnosed, in case it resurfaces:

- TCP to port 443 connects, and plain HTTP to the same host returns its 301 — so routing
  and DNS are fine (the host is IPv4-only, so no Happy Eyeballs story either).
- The certificate chain is genuine — `*.ic.gc.ca` → Entrust → Sectigo → USERTrust, verify
  code 0 — so nothing is intercepting TLS.
- Deterministic, 5 attempts each way, so not rate limiting.
- It depends entirely on the TLS library: **Homebrew curl 8.23 (OpenSSL 4.1.0) fails,
  while `/usr/bin/curl` (Apple, SecureTransport) returns 200, and `openssl s_client` from
  OpenSSL 3.5.9 completes a TLS 1.3 handshake.** Old LibreSSL 3.3.6 also fails.
- The server reads the ClientHello and sends a TCP reset — no ServerHello, no TLS alert.
  That is a front end that cannot parse the hello, not one declining it.
- Comparing the two hellos: OpenSSL 4.1.0's is 1592 bytes against 3.5.9's 1544, and
  advertises three extra groups, two of which (`0x11ee`, `0x0029`) OpenSSL 3.5.9 does not
  even have names for, plus `post_handshake_auth`. ALPN and the `SecP256r1MLKEM768` group
  were each ruled out by adding them to a working 3.5.9 hello.

So: a very new OpenSSL advertising codepoints that ISED's TLS terminator chokes on. If the
download is ever needed on a Mac, `/usr/bin/curl` works.

`MIN_ZIP_BYTES` is therefore **1,500,000, an estimate rather than a measurement**: zipping
the three November 2026 files locally came to 2.3MB, and the floor sits well under that so
a slow-growing or slightly-shrinking archive cannot trip it, while still being orders of
magnitude above any HTML error page. Tighten it once a real archive has been seen on the
server. `check-import-counts CA` (§5.5) is the second line of defence if it is ever too
loose.

The new scripts rely on `set -eo pipefail` alone and carry no explicit `$?` checks. The
sibling FCC scripts check `$?` after each command as well, which with `set -e` never runs,
since the shell has already exited. The duplication was not copied into the new ones; the
existing scripts were left alone.

### 7.2 `scripts/update-ca-data.sh` (implemented)

Same shape and ordering as `update-fcc-data.sh`, including `set -eo pipefail` and the `ERR`
trap, because the same argument applies — the later steps are destructive and must not run
after a failed import:

```
import-ca-hd / import-ca-en / import-ca-am
check-import-counts CA
update-hash
import-fcc-update
import-fcc-new
import-fcc-new-addresses
delete-fcc-inactive CA
delete-fcc-inactive-addresses
delete-fcc-inactive-locations
set-po-box CA
truncate-table hd / en / am
revalidate-cache
```

Plus `scripts/download-and-update-ca.sh` wrapping the two, matching the existing
`download-and-update.sh`.

The `import-fcc-*` command names are reused as-is: they operate on whatever the staging
tables hold. Renaming them to drop `fcc` would be clearer but churns the existing script
and the deployment; worth doing separately if at all.

**Checked mechanically**, since these scripts run unattended and a typo would only surface
in a cron run: every `dist/index.js <command>` in both update scripts resolves to a real
command, and all three commands that now require a country have one in both. Confirmed too
that those three refuse to run without it (`error: missing required argument`), which is
what makes the required argument a guard rather than a formality — the FCC script would
have broken loudly, not silently, had it not been updated alongside.

The whole script has not been run end to end. Its steps have all been run individually
against dev (§3.2, §5.2, §5.3, §6.2), but not in sequence from the script, because it ends
in `revalidate-cache`, which posts to the configured ham-next endpoint.

### 7.3 Mutual exclusion (implemented)

The two runs share three truncating tables. If the CA cron starts while the FCC run is
between its import and its deletes, the FCC deletes see CA data and wipe the US stations —
exactly the failure §5.3 guards against, but arriving by a different route, and the country
argument does not help.

Both `download-and-update.sh` and `download-and-update-ca.sh` source
`scripts/import-lock.sh`, which takes an exclusive `flock` on `logs/import.lock` on fd 9,
following the pattern in `geocode.sh`: held on a file descriptor, so the kernel releases it
when the run exits however it exits, and it cannot go stale. Being sourced rather than run
is what lets the lock outlive the acquiring code and cover the caller's whole run.

Unlike `geocode.sh` the loser **waits** rather than skipping — a skipped weekly import
means a week of stale data, where waiting only delays it. It tries `flock -n` first so the
wait is only announced when it actually happens, then waits up to
`IMPORT_LOCK_WAIT_SECONDS` (default 3600, overridable from the environment) before giving
up non-zero.

Where `flock` is absent the run continues with a warning on stderr rather than failing,
matching `geocode.sh`. **macOS is such a case**, so sourcing the script on the development
Mac prints `flock unavailable, running without a concurrency guard` and carries on. That is
the fallback working, not a fault: macOS has the `flock(2)` syscall but ships no `flock(1)`
command, and util-linux is not installed. The consequence is only that the guard is
inactive locally, where imports are run one at a time by hand anyway.

**The locking itself has been tested.** Since the syscall exists on macOS and only the CLI
wrapper is missing, a stand-in `flock` was put on `PATH` for the test — a few lines calling
`fcntl.flock` on the inherited descriptor — so the kernel lock under test was real. Two
concurrent runs of the real `import-lock.sh`:

- A acquired in 0.1s and held for 4s. B started 1s later, reported
  `Another import holds …/logs/import.lock, waiting up to 10s`, then acquired at 3.1s —
  the moment A released — and continued.
- With B's budget cut to 1s against A's 4s hold, B reported `Gave up waiting … after 1s`
  and exited 1, which `set -e` in the caller turns into a failed run.

That also confirms the part of the idiom that is easy to get wrong: the lock is taken by a
child process on a descriptor the shell opened, and it survives that child exiting, because
the shell still holds the open file description. To exercise it locally without a stand-in,
`brew install util-linux` provides `flock`.

The messages go to stderr rather than through `write-log`, because the wrapper scripts do
not source `setup-node.sh` and so have no node available; cron captures stderr.

**Decided:** the two crons run on different days, which is the primary guard — the lock
should never be contended in normal operation. It stays as a backstop, because the cost of
being wrong is losing every US station, and a run that overruns its day (a slow import, a
retried download, a manual run) is the case nobody plans for.

---

## 8. Decisions

**D1 — Club rows keep the trustee's name.** `first_name`/`last_name` are mapped from the
source `first_name`/`surname` on club rows as well as individual ones, alongside
`entity_name`. This matches FCC club records, which populate both, so a CA club station
shows an organisation and a contact exactly as a US one does. No SQL change: `updateLicenses`
and `importNewLicenses` already copy both columns unconditionally, and `export-csv.ts`
already prefers `organization` over `last_name`. Reflected in §3.

**D2 — `entity_name` joins both club name fields.** `club_name`, then a space and
`club_name_2` when that is non-empty. Reaches 120 characters at most, well inside
`entity_name varchar(200)`, and `club_name_2` is never populated without `club_name` so
there is no orphan case. Reflected in §3.

**D3 — `ham_station.country_code` is added.** `char(2)`, set from `en.country_code`,
backfilled to `'US'` in the same migration. The §5.3 delete keys off it. Reflected in §4.7.

**D4 — the 2,002 rows with a blank province are upstream errors.** A withheld address
blanks the street, city and postal code together; a province on its own missing is not
that, it is bad data in the source file. Nothing to do about it here: they keep whatever
address they have, and will end up not-found, or `no_geocode` by §6.2 where the street is
also blank. No special handling, and no expectation that they ever geocode.

---

## 9. The front end (not part of this change)

Listed so nothing is lost. The expectation that little needs to change looks right — the
list below is short, and the one thing that might have been nasty turns out not to be.

### Confirmed not a problem

**Province codes do not collide with state codes.** Checked against the imported data: the
13 Canadian codes (`AB BC MB NB NL NS NT NU ON PE QC SK YT`) and the 60 US ones
(`AA AE AK AL AP AR AS AZ CA CO … WY`, including the territories and military codes) have
**no value in common**. So anything filtering on `address__administrative_area` stays
unambiguous, and the existing state dropdown only needs the provinces added to it — no
country disambiguation, no compound key.

**Operator class needs nothing.** It is an indicator on the map popup, so the Canadian
values (`A`, `B`, `BH`) sitting alongside the FCC ones (`T`, `G`, `E`, `A`, `N`, `P`) is
fine, `A` appearing in both included. Worth knowing only that `BH` is two characters where
every FCC class is one.

### Needs a change in the front end

- **The postal code form field.** A Canadian postal code is `A1A 1A1` — letters, and a
  space — where the field expects five digits. Also a choice to make: whether the field
  takes a full postal code, or just the FSA (the first three characters, which is the
  rough equivalent of a ZIP prefix for area searching).
- Anywhere "FCC" appears in user-facing copy.

### Settled in *this* repo (§5.7, implemented)

Both of these were listed here as waiting on the front-end decision. That decision is made:
ham-next handles Canadian postal codes and queries on the FSA only.

- **The export is now scoped to one country.** `export_queue` carries `country_code`, the
  form chooses it, and `state = '**'` exports the whole of that country. §5.7.
- **`export_queue.zip` stays `varchar(5)`.** An FSA is three characters, so nothing needed
  widening.
- `export_queue.state varchar(2)` is fine as it is, given no collisions.

Still needed in the front end for this: the country selector on the export form, writing
`export_queue.country_code`.

---

## 10. Change summary

**New files**

- `src/lib/imports/import-ca-hd.ts`, `import-ca-en.ts`, `import-ca-am.ts`,
  `import-ca-helper.ts` — §3.2, **done**
- `scripts/download-ca-data.sh`, `scripts/update-ca-data.sh`,
  `scripts/download-and-update-ca.sh`, `scripts/import-lock.sh` — §7, **done**
  (`download-ca-data.sh` syntax-checked only; see §7.1)

**Modified**

- `src/db/schema.ts` — §4.1, §4.2, §4.3, §4.7, **done**
- `src/lib/imports/import-helper.ts` — §5.1, **done**
- `src/lib/imports/import-en.ts` — set `country_code = 'US'`
- `src/lib/imports/sql-updates.ts` — §5.2, §5.3 and `setPoBox` §6.2, **done**
- `src/lib/constants.ts`, `src/lib/utils.ts` — country codes and `assertCountryCode`,
  **done**
- `src/lib/imports/check-import.ts` — §5.5, **done**
- `src/lib/geocoding/batch-geocode.ts` — §6.1, the retry comparison §6.4 and the batch
  priority §6.5, **done**
- `src/lib/utils.ts` — `stripPoBox` §6.1, `addressesMatch` and `addPostalCodeComma` §6.4,
  **done**
- `src/lib/geocoding/geocodio.ts`, `.env.example` — §6.3, **done**
- `src/index.ts` — §5.6, **done**
- `src/lib/exports/export-csv.ts`, `src/lib/exports/export-queue.ts`, `src/lib/types.ts` —
  the export country filter §5.7, **done**
- `scripts/update-fcc-data.sh` — country arguments, **done**
- `scripts/download-and-update.sh` — shared lock, **done**
- `CLAUDE.md` — the second cron script and the lock, **done**

**Still to do**

- `src/lib/imports/import-en.ts` — set `country_code = 'US'` explicitly (§4.2). The column
  defaults to `'US'`, so this is for clarity, not correctness.
- §6.2's deferred fix for the 384 leading-box addresses.
- Run `download-ca-data.sh` once by hand on the server (§7.1), and tighten
  `MIN_ZIP_BYTES` from the real archive size.
- Apply §4.9 on the server and add `GEOCODIO_URL` to its `.env` (§6.3).
- Add the Canadian cron entry, on a different day from the FCC one (§7.3).
- §9's front-end changes: the postal-code field (done in ham-next), the country selector on
  the export form, and the user-facing "FCC" copy.

**Database**

- The DDL for the schema changes is in §4.9, in three executions, run by hand. There are no drizzle migration
  files in this project. **Needed on any database restored from production**, which has
  not had it yet. **Still to run on the server**, where it is a
  prerequisite for deploying any of this.

**Required before anything else works:** §4.1 (`unique_system_identifier`), §4.2
(`fcc_license_en.country_code`), §4.3 (`ham_station.operator_class`), §4.7
(`ham_station.country_code` plus its `'US'` backfill), §5.3 (scoped delete), §7.3 (lock).
