const config = require("../config");
const { createRequest, sql } = require("../db");
const { buildStoreLocationPredicateSql } = require("../lib/storeLocationScope");
const { createRefreshingCache } = require("../lib/refreshingCache");

let sqlStockCacheWarningShown = false;

function toVariantStockMap(records) {
  const stockByVariantId = new Map();

  for (const record of records) {
    const variantId = Number(record.VA_ID);
    const quantity = Number(record.qty || 0);
    const current = stockByVariantId.get(variantId) || {
      totalQty: 0,
      sizeQty: {},
    };

    current.totalQty += quantity;

    const sizeLabel = String(record.size_label || "").trim();

    if (sizeLabel && quantity > 0) {
      current.sizeQty[sizeLabel] = (current.sizeQty[sizeLabel] || 0) + quantity;
    }

    stockByVariantId.set(variantId, current);
  }

  return stockByVariantId;
}

function setRequestTimeout(request) {
  request.timeout = config.db.requestTimeoutMs;
  return request;
}

function getRfidStockSelect(activeVariantsSql) {
  const storePredicate = buildStoreLocationPredicateSql(
    "r.NE_DES",
    config.storefrontAllowedStoreNames
  );
  const storeScopeClause = storePredicate ? `\n       AND ${storePredicate}` : "";

  return `
    WITH active_variants AS (
      ${activeVariantsSql}
    ),
    rfid_stock AS (
      SELECT
        av.VA_ID,
        LTRIM(RTRIM(r.TAGLIA)) AS size_label,
        SUM(ISNULL(r.ESI_ETICHETTE, 0)) AS qty
      FROM active_variants av
      INNER JOIN dbo.BARCODE_ESISTENZA_RFID r
        ON LTRIM(RTRIM(r.BRAND)) = av.brand
       AND LTRIM(RTRIM(r.SIGLA_STAGIONE)) = av.season
       AND LTRIM(RTRIM(r.CODICE_MODELLO)) = av.model_code
       AND LTRIM(RTRIM(r.CODICE_VARIANTE)) = av.variant_code
${storeScopeClause}
      GROUP BY av.VA_ID, LTRIM(RTRIM(r.TAGLIA))
      HAVING SUM(ISNULL(r.ESI_ETICHETTE, 0)) > 0
    )
    SELECT
      VA_ID,
      size_label,
      qty,
      TRY_CONVERT(int, size_label) AS size_order
    FROM rfid_stock
    ORDER BY VA_ID, TRY_CONVERT(int, size_label), size_label
  `;
}

function pickVariantStocks(stockByVariantId, variantIds) {
  const picked = new Map();

  for (const variantId of variantIds) {
    picked.set(variantId, stockByVariantId.get(variantId) || {
      totalQty: 0,
      sizeQty: {},
    });
  }

  return picked;
}

function warnSqlStockCacheFallback(error) {
  if (sqlStockCacheWarningShown) {
    return;
  }

  sqlStockCacheWarningShown = true;
  console.warn(
    `SQL stock cache unavailable; falling back to live RFID stock query. ${error.message}`
  );
}

async function loadSqlStockCache() {
  try {
    const result = await createRequest([
      {
        name: "storeScope",
        type: sql.NVarChar(sql.MAX),
        value: config.storefrontAllowedStoreScope,
      },
    ]).then((request) =>
      setRequestTimeout(request).query(`
        SELECT
          VA_ID,
          size_label,
          qty
        FROM dbo.Albero_Stock_Cache
        WHERE qty > 0
          AND (
            (@storeScope IS NULL AND store_scope IS NULL)
            OR store_scope = @storeScope
          )
        ORDER BY VA_ID, TRY_CONVERT(int, size_label), size_label
      `)
    );

    if (!result.recordset.length) {
      throw new Error(
        `dbo.Albero_Stock_Cache has no positive rows for store scope ${config.storefrontAllowedStoreScope || "<all stores>"}`
      );
    }

    return toVariantStockMap(result.recordset);
  } catch (error) {
    if (config.requireSqlStockCache) {
      throw error;
    }

    warnSqlStockCacheFallback(error);
    return null;
  }
}

async function loadLiveRfidStock() {
  const result = await createRequest().then((request) =>
    setRequestTimeout(request).query(
      getRfidStockSelect(`
        SELECT DISTINCT
          VA_ID,
          LTRIM(RTRIM(TI_DES)) AS brand,
          LTRIM(RTRIM(ST_SIGLA)) AS season,
          LTRIM(RTRIM(MD_CODICE)) AS model_code,
          LTRIM(RTRIM(VA_CODICE)) AS variant_code
        FROM dbo.Articoli_Su_Sito_Plus
        WHERE CANCELLATO = 0
      `)
    )
  );

  return toVariantStockMap(result.recordset);
}

async function loadActiveVariantTotals() {
  const sqlStockCache = await loadSqlStockCache();

  if (sqlStockCache) {
    return sqlStockCache;
  }

  return loadLiveRfidStock();
}

// Shared by every request: one reload at a time, and for a short window
// after the TTL the previous stock map is served while the reload runs.
const activeStockCache = createRefreshingCache({
  ttlMs: config.stockCacheTtlMs,
  staleWhileRevalidateMs: config.stockCacheStaleMs,
  staleIfErrorMs: config.cacheStaleIfErrorMs,
  load: loadActiveVariantTotals,
  onRefreshError: (error) => {
    console.error(
      `Stock reload failed; serving the previous stock snapshot. ${error.message}`
    );
  },
});

function getActiveVariantTotals() {
  return activeStockCache.get();
}

async function getVariantStockByIds(variantIds) {
  const uniqueIds = [...new Set((variantIds || []).map(Number).filter(Number.isInteger))];

  if (!uniqueIds.length) {
    return new Map();
  }

  const stockByVariantId = await getActiveVariantTotals();
  return pickVariantStocks(stockByVariantId, uniqueIds);
}

function getStockRuntimeCacheStatus() {
  const status = activeStockCache.status();

  return {
    hasMemoryCache: status.hasValue,
    isRefreshInFlight: status.isRefreshInFlight,
    expiresAt: status.expiresAt ? new Date(status.expiresAt).toISOString() : null,
    ttlMs: status.ttlMs,
    remainingTtlMs: status.remainingTtlMs,
  };
}

module.exports = {
  getActiveVariantTotals,
  getStockRuntimeCacheStatus,
  getVariantStockByIds,
};
