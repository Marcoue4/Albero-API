const config = require("./config");
const { closePool } = require("./db");
const { createApp } = require("./app");

const app = createApp();

const server = app.listen(config.port, config.host, () => {
  console.log(`API listening on http://${config.host}:${config.port}`);
});

// The API sits behind a reverse proxy that keeps idle connections open and
// reuses them. Node's default 5 s keep-alive would close a connection just as
// the proxy sends the next request on it, which surfaces as sporadic 502s.
server.keepAliveTimeout = config.keepAliveTimeoutMs;
server.headersTimeout = config.keepAliveTimeoutMs + 1000;

async function shutdown(signal) {
  console.log(`${signal} received, shutting down.`);

  server.close(async () => {
    await closePool();
    process.exit(0);
  });
}

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});
