/*
 * In-memory stand-in for the `runQuery`/`sql` pair of src/db.js, limited to
 * the statements of src/repositories/userRepository.js. Each statement is
 * recognised by its leading tag comment (for example `users:insert`).
 *
 * It mimics what matters for the repository's logic: one row per id, a
 * case-insensitive unique e-mail, compare-and-swap on `revision`, and
 * statements that run one at a time but can interleave between callers.
 * It also checks that every `@parameter` in the SQL text is bound with a type,
 * so a statement that concatenated a value would fail the tests.
 */

const WRITE_TAGS = new Set([
  "users:insert",
  "users:update",
  "users:verify-email",
  "users:delete",
  "users:replace-from-migration",
]);

function duplicateKeyError(number, value) {
  // Like the real driver, the message quotes the duplicate value.
  const error = new Error(`Cannot insert duplicate key. The duplicate key value is (${value}).`);
  error.name = "RequestError";
  error.code = "EREQUEST";
  error.number = number;
  return error;
}

function createFakeUsersDb(options = {}) {
  const rows = new Map();
  const calls = [];
  const state = {
    tableInstalled: options.tableInstalled !== false,
    // async (tag, params) => void, called before a statement is applied.
    beforeStatement: null,
  };

  const sql = {
    MAX: "MAX",
    Bit: "Bit",
    Int: "Int",
    NVarChar: (length) => `NVarChar(${length})`,
    DateTime2: (scale) => `DateTime2(${scale})`,
  };

  function assertParameterized(query, bind) {
    const bound = new Set(bind.map((param) => param.name));
    const used = new Set([...query.matchAll(/@([A-Za-z][A-Za-z0-9]*)/g)].map((m) => m[1]));
    for (const name of used) {
      if (!bound.has(name)) throw new Error(`Fake DB: @${name} is used but not bound`);
    }
    for (const param of bind) {
      if (!used.has(param.name)) throw new Error(`Fake DB: @${param.name} is bound but not used`);
      if (!param.type) throw new Error(`Fake DB: @${param.name} has no SQL type`);
    }
  }

  function findByEmail(email, exceptId) {
    const wanted = String(email).toLowerCase();
    return [...rows.values()].find(
      (row) => row.id !== exceptId && row.email.toLowerCase() === wanted
    );
  }

  function writeColumns(row, params) {
    row.password_hash = params.passwordHash;
    row.first_name = params.firstName;
    row.last_name = params.lastName;
    row.email_verified = params.emailVerified;
    row.verification_token = params.verificationToken;
    row.discount_code = params.discountCode;
    row.discount_used = params.discountUsed;
    row.newsletter_subscribed = params.newsletterSubscribed;
    row.profile_json = params.profileJson;
    row.updated_at = new Date(params.updatedAt);
  }

  function byCreatedAtDesc(a, b) {
    return b.created_at.getTime() - a.created_at.getTime() || (a.id < b.id ? -1 : 1);
  }

  function apply(tag, params) {
    switch (tag) {
      case "users:table-installed":
        return { recordset: [{ object_id: state.tableInstalled ? 1 : null }] };

      case "users:health":
        return {
          recordset: [
            {
              user_count: rows.size,
              latest_updated_at:
                [...rows.values()].map((row) => row.updated_at).sort((a, b) => b - a)[0] || null,
            },
          ],
        };

      case "users:list":
        return { recordset: [...rows.values()].sort(byCreatedAtDesc).map((row) => ({ ...row })) };

      case "users:list-keys":
        return {
          recordset: [...rows.values()].map((row) => ({
            id: row.id,
            email: row.email,
            updated_at: row.updated_at,
            migrated_at: row.migrated_at,
          })),
        };

      case "users:get-by-id": {
        const row = rows.get(params.id);
        return { recordset: row ? [{ ...row }] : [] };
      }

      case "users:get-by-email": {
        const row = findByEmail(params.email);
        return { recordset: row ? [{ ...row }] : [] };
      }

      case "users:get-by-discount-code": {
        const row = [...rows.values()]
          .filter((item) => item.discount_code === params.discountCode && !item.discount_used)
          .sort(byCreatedAtDesc)[0];
        return { recordset: row ? [{ ...row }] : [] };
      }

      case "users:insert": {
        if (rows.has(params.id)) throw duplicateKeyError(2627, params.id);
        if (findByEmail(params.email)) throw duplicateKeyError(2601, params.email);
        const row = {
          id: params.id,
          email: params.email,
          revision: 1,
          created_at: new Date(params.createdAt),
          migrated_at: params.migratedAt ? new Date(params.migratedAt) : null,
        };
        writeColumns(row, params);
        rows.set(row.id, row);
        return { recordset: [{ ...row }], rowsAffected: [1] };
      }

      case "users:update": {
        const row = rows.get(params.id);
        if (!row || row.revision !== params.revision) return { recordset: [], rowsAffected: [0] };
        writeColumns(row, params);
        row.revision += 1;
        return { recordset: [{ ...row }], rowsAffected: [1] };
      }

      case "users:replace-from-migration": {
        const row = rows.get(params.id);
        if (!row) return { recordset: [], rowsAffected: [0] };
        if (findByEmail(params.email, params.id)) throw duplicateKeyError(2601, params.email);
        row.email = params.email;
        row.created_at = new Date(params.createdAt);
        row.migrated_at = new Date(params.migratedAt);
        writeColumns(row, params);
        row.revision += 1;
        return { recordset: [{ ...row }], rowsAffected: [1] };
      }

      case "users:verify-email": {
        const row = [...rows.values()].find(
          (item) => item.verification_token === params.token && !item.email_verified
        );
        if (!row) return { recordset: [], rowsAffected: [0] };
        row.email_verified = true;
        row.verification_token = null;
        row.updated_at = new Date(params.updatedAt);
        row.revision += 1;
        return { recordset: [{ ...row }], rowsAffected: [1] };
      }

      case "users:delete":
        return { recordset: [], rowsAffected: [rows.delete(params.id) ? 1 : 0] };

      default:
        throw new Error(`Fake DB: unknown statement ${tag || "(untagged)"}`);
    }
  }

  async function runQuery(query, bind = []) {
    const tag = /\/\* (users:[a-z-]+) \*\//.exec(query)?.[1];
    assertParameterized(query, bind);
    const params = Object.fromEntries(bind.map((param) => [param.name, param.value]));
    calls.push({ tag, params });

    // A network round trip: lets concurrent callers interleave.
    await new Promise((resolve) => setImmediate(resolve));
    if (state.beforeStatement) await state.beforeStatement(tag, params);

    if (!state.tableInstalled && tag !== "users:table-installed") {
      const error = new Error("Invalid object name 'dbo.Albero_Users'.");
      error.number = 208;
      throw error;
    }

    return apply(tag, params);
  }

  return {
    runQuery,
    sql,
    rows,
    calls,
    state,
    writes: () => calls.filter((call) => WRITE_TAGS.has(call.tag)),
  };
}

module.exports = {
  createFakeUsersDb,
};
