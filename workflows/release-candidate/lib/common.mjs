import { createHash } from "node:crypto";
import canonicalize from "canonicalize";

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

export function sha256Bytes(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function fail(code, message, details = {}) {
  const error = new Error(message);
  error.code = code;
  error.details = details;
  throw error;
}
