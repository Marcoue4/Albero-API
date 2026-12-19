/*
 * Decides what the users migration would do, without doing it.
 *
 * Pure: takes the legacy accounts (the parsed users/index.json array) and the
 * keys of the accounts already in SQL, returns the list of writes plus a
 * report made of counts. Nothing here reads or writes any store, and the
 * report never contains an e-mail address, a name, a hash or a token.
 */
const {
  MAX_DISCOUNT_CODE_LENGTH,
  MAX_NAME_LENGTH,
  MAX_PASSWORD_HASH_LENGTH,
  MAX_TOKEN_LENGTH,
  COLUMN_FIELDS,
  isPlainObject,
  isValidEmail,
  isValidId,
  normalizeEmail,
  normalizeNewUser,
  toStorableDate,
} = require("./userRecord");

function isValidDate(value) {
  return typeof value === "string" && toStorableDate(value) !== null;
}

function count(map, key) {
  map[key] = (map[key] || 0) + 1;
}

function optionalText(value, maxLength) {
  if (value === null || value === undefined) return { value: null, repaired: false };
  if (typeof value === "string" && value && value.length <= maxLength) {
    return { value, repaired: false };
  }
  return { value: null, repaired: true };
}

/**
 * Checks one legacy record and fixes what can be fixed without changing its
 * meaning. Identity and credentials (id, e-mail, password hash) are never
 * guessed: a record without them is reported as malformed and left out.
 */
function prepareSourceUser(raw, now) {
  if (!isPlainObject(raw)) return { malformed: "not_an_object" };
  if (!isValidId(raw.id)) return { malformed: "invalid_id" };

  const email = normalizeEmail(raw.email);
  if (!isValidEmail(email)) return { malformed: "invalid_email" };

  if (
    typeof raw.passwordHash !== "string" ||
    !raw.passwordHash ||
    raw.passwordHash.length > MAX_PASSWORD_HASH_LENGTH
  ) {
    return { malformed: "invalid_password_hash" };
  }

  const repairs = [];
  const user = { ...raw, email };
  const emailAlreadyNormalized = raw.email === email;
  if (!emailAlreadyNormalized) repairs.push("emailNormalized");

  for (const field of ["firstName", "lastName"]) {
    if (typeof raw[field] !== "string") {
      user[field] = "";
      repairs.push("nameDefaulted");
    } else if (raw[field].length > MAX_NAME_LENGTH) {
      user[field] = raw[field].slice(0, MAX_NAME_LENGTH);
      repairs.push("nameTruncated");
    }
  }

  // The site reads these by truthiness, so that is how they are carried over.
  for (const field of ["emailVerified", "discountUsed", "newsletterSubscribed"]) {
    if (typeof raw[field] !== "boolean") {
      user[field] = Boolean(raw[field]);
      repairs.push("flagCoerced");
    }
  }

  const token = optionalText(raw.verificationToken, MAX_TOKEN_LENGTH);
  user.verificationToken = token.value;
  if (token.repaired) repairs.push("verificationTokenCleared");

  const discountCode = optionalText(raw.discountCode, MAX_DISCOUNT_CODE_LENGTH);
  user.discountCode = discountCode.value;
  if (discountCode.repaired) repairs.push("discountCodeCleared");

  if (!isValidDate(raw.createdAt)) {
    user.createdAt = isValidDate(raw.updatedAt) ? raw.updatedAt : now.toISOString();
    repairs.push("createdAtDefaulted");
  }
  if (!isValidDate(raw.updatedAt)) {
    user.updatedAt = user.createdAt;
    repairs.push("updatedAtDefaulted");
  }

  delete user.revision;

  try {
    normalizeNewUser(user);
  } catch (error) {
    const field = typeof error?.field === "string" ? error.field : "";
    return {
      malformed: COLUMN_FIELDS.has(field) ? `invalid_${field}` : "invalid_profile_field",
    };
  }

  return { user, repairs, emailAlreadyNormalized };
}

/**
 * @param {unknown[]} sourceUsers  parsed users/index.json
 * @param {{id: string, email: string, updatedAt: string, migratedAt: string|null}[]} existingKeys
 * @param {{force?: boolean, updateNewer?: boolean, now?: Date}} options
 */
function planUserMigration(sourceUsers, existingKeys = [], options = {}) {
  if (!Array.isArray(sourceUsers)) {
    throw new Error("USERS_SOURCE_NOT_AN_ARRAY");
  }

  const now = options.now || new Date();
  const report = {
    found: sourceUsers.length,
    valid: 0,
    malformed: { total: 0, byReason: {} },
    duplicates: { byId: 0, byEmail: 0 },
    repaired: {},
    plan: {
      insert: 0,
      update: 0,
      overwrite: 0,
      skipExisting: 0,
      skipExistingButSourceNewer: 0,
      skipEmailConflict: 0,
    },
    removedFromSource: 0,
  };
  // Ids and positions only, for --show-ids.
  const details = {
    malformed: [],
    duplicateIds: [],
    duplicateEmails: [],
    emailConflicts: [],
    sourceNewer: [],
    removedFromSource: [],
  };

  // 1. Validate and repair each record.
  const prepared = [];
  const sourceIds = new Set();
  sourceUsers.forEach((raw, index) => {
    if (isPlainObject(raw) && typeof raw.id === "string") sourceIds.add(raw.id);

    const result = prepareSourceUser(raw, now);
    if (result.malformed) {
      report.malformed.total += 1;
      count(report.malformed.byReason, result.malformed);
      details.malformed.push({
        index,
        reason: result.malformed,
        id: isPlainObject(raw) && isValidId(raw.id) ? raw.id : null,
      });
      return;
    }
    prepared.push({ ...result, index });
  });

  // 2. Duplicate ids: the first record wins, like the site's lookups.
  const byId = new Map();
  for (const entry of prepared) {
    if (byId.has(entry.user.id)) {
      report.duplicates.byId += 1;
      details.duplicateIds.push({ index: entry.index, id: entry.user.id });
      continue;
    }
    byId.set(entry.user.id, entry);
  }

  // 3. Duplicate e-mails: keep the record that can log in today — the site
  //    matches the stored address exactly against the normalized one, so a
  //    record stored already normalized beats one that was not; otherwise the
  //    first one wins.
  const byEmail = new Map();
  for (const entry of byId.values()) {
    const current = byEmail.get(entry.user.email);
    if (!current) {
      byEmail.set(entry.user.email, entry);
      continue;
    }

    const replace = entry.emailAlreadyNormalized && !current.emailAlreadyNormalized;
    const loser = replace ? current : entry;
    if (replace) byEmail.set(entry.user.email, entry);
    report.duplicates.byEmail += 1;
    details.duplicateEmails.push({ index: loser.index, id: loser.user.id });
  }

  const candidates = [...byEmail.values()].sort((a, b) => a.index - b.index);
  report.valid = candidates.length;
  for (const entry of candidates) {
    for (const repair of entry.repairs) count(report.repaired, repair);
  }

  // 4. Compare with what is already stored.
  const existingById = new Map(existingKeys.map((key) => [key.id, key]));
  const existingByEmail = new Map(
    existingKeys.map((key) => [normalizeEmail(key.email), key])
  );
  const actions = [];

  for (const entry of candidates) {
    const { user, index } = entry;
    const sameId = existingById.get(user.id);
    const sameEmail = existingByEmail.get(user.email);

    // The address belongs to a different account in SQL: never touched here.
    if (sameEmail && sameEmail.id !== user.id) {
      report.plan.skipEmailConflict += 1;
      details.emailConflicts.push({ index, id: user.id });
      continue;
    }

    if (!sameId) {
      report.plan.insert += 1;
      actions.push({ type: "insert", user, index });
      continue;
    }

    if (options.force) {
      report.plan.overwrite += 1;
      actions.push({ type: "overwrite", user, index });
      continue;
    }

    const sourceIsNewer =
      new Date(user.updatedAt).getTime() > new Date(sameId.updatedAt).getTime();
    if (sourceIsNewer && options.updateNewer) {
      report.plan.update += 1;
      actions.push({ type: "update", user, index });
    } else if (sourceIsNewer) {
      report.plan.skipExistingButSourceNewer += 1;
      details.sourceNewer.push({ index, id: user.id });
    } else {
      report.plan.skipExisting += 1;
    }
  }

  // 5. Rows this migration created earlier whose account is no longer in the
  //    source: deleted there in the meantime. Reported, never deleted here.
  for (const key of existingKeys) {
    if (key.migratedAt && !sourceIds.has(key.id)) {
      report.removedFromSource += 1;
      details.removedFromSource.push({ id: key.id });
    }
  }

  return { actions, report, details };
}

module.exports = {
  planUserMigration,
  prepareSourceUser,
};
