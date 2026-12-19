/*
 * Storefront customer accounts: /api/runtime/users
 *
 * Only albero-site calls these routes, with the runtime secret. Responses
 * carry password hashes and verification tokens (the site needs them to check
 * a login), so every response is `Cache-Control: no-store` and nothing here
 * logs a request or response body, an e-mail address, a hash or a token.
 *
 * Lookups by e-mail, welcome code and token are POST with a JSON body so those
 * values never appear in a URL (and therefore in proxy or access logs).
 * "Not found" on a lookup is `200 { user: null }`, never 404: a 404 from this
 * API can then only mean "route missing", which callers must treat as a
 * failure rather than as "no such account".
 */

const BASE_PATH = "/api/runtime/users";

const CLIENT_ERRORS = {
  USER_INVALID: { status: 400, message: "Invalid user data." },
  USER_FIELD_IMMUTABLE: { status: 400, message: "This user field cannot be changed." },
  EMAIL_EXISTS: { status: 409, message: "A user with this email already exists." },
  USER_ID_EXISTS: { status: 409, message: "A user with this id already exists." },
  USER_CONFLICT: { status: 409, message: "The user conflicts with an existing one." },
  USER_REVISION_CONFLICT: { status: 409, message: "User revision conflict." },
};

// SQL Server: "Invalid object name" — the table has not been installed yet.
const SQL_INVALID_OBJECT_NAME = 208;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sendError(res, routeName, error) {
  const known = CLIENT_ERRORS[error?.code];
  if (known) {
    res.status(known.status).json({
      error: known.message,
      code: error.code,
      ...(error.field ? { field: error.field } : {}),
      ...(error.code === "USER_REVISION_CONFLICT"
        ? { currentRevision: error.currentRevision ?? null }
        : {}),
    });
    return;
  }

  if (error?.number === SQL_INVALID_OBJECT_NAME) {
    console.error(`[users] ${routeName}: dbo.Albero_Users is not installed (npm run install-users).`);
    res.status(503).json({
      error: "User storage is not installed.",
      code: "USER_STORAGE_NOT_INSTALLED",
    });
    return;
  }

  // Driver messages can quote the offending value (for example the duplicate
  // key), so only the error's identifiers are logged, never its message.
  console.error(`[users] ${routeName} failed`, {
    name: error?.name,
    code: error?.code,
    number: error?.number,
  });
  res.status(500).json({ error: "User storage error.", code: "USER_STORAGE_ERROR" });
}

function registerUserRoutes(app, { userRepository, requireRuntimeDataAuth }) {
  function route(routeName, handler) {
    return async (req, res) => {
      if (!requireRuntimeDataAuth(req, res)) return;

      try {
        await handler(req, res);
      } catch (error) {
        sendError(res, routeName, error);
      }
    };
  }

  // Before auth, so a 401 is not cacheable either.
  app.use(BASE_PATH, (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  app.get(
    BASE_PATH,
    route("list", async (_req, res) => {
      res.json({ users: await userRepository.listUsers() });
    })
  );

  app.get(
    `${BASE_PATH}/health`,
    route("health", async (_req, res) => {
      res.json({
        status: "ok",
        checkedAt: new Date().toISOString(),
        ...(await userRepository.getUsersHealth()),
      });
    })
  );

  app.post(
    BASE_PATH,
    route("create", async (req, res) => {
      if (!isPlainObject(req.body?.user)) {
        res.status(400).json({ error: "user is required.", code: "USER_INVALID", field: "user" });
        return;
      }

      const user = await userRepository.createUser(req.body.user);
      res.status(201).json({ user });
    })
  );

  app.post(
    `${BASE_PATH}/lookup`,
    route("lookup", async (req, res) => {
      const body = isPlainObject(req.body) ? req.body : {};
      const keys = ["id", "email", "discountCode"].filter(
        (key) => typeof body[key] === "string" && body[key].trim()
      );

      if (keys.length !== 1) {
        res.status(400).json({
          error: "Exactly one of id, email or discountCode is required.",
          code: "USER_LOOKUP_INVALID",
        });
        return;
      }

      const [key] = keys;
      const user =
        key === "id"
          ? await userRepository.getUserById(body.id)
          : key === "email"
            ? await userRepository.getUserByEmail(body.email)
            : await userRepository.getUserByDiscountCode(body.discountCode);

      res.json({ user: user || null });
    })
  );

  app.post(
    `${BASE_PATH}/verify-email`,
    route("verify-email", async (req, res) => {
      const token = typeof req.body?.token === "string" ? req.body.token : "";
      if (!token) {
        res.status(400).json({ error: "token is required.", code: "USER_INVALID", field: "token" });
        return;
      }

      const user = await userRepository.verifyEmailByToken(token);
      res.json({ user: user || null });
    })
  );

  app.patch(
    `${BASE_PATH}/:id`,
    route("update", async (req, res) => {
      if (!isPlainObject(req.body?.changes)) {
        res
          .status(400)
          .json({ error: "changes is required.", code: "USER_INVALID", field: "changes" });
        return;
      }

      const user = await userRepository.updateUser(req.params.id, req.body.changes, {
        expectedRevision: req.body.expectedRevision,
      });
      if (!user) {
        res.status(404).json({ error: "User not found.", code: "USER_NOT_FOUND" });
        return;
      }

      res.json({ user });
    })
  );

  app.delete(
    `${BASE_PATH}/:id`,
    route("delete", async (req, res) => {
      const deleted = await userRepository.deleteUser(req.params.id);
      if (!deleted) {
        res.status(404).json({ error: "User not found.", code: "USER_NOT_FOUND" });
        return;
      }

      res.json({ deleted: true });
    })
  );
}

module.exports = {
  registerUserRoutes,
};
