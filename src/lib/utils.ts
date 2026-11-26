import { COUNTRY_CODES } from "./constants.js";
import logger from "./logger.js";

/**
 * Validates a country code coming from the command line.
 *
 * The country decides which half of ham_station a destructive delete applies to, so a
 * typo must stop the run rather than silently match nothing — and the value must never
 * reach the SQL unchecked.
 */
export function assertCountryCode(value: string): string {
  const code = (value ?? "").trim().toUpperCase();

  if (!COUNTRY_CODES.includes(code)) {
    throw new Error(
      `Invalid country '${value}'. Expected one of: ${COUNTRY_CODES.join(", ")}`,
    );
  }

  return code;
}

export function isNumeric(value: string): boolean {
  return !isNaN(Number(value)) && value.trim() !== '';
}

// Environment variables are always strings, so a plain truthiness check treats
// "false" and "0" as enabled. Only explicit affirmative values count.
export function isEnvEnabled(name: string): boolean {
  const value = (process.env[name] ?? "").trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

// Write a log message for testing New Relic.
export function writeLog(message: string, level: string) {
  logger.log(level, message);
}

// True when two addresses differ only in ways no geocoder can act on: letter case,
// punctuation, and how much whitespace sits between tokens.
//
// This exists because of a systematic mismatch, not a cosmetic nicety. We build
// "207 Cresthaven Drive, HALIFAX, NS, B3M 4B5, Canada" with a comma before the postal
// code; Google's formatted_address never has one ("... Halifax, NS B3M 4B5, Canada").
// A raw string comparison therefore reports *every* Google-cleaned address as different
// and retries all of them at Geocodio, spending lookups to re-ask about a comma.
//
// Punctuation becomes a space rather than being deleted, so "NS,B3M" and "NS B3M" still
// agree once the runs of whitespace are collapsed.
export function addressesMatch(a: string, b: string): boolean {
  return normaliseForCompare(a) === normaliseForCompare(b);
}

function normaliseForCompare(address: string): string {
  return address
    .toLowerCase()
    .replace(/[.,]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Put a comma between the administrative area and the postal code, so an address coming
// back from Google matches the format we send to Geocodio everywhere else.
//
// Google's formatted_address runs the two together — "Halifax, NS B3M 4B5, Canada" — and
// that is the one shape the hand testing found Geocodio handles least well for Canada,
// where the postal code contains a space of its own. Without this, a retry would be sent
// in a worse format than the original attempt.
//
// Works on the last two comma-separated segments, so it is indifferent to how many parts
// precede them. Anything that does not look like "<area> <postal>, <country>" is returned
// untouched rather than guessed at.
export function addPostalCodeComma(address: string): string {
  const parts = address.split(",").map((part) => part.trim());

  if (parts.length < 2) {
    return address;
  }

  // The segment before the country, e.g. "NS B3M 4B5" or "NH 03086".
  const index = parts.length - 2;

  // Canadian "A1A 1A1" / "A1A1A1", or US "12345" / "12345-6789".
  const match = parts[index].match(
    /^(.*\S)\s+([A-Za-z]\d[A-Za-z]\s?\d[A-Za-z]\d|\d{5}(?:-\d{4})?)$/,
  );

  if (!match) {
    return address;
  }

  parts.splice(index, 1, match[1], match[2]);

  return parts.join(", ");
}

export function stripPoBox(street: string): string {
  // Some addresses are like 123 ABC St, PO Box 100. Remove the PO Box.
  //
  // The French forms are here for the Canadian data: "123 Rue X, C.P. 75". They cannot
  // affect US addresses, which never carry them, so the English alternatives are left
  // exactly as they were — broadening those to catch "P O BOX" and "P.O.BOX" would change
  // the string sent for existing US rows, and so possibly their coordinates. That is a
  // separate decision, not a side effect of adding Canada.
  const match = street.match(
    /,\s*?(((po)|(p\.o\.))\s+?box\s|(c\.?\s*p\.?\s*\d)|((case|bo[iî]te)\s+postale)).*$/i,
  );

  return match ? street.replace(match[0], '').trim() : street;
}
