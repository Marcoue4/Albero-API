const zlib = require("node:zlib");

const DEFAULT_MIN_BYTES = 1024;

/**
 * True when the Accept-Encoding header allows gzip (explicitly or through
 * `*`) with a non-zero quality value.
 */
function acceptsGzip(headerValue) {
  let wildcard = null;

  for (const part of String(headerValue || "").split(",")) {
    const [rawName, ...params] = part.split(";");
    const name = rawName.trim().toLowerCase();

    if (name !== "gzip" && name !== "*") {
      continue;
    }

    let quality = 1;

    for (const param of params) {
      const match = /^\s*q\s*=\s*([0-9.]+)\s*$/i.exec(param);

      if (match) {
        quality = Number(match[1]);
      }
    }

    const allowed = Number.isFinite(quality) && quality > 0;

    if (name === "gzip") {
      return allowed;
    }

    wildcard = allowed;
  }

  return wildcard === true;
}

/**
 * Express middleware that gzips `res.json()` bodies for clients that ask
 * for it. The storefront fetches the catalog server-to-server over the
 * internet, so product list pages (~100 KB of JSON each) shrink roughly
 * tenfold on the wire. Small bodies are sent as they are.
 */
function jsonCompression(options = {}) {
  const minBytes = Number.isFinite(options.minBytes)
    ? options.minBytes
    : DEFAULT_MIN_BYTES;

  return function jsonCompressionMiddleware(req, res, next) {
    res.vary("Accept-Encoding");

    if (req.method === "HEAD" || !acceptsGzip(req.headers["accept-encoding"])) {
      next();
      return;
    }

    const sendJson = res.json.bind(res);

    res.json = function compressedJson(body) {
      let serialized;

      try {
        serialized = JSON.stringify(body);
      } catch {
        return sendJson(body);
      }

      if (
        typeof serialized !== "string" ||
        res.headersSent ||
        res.getHeader("Content-Encoding")
      ) {
        return sendJson(body);
      }

      const payload = Buffer.from(serialized, "utf8");

      if (payload.length < minBytes) {
        return sendJson(body);
      }

      zlib.gzip(payload, { level: 6 }, (error, compressed) => {
        if (res.headersSent) {
          return;
        }

        if (error) {
          sendJson(body);
          return;
        }

        res.set("Content-Type", "application/json; charset=utf-8");
        res.set("Content-Encoding", "gzip");
        res.set("Content-Length", String(compressed.length));
        res.end(compressed);
      });

      return res;
    };

    next();
  };
}

module.exports = {
  acceptsGzip,
  jsonCompression,
};
