import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import canonicalize from "canonicalize";

export const sha256Bytes = (value) =>
  createHash("sha256").update(value).digest("hex");

export async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export function normalizeStrings(value) {
  if (typeof value === "string") return value.normalize("NFC");
  if (Array.isArray(value)) return value.map(normalizeStrings);
  if (value && typeof value === "object") {
    if (typeof value.toJSON === "function")
      return normalizeStrings(value.toJSON());
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key.normalize("NFC"),
        normalizeStrings(item),
      ]),
    );
  }
  return value;
}

export function canonicalJson(value) {
  return `${canonicalize(normalizeStrings(value))}\n`;
}

export function hashJson(value) {
  return sha256Bytes(Buffer.from(canonicalize(normalizeStrings(value))));
}

export function nearlyEqual(left, right) {
  const tolerance = 1e-12 * Math.max(Math.abs(left), Math.abs(right), 1);
  return Math.abs(left - right) <= tolerance;
}

export function fail(code, message, details = {}) {
  const error = new Error(message);
  error.code = code;
  error.details = details;
  throw error;
}
