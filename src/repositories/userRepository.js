const db = require("../db");

/*
 * Storefront customer accounts in dbo.Albero_Users (see sql/albero-users.sql).
 *
 * One row per account. Every mutation is a single, parameterized statement on
 * one row; there is no read-everything/write-everything path.
 *
 * Concurrency: each row carries an integer `revision`. Updates are
 * compare-and-swap (`... WHERE id = @id AND revision = @revision`), so two
 * writers can never silently overwrite each other:
 *   - with `expectedRevision` the caller gets USER_REVISION_CONFLICT and
 *     re-applies its change on a fresh copy;
 *   - without it the change is re-applied here on the latest row, which is
 *     safe because a change only names the fields it sets.
 *
 * Error messages never contain account data: errors carry a `code` only.
 */

const {
  MAX_DISCOUNT_CODE_LENGTH,
  MAX_EMAIL_LENGTH,
  MAX_ID_LENGTH,
  MAX_NAME_LENGTH,
  MAX_PASSWORD_HASH_LENGTH,
  MAX_TOKEN_LENGTH,
  applyChanges,
  isValidId,
  normalizeChanges,
  normalizeEmail,
  normalizeNewUser,
  parseDate,
  parseExpectedRevision,
  parseProfile,
  recordToUser,
  userError,
} = require("../lib/userRecord");

const MAX_UPDATE_ATTEMPTS = 5;

const USER_COLUMN_NAMES = [
  "id",
  "email",
  "password_hash",
  "first_name",
  "last_name",
  "email_verified",
  "verification_token",
  "discount_code",
  "discount_used",
  "newsletter_subscribed",
  "profile_json",
  "revision",
  "created_at",
  "updated_at",
];
const USER_COLUMNS = USER_COLUMN_NAMES.join(", ");
const OUTPUT_COLUMNS = USER_COLUMN_NAMES.map((name) => `inserted.${name}`).join(", ");

function rowToRecord(row) {
  return {
    id: row.id,
    email: row.email,
    passwordHash: row.password_hash,
    firstName: row.first_name,
    lastName: row.last_name,
    emailVerified: Boolean(row.email_verified),
    verificationToken: row.verification_token ?? null,
    discountCode: row.discount_code ?? null,
    discountUsed: Boolean(row.discount_used),
    newsletterSubscribed: Boolean(row.newsletter_subscribed),
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
    revision: Number(row.revision),
    profile: parseProfile(row.profile_json),
  };
}

function rowToUser(row) {
  return row ? recordToUser(rowToRecord(row)) : null;
}

function isUniqueViolation(error) {
  return error?.number === 2601 || error?.number === 2627;
}

function createUserRepository(deps = {}) {
  const runQuery = deps.runQuery || db.runQuery;
  const sql = deps.sql || db.sql;
  const now = deps.now || (() => new Date());

  function writeBinds(record) {
    return [
      { name: "passwordHash", type: sql.NVarChar(MAX_PASSWORD_HASH_LENGTH), value: record.passwordHash },
      { name: "firstName", type: sql.NVarChar(MAX_NAME_LENGTH), value: record.firstName },
      { name: "lastName", type: sql.NVarChar(MAX_NAME_LENGTH), value: record.lastName },
      { name: "emailVerified", type: sql.Bit, value: record.emailVerified },
      { name: "verificationToken", type: sql.NVarChar(MAX_TOKEN_LENGTH), value: record.verificationToken },
      { name: "discountCode", type: sql.NVarChar(MAX_DISCOUNT_CODE_LENGTH), value: record.discountCode },
      { name: "discountUsed", type: sql.Bit, value: record.discountUsed },
      { name: "newsletterSubscribed", type: sql.Bit, value: record.newsletterSubscribed },
      { name: "profileJson", type: sql.NVarChar(sql.MAX), value: record.profileJson },
      { name: "updatedAt", type: sql.DateTime2(3), value: record.updatedAt },
    ];
  }

  function idBind(id) {
    return { name: "id", type: sql.NVarChar(MAX_ID_LENGTH), value: id };
  }

  function emailBind(email) {
    return { name: "email", type: sql.NVarChar(MAX_EMAIL_LENGTH), value: email };
  }

  async function readRecordById(id) {
    if (!isValidId(id)) return null;
    const result = await runQuery(
      `/* users:get-by-id */
      SELECT ${USER_COLUMNS}
      FROM dbo.Albero_Users
      WHERE id = @id`,
      [idBind(id)]
    );
    return result.recordset[0] ? rowToRecord(result.recordset[0]) : null;
  }

  async function listUsers() {
    const result = await runQuery(
      `/* users:list */
      SELECT ${USER_COLUMNS}
      FROM dbo.Albero_Users
      ORDER BY created_at DESC, id ASC`
    );
    return result.recordset.map(rowToUser);
  }

  async function getUserById(id) {
    const record = await readRecordById(id);
    return record ? recordToUser(record) : null;
  }

  async function getUserByEmail(email) {
    const normalized = normalizeEmail(email);
    if (!normalized || normalized.length > MAX_EMAIL_LENGTH) return null;
    const result = await runQuery(
      `/* users:get-by-email */
      SELECT ${USER_COLUMNS}
      FROM dbo.Albero_Users
      WHERE email = @email`,
      [emailBind(normalized)]
    );
    return rowToUser(result.recordset[0]);
  }

  /** The account holding an unused welcome code, newest first. */
  async function getUserByDiscountCode(code) {
    const normalized = typeof code === "string" ? code.trim() : "";
    if (!normalized || normalized.length > MAX_DISCOUNT_CODE_LENGTH) return null;
    const result = await runQuery(
      `/* users:get-by-discount-code */
      SELECT TOP (1) ${USER_COLUMNS}
      FROM dbo.Albero_Users
      WHERE discount_code = @discountCode AND discount_used = 0
      ORDER BY created_at DESC, id ASC`,
      [{ name: "discountCode", type: sql.NVarChar(MAX_DISCOUNT_CODE_LENGTH), value: normalized }]
    );
    return rowToUser(result.recordset[0]);
  }

  async function classifyUniqueViolation(record) {
    // Decided by looking the keys up, not by parsing the driver message
    // (which is localized and contains the duplicate value).
    if (await getUserByEmail(record.email)) return userError("EMAIL_EXISTS", 409);
    if (await readRecordById(record.id)) return userError("USER_ID_EXISTS", 409);
    return userError("USER_CONFLICT", 409);
  }

  /**
   * Inserts one account. The unique index on e-mail is the uniqueness check:
   * a duplicate fails here atomically, there is no separate "does it exist"
   * step that could be raced or skipped.
   */
  async function createUser(input, options = {}) {
    const record = normalizeNewUser(input);
    const migratedAt = options.migratedAt ? parseDate(options.migratedAt, "migratedAt") : null;

    try {
      const result = await runQuery(
        `/* users:insert */
        INSERT INTO dbo.Albero_Users (
          id, email, password_hash, first_name, last_name, email_verified,
          verification_token, discount_code, discount_used, newsletter_subscribed,
          profile_json, revision, created_at, updated_at, migrated_at
        )
        OUTPUT ${OUTPUT_COLUMNS}
        VALUES (
          @id, @email, @passwordHash, @firstName, @lastName, @emailVerified,
          @verificationToken, @discountCode, @discountUsed, @newsletterSubscribed,
          @profileJson, 1, @createdAt, @updatedAt, @migratedAt
        )`,
        [
          idBind(record.id),
          emailBind(record.email),
          ...writeBinds(record),
          { name: "createdAt", type: sql.DateTime2(3), value: record.createdAt },
          { name: "migratedAt", type: sql.DateTime2(3), value: migratedAt },
        ]
      );
      return rowToUser(result.recordset[0]);
    } catch (error) {
      if (isUniqueViolation(error)) throw await classifyUniqueViolation(record);
      throw error;
    }
  }

  /**
   * Applies a partial change to one account. Returns the updated account, or
   * null when it does not exist.
   */
  async function updateUser(id, changes, options = {}) {
    const expectedRevision = parseExpectedRevision(options.expectedRevision);
    const normalized = normalizeChanges(changes);

    for (let attempt = 0; attempt < MAX_UPDATE_ATTEMPTS; attempt += 1) {
      const current = await readRecordById(id);
      if (!current) return null;

      if (expectedRevision !== null && current.revision !== expectedRevision) {
        throw userError("USER_REVISION_CONFLICT", 409, { currentRevision: current.revision });
      }
      if (!normalized) return recordToUser(current);

      const next = applyChanges(current, normalized, now());
      const result = await runQuery(
        `/* users:update */
        UPDATE dbo.Albero_Users
        SET
          password_hash = @passwordHash,
          first_name = @firstName,
          last_name = @lastName,
          email_verified = @emailVerified,
          verification_token = @verificationToken,
          discount_code = @discountCode,
          discount_used = @discountUsed,
          newsletter_subscribed = @newsletterSubscribed,
          profile_json = @profileJson,
          updated_at = @updatedAt,
          revision = revision + 1
        OUTPUT ${OUTPUT_COLUMNS}
        WHERE id = @id AND revision = @revision`,
        [
          idBind(current.id),
          { name: "revision", type: sql.Int, value: current.revision },
          ...writeBinds(next),
        ]
      );

      if (result.recordset[0]) return rowToUser(result.recordset[0]);
      // Nothing matched: the row changed (or was deleted) after it was read.
      // With an expected revision the next pass reports the conflict; without
      // one the change is re-applied on the fresh row.
    }

    throw userError("USER_REVISION_CONFLICT", 409, { currentRevision: null });
  }

  /**
   * Marks the address as verified and clears the token in one statement, so a
   * token can be used exactly once even if the link is opened twice at once.
   */
  async function verifyEmailByToken(token) {
    if (typeof token !== "string" || !token || token.length > MAX_TOKEN_LENGTH) return null;
    const result = await runQuery(
      `/* users:verify-email */
      UPDATE TOP (1) dbo.Albero_Users
      SET
        email_verified = 1,
        verification_token = NULL,
        updated_at = @updatedAt,
        revision = revision + 1
      OUTPUT ${OUTPUT_COLUMNS}
      WHERE verification_token = @token AND email_verified = 0`,
      [
        { name: "token", type: sql.NVarChar(MAX_TOKEN_LENGTH), value: token },
        { name: "updatedAt", type: sql.DateTime2(3), value: now() },
      ]
    );
    return rowToUser(result.recordset[0]);
  }

  async function deleteUser(id) {
    if (!isValidId(id)) return false;
    const result = await runQuery(
      `/* users:delete */
      DELETE FROM dbo.Albero_Users
      WHERE id = @id`,
      [idBind(id)]
    );
    return Boolean(result.rowsAffected?.[0]);
  }

  async function isUsersTableInstalled() {
    const result = await runQuery(
      `/* users:table-installed */
      SELECT OBJECT_ID(N'dbo.Albero_Users', N'U') AS object_id`
    );
    return result.recordset[0]?.object_id != null;
  }

  /** Counts only: safe to show in a health check. */
  async function getUsersHealth() {
    if (!(await isUsersTableInstalled())) {
      return { storage: "sql-server", installed: false, userCount: 0, latestUpdatedAt: null };
    }
    const result = await runQuery(
      `/* users:health */
      SELECT COUNT(*) AS user_count, MAX(updated_at) AS latest_updated_at
      FROM dbo.Albero_Users`
    );
    const row = result.recordset[0] || {};
    return {
      storage: "sql-server",
      installed: true,
      userCount: Number(row.user_count || 0),
      latestUpdatedAt: row.latest_updated_at
        ? new Date(row.latest_updated_at).toISOString()
        : null,
    };
  }

  /* ─── Migration helpers (scripts/migrate-users-from-blob.js) ─── */

  /** Keys of every stored account, without any secret. */
  async function listUserKeys() {
    const result = await runQuery(
      `/* users:list-keys */
      SELECT id, email, updated_at, migrated_at
      FROM dbo.Albero_Users`
    );
    return result.recordset.map((row) => ({
      id: row.id,
      email: row.email,
      updatedAt: new Date(row.updated_at).toISOString(),
      migratedAt: row.migrated_at ? new Date(row.migrated_at).toISOString() : null,
    }));
  }

  /**
   * Replaces an existing row with a copy from the legacy store, keeping its id.
   * Used only by the migration (`--update-newer`, `--force`). Returns null when
   * the id does not exist.
   */
  async function replaceUserFromMigration(input, options = {}) {
    const record = normalizeNewUser(input);
    const migratedAt = parseDate(options.migratedAt || now(), "migratedAt");

    try {
      const result = await runQuery(
        `/* users:replace-from-migration */
        UPDATE dbo.Albero_Users
        SET
          email = @email,
          password_hash = @passwordHash,
          first_name = @firstName,
          last_name = @lastName,
          email_verified = @emailVerified,
          verification_token = @verificationToken,
          discount_code = @discountCode,
          discount_used = @discountUsed,
          newsletter_subscribed = @newsletterSubscribed,
          profile_json = @profileJson,
          created_at = @createdAt,
          updated_at = @updatedAt,
          migrated_at = @migratedAt,
          revision = revision + 1
        OUTPUT ${OUTPUT_COLUMNS}
        WHERE id = @id`,
        [
          idBind(record.id),
          emailBind(record.email),
          ...writeBinds(record),
          { name: "createdAt", type: sql.DateTime2(3), value: record.createdAt },
          { name: "migratedAt", type: sql.DateTime2(3), value: migratedAt },
        ]
      );
      return rowToUser(result.recordset[0]);
    } catch (error) {
      if (isUniqueViolation(error)) throw userError("EMAIL_EXISTS", 409);
      throw error;
    }
  }

  return {
    createUser,
    deleteUser,
    getUserByDiscountCode,
    getUserByEmail,
    getUserById,
    getUsersHealth,
    isUsersTableInstalled,
    listUserKeys,
    listUsers,
    replaceUserFromMigration,
    updateUser,
    verifyEmailByToken,
  };
}

module.exports = {
  ...createUserRepository(),
  createUserRepository,
};
