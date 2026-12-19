/*
 * Pure validation and mapping for storefront customer accounts.
 * No database access: used by the repository, the migration planner and tests.
 *
 * An account, as the site sends and receives it, is one flat JSON object.
 * A fixed set of its fields is stored in real columns; every other field is
 * kept as-is in the JSON profile, so the site can add fields without a schema
 * change.
 *
 * Errors carry a `code` (and the name of the offending field), never a value.
 */

const MAX_ID_LENGTH = 80;
const MAX_EMAIL_LENGTH = 320;
const MAX_PASSWORD_HASH_LENGTH = 512;
const MAX_NAME_LENGTH = 200;
const MAX_TOKEN_LENGTH = 200;
const MAX_DISCOUNT_CODE_LENGTH = 80;
const MAX_PROFILE_JSON_LENGTH = 200000;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ID_PATTERN = /^[^\s/\\?#%]+$/;
const PROFILE_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

// Fields stored in their own column. Everything else goes to profile_json.
const COLUMN_FIELDS = new Set([
  "id",
  "email",
  "passwordHash",
  "firstName",
  "lastName",
  "emailVerified",
  "verificationToken",
  "discountCode",
  "discountUsed",
  "newsletterSubscribed",
  "createdAt",
  "updatedAt",
]);
// Never part of a stored profile: `revision` is owned by the database.
const RESERVED_FIELDS = new Set(["revision", "migratedAt", "__proto__", "constructor", "prototype"]);
const IMMUTABLE_FIELDS = new Set(["id", "email", "createdAt", "revision"]);

function userError(code, statusCode, extra = {}) {
  const error = new Error(code);
  error.code = code;
  error.statusCode = statusCode;
  return Object.assign(error, extra);
}

function invalid(field) {
  return userError("USER_INVALID", 400, { field });
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function isValidEmail(value) {
  return (
    typeof value === "string" &&
    value.length <= MAX_EMAIL_LENGTH &&
    EMAIL_PATTERN.test(value)
  );
}

function isValidId(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_ID_LENGTH &&
    ID_PATTERN.test(value)
  );
}

/** A real date that SQL Server's datetime2 can hold (years 1 to 9999). */
function toStorableDate(value) {
  const date = value instanceof Date ? value : new Date(typeof value === "string" ? value : NaN);
  if (Number.isNaN(date.getTime())) return null;
  const year = date.getUTCFullYear();
  return year >= 1 && year <= 9999 ? date : null;
}

function parseDate(value, field) {
  const date = toStorableDate(value);
  if (!date) throw invalid(field);
  return date;
}

const fieldValidators = {
  passwordHash(value) {
    if (typeof value !== "string" || !value || value.length > MAX_PASSWORD_HASH_LENGTH) {
      throw invalid("passwordHash");
    }
    return value;
  },
  firstName(value) {
    if (typeof value !== "string" || value.length > MAX_NAME_LENGTH) throw invalid("firstName");
    return value;
  },
  lastName(value) {
    if (typeof value !== "string" || value.length > MAX_NAME_LENGTH) throw invalid("lastName");
    return value;
  },
  emailVerified(value) {
    if (typeof value !== "boolean") throw invalid("emailVerified");
    return value;
  },
  verificationToken(value) {
    if (value === null) return null;
    if (typeof value !== "string" || !value || value.length > MAX_TOKEN_LENGTH) {
      throw invalid("verificationToken");
    }
    return value;
  },
  discountCode(value) {
    if (value === null) return null;
    if (typeof value !== "string" || !value || value.length > MAX_DISCOUNT_CODE_LENGTH) {
      throw invalid("discountCode");
    }
    return value;
  },
  discountUsed(value) {
    if (typeof value !== "boolean") throw invalid("discountUsed");
    return value;
  },
  newsletterSubscribed(value) {
    if (typeof value !== "boolean") throw invalid("newsletterSubscribed");
    return value;
  },
  updatedAt(value) {
    return parseDate(value, "updatedAt");
  },
};

function assertProfileKey(key) {
  if (RESERVED_FIELDS.has(key) || !PROFILE_KEY_PATTERN.test(key)) throw invalid(key);
}

function serializeProfile(profile) {
  let json;
  try {
    json = JSON.stringify(profile);
  } catch {
    throw invalid("profile");
  }
  if (typeof json !== "string" || json.length > MAX_PROFILE_JSON_LENGTH) throw invalid("profile");
  return json;
}

function parseProfile(value) {
  if (typeof value !== "string" || !value) return {};
  try {
    const parsed = JSON.parse(value);
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Splits a full account object, as the site builds it, into column values and
 * the JSON profile. Throws USER_INVALID (with the field name, never the value).
 */
function normalizeNewUser(input) {
  if (!isPlainObject(input)) throw invalid("user");
  if (!isValidId(input.id)) throw invalid("id");

  const email = normalizeEmail(input.email);
  if (!isValidEmail(email)) throw invalid("email");

  const createdAt = parseDate(input.createdAt, "createdAt");
  const record = {
    id: input.id,
    email,
    passwordHash: fieldValidators.passwordHash(input.passwordHash),
    firstName: fieldValidators.firstName(input.firstName ?? ""),
    lastName: fieldValidators.lastName(input.lastName ?? ""),
    emailVerified: fieldValidators.emailVerified(input.emailVerified ?? false),
    verificationToken: fieldValidators.verificationToken(input.verificationToken ?? null),
    discountCode: fieldValidators.discountCode(input.discountCode ?? null),
    discountUsed: fieldValidators.discountUsed(input.discountUsed ?? false),
    newsletterSubscribed: fieldValidators.newsletterSubscribed(
      input.newsletterSubscribed ?? false
    ),
    createdAt,
    updatedAt:
      input.updatedAt === undefined || input.updatedAt === null
        ? createdAt
        : fieldValidators.updatedAt(input.updatedAt),
    profile: {},
  };

  for (const [key, value] of Object.entries(input)) {
    if (COLUMN_FIELDS.has(key) || key === "revision") continue;
    if (value === undefined) continue;
    assertProfileKey(key);
    record.profile[key] = value;
  }

  record.profileJson = serializeProfile(record.profile);
  return record;
}

function recordToUser(record) {
  return {
    // Profile first: a column always wins over a stray profile key.
    ...record.profile,
    id: record.id,
    email: record.email,
    passwordHash: record.passwordHash,
    firstName: record.firstName,
    lastName: record.lastName,
    newsletterSubscribed: record.newsletterSubscribed,
    discountCode: record.discountCode,
    discountUsed: record.discountUsed,
    emailVerified: record.emailVerified,
    verificationToken: record.verificationToken,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
    revision: record.revision,
  };
}

/** Validates a partial change. Returns the normalized change, or null when empty. */
function normalizeChanges(changes) {
  if (!isPlainObject(changes)) throw invalid("changes");

  const normalized = { columns: {}, profile: {}, hasChanges: false };
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) continue;
    if (IMMUTABLE_FIELDS.has(key)) {
      throw userError("USER_FIELD_IMMUTABLE", 400, { field: key });
    }

    if (COLUMN_FIELDS.has(key)) {
      normalized.columns[key] = fieldValidators[key](value);
    } else {
      assertProfileKey(key);
      normalized.profile[key] = value;
    }
    normalized.hasChanges = true;
  }

  return normalized.hasChanges ? normalized : null;
}

function applyChanges(record, changes, now) {
  const next = {
    ...record,
    ...changes.columns,
    profile: { ...record.profile, ...changes.profile },
  };
  if (!changes.columns.updatedAt) next.updatedAt = now;
  next.profileJson = serializeProfile(next.profile);
  return next;
}

function parseExpectedRevision(value) {
  if (value === undefined || value === null) return null;
  if (!Number.isInteger(value) || value < 1) throw invalid("expectedRevision");
  return value;
}

module.exports = {
  COLUMN_FIELDS,
  MAX_DISCOUNT_CODE_LENGTH,
  MAX_EMAIL_LENGTH,
  MAX_ID_LENGTH,
  MAX_NAME_LENGTH,
  MAX_PASSWORD_HASH_LENGTH,
  MAX_TOKEN_LENGTH,
  applyChanges,
  isPlainObject,
  isValidEmail,
  isValidId,
  normalizeChanges,
  normalizeEmail,
  normalizeNewUser,
  parseDate,
  parseExpectedRevision,
  parseProfile,
  recordToUser,
  toStorableDate,
  userError,
};
