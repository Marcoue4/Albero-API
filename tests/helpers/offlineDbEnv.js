/*
 * Require this first in unit tests that load src/db.js (directly or through a
 * repository). It points the database settings at a host that cannot exist,
 * overriding any local .env, so a test can never reach a real SQL Server even
 * if a fake is missing somewhere.
 */
process.env.DB_SERVER = "db.invalid";
process.env.DB_PORT = "1433";
process.env.DB_DATABASE = "unit_tests";
process.env.DB_USER = "unit_tests";
process.env.DB_PASSWORD = "unit_tests";
