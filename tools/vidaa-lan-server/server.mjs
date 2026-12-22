// Zero-dependency local LAN server for VIDAA OS TVs (designed for Termux on Fire TV Stick).
// Serves dist/vidaa + dynamic /nuvio.env.js + 64 MB 3-connection RAM buffer (/buf)
// + CORS-clean HLS playlist/segment prefetch proxy (/hls, /seg, /key, /sub).
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  createParallelBufferManager,
  openUpstreamRequest,
  readMemAvailableMb
} from "./parallelBuffer.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LAN_TOKEN = "lan-local";
const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024;
const MAX_KEY_BYTES = 64 * 1024;
const MAX_SUB_BYTES = 5 * 1024 * 1024;
const MAX_SEG_BYTES = 20 * 1024 * 1024;
const MAX_HLS_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_CACHED_PLAYLISTS = 8;
const ALLOWED_FORWARD_HEADERS = new Set([
  "referer",
  "origin",
  "user-agent",
  "authorization",
  "cookie",
  "accept",
  "accept-language"
]);

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8"
};

function buildCorsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Range, X-Proxy-Token, Accept, Content-Type",
    "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, Content-Type",
    "Access-Control-Allow-Private-Network": "true"
  };
}

function decodeBase64UrlHeaders(encoded) {
  const raw = String(encoded || "").trim();
  if (!raw || raw.length > 4096) return {};
  try {
    const padded =
      raw.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (raw.length % 4)) % 4);
    const json = Buffer.from(padded, "base64").toString("utf8");
    const parsed = JSON.parse(json);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out = {};
    for (const [k, v] of Object.entries(parsed)) {
      const name = String(k || "").trim();
      const lower = name.toLowerCase();
      const val = String(v ?? "").trim();
      if (!name || !val || /[\r\n]/.test(name) || /[\r\n]/.test(val)) continue;
      if (ALLOWED_FORWARD_HEADERS.has(lower) || lower.startsWith("x-")) {
        out[name] = val;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function validateTargetUrl(rawUrl) {
  const value = String(rawUrl || "").trim();
  if (!value || value.length > 4096) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function isLikelyHlsUrlOrType(url = "", contentType = "") {
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("mpegurl") || ct.includes("vnd.apple.mpegurl")) return true;
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    return pathname.endsWith(".m3u8") || pathname.endsWith(".m3u");
  } catch {
    return /\.m3u8(?:$|\?)/i.test(String(url || ""));
  }
}

function resolveAbsoluteUri(uri, baseUrl) {
  try {
    return new URL(uri, baseUrl).toString();
  } catch {
    return uri;
  }
}

function readStreamBounded(response, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    response.on("data", (chunk) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        response.destroy(new Error("payload_too_large"));
        return;
      }
      chunks.push(chunk);
    });
    response.on("end", () => {
      resolve(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total));
    });
    response.on("error", reject);
  });
}

function buildEndpointUrl(proxyOrigin, endpoint, targetUrl, encodedHeaders = "", extra = {}) {
  const url = new URL(endpoint, proxyOrigin);
  url.searchParams.set("t", LAN_TOKEN);
  url.searchParams.set("u", targetUrl);
  if (encodedHeaders) url.searchParams.set("h", encodedHeaders);
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && v !== null && v !== "") {
      url.searchParams.set(k, String(v));
    }
  }
  return url.toString();
}

export function createLanServer({
  staticDir = path.join(__dirname, "public"),
  port = Number(process.env.PORT || 8787),
  host = process.env.HOST || "0.0.0.0",
  maxBufferBytes = 64 * 1024 * 1024,
  blockBytes = 2 * 1024 * 1024,
  parallelConnections = 3,
  hlsCacheMaxBytes = MAX_HLS_CACHE_BYTES
} = {}) {
  const resolvedStaticDir = path.resolve(staticDir);
  const bufferManager = createParallelBufferManager({
    maxBufferBytes,
    blockBytes,
    parallelConnections
  });

  // In-memory LRU cache for HLS media segments + ordered playlist segment lists.
  const segCache = new Map();
  const segInFlight = new Map();
  const playlistSegments = new Map();
  let segCacheBytes = 0;

  function cacheSegment(url, entry) {
    if (entry.data.byteLength > hlsCacheMaxBytes) return;
    if (segCache.has(url)) {
      segCacheBytes -= segCache.get(url).data.byteLength;
      segCache.delete(url);
    }
    while (segCacheBytes + entry.data.byteLength > hlsCacheMaxBytes && segCache.size > 0) {
      const oldestKey = segCache.keys().next().value;
      segCacheBytes -= segCache.get(oldestKey).data.byteLength;
      segCache.delete(oldestKey);
    }
    segCache.set(url, entry);
    segCacheBytes += entry.data.byteLength;
  }

  function getCachedSegment(url) {
    const entry = segCache.get(url);
    if (!entry) return null;
    // Refresh LRU position.
    segCache.delete(url);
    segCache.set(url, entry);
    return entry;
  }

  function recordPlaylistSegments(playlistKey, list) {
    if (playlistSegments.has(playlistKey)) {
      playlistSegments.delete(playlistKey);
    }
    while (playlistSegments.size >= MAX_CACHED_PLAYLISTS) {
      const oldest = playlistSegments.keys().next().value;
      playlistSegments.delete(oldest);
    }
    playlistSegments.set(playlistKey, list);
  }

  function detectSegmentContentType(buffer, upstreamContentType = "") {
    if (buffer.byteLength >= 1 && buffer[0] === 0x47) {
      return "video/mp2t";
    }
    if (buffer.byteLength >= 8 && buffer.subarray(4, 8).toString("ascii") === "ftyp") {
      return "video/mp4";
    }
    return upstreamContentType || "application/octet-stream";
  }

  async function fetchSegmentCached(targetUrl, headers) {
    const cached = getCachedSegment(targetUrl);
    if (cached) return cached;
    const pending = segInFlight.get(targetUrl);
    if (pending) return pending;

    const promise = (async () => {
      const { response } = await openUpstreamRequest(targetUrl, headers);
      const status = Number(response.statusCode || 0);
      if (status < 200 || status >= 300) {
        response.resume();
        const err = new Error(`upstream_status_${status}`);
        err.statusCode = status;
        throw err;
      }
      const data = await readStreamBounded(response, MAX_SEG_BYTES);
      const contentType = detectSegmentContentType(
        data,
        String(response.headers["content-type"] || "")
      );
      const entry = { data, contentType };
      cacheSegment(targetUrl, entry);
      return entry;
    })().finally(() => {
      segInFlight.delete(targetUrl);
    });

    segInFlight.set(targetUrl, promise);
    return promise;
  }

  function prefetchNextSegments(playlistKey, currentIndex, headers) {
    if (!playlistKey || !Number.isInteger(currentIndex) || currentIndex < 0) return;
    const list = playlistSegments.get(playlistKey);
    if (!list) return;
    for (const offset of [1, 2]) {
      const nextUrl = list[currentIndex + offset];
      if (!nextUrl || segCache.has(nextUrl) || segInFlight.has(nextUrl)) continue;
      fetchSegmentCached(nextUrl, headers).catch(() => {});
    }
  }

  function rewriteHlsForLan(playlistText, baseUrl, proxyOrigin, encodedHeaders) {
    const playlistKey = crypto.createHash("sha1").update(baseUrl).digest("hex").slice(0, 12);
    const lines = String(playlistText || "").split(/\r?\n/);
    const orderedSegments = [];
    let nextLineIsVariant = false;

    const rewriteUriAttr = (line, endpoint) =>
      line.replace(/URI="([^"]+)"/gi, (_match, rawUri) => {
        const abs = resolveAbsoluteUri(rawUri, baseUrl);
        const safe = validateTargetUrl(abs);
        if (!safe) return `URI="${abs}"`;
        return `URI="${buildEndpointUrl(proxyOrigin, endpoint, safe, encodedHeaders)}"`;
      });

    const rewritten = lines
      .map((line) => {
        const trimmed = line.trim();
        if (!trimmed) return line;
        if (trimmed.startsWith("#")) {
          if (/^#EXT-X-STREAM-INF:/i.test(trimmed)) {
            nextLineIsVariant = true;
            return line;
          }
          if (/^#EXT-X-MEDIA:/i.test(trimmed) || /^#EXT-X-I-FRAME-STREAM-INF:/i.test(trimmed)) {
            return rewriteUriAttr(line, "/hls/index.m3u8");
          }
          if (/^#EXT-X-KEY:/i.test(trimmed) || /^#EXT-X-SESSION-KEY:/i.test(trimmed)) {
            return rewriteUriAttr(line, "/key");
          }
          if (/^#EXT-X-MAP:/i.test(trimmed)) {
            return rewriteUriAttr(line, "/seg");
          }
          return line;
        }

        const abs = resolveAbsoluteUri(trimmed, baseUrl);
        const safe = validateTargetUrl(abs);
        const isNested = nextLineIsVariant || isLikelyHlsUrlOrType(abs, "");
        nextLineIsVariant = false;
        if (!safe) return abs;
        if (isNested) {
          return buildEndpointUrl(proxyOrigin, "/hls/index.m3u8", safe, encodedHeaders);
        }
        const idx = orderedSegments.length;
        orderedSegments.push(safe);
        return buildEndpointUrl(proxyOrigin, "/seg", safe, encodedHeaders, {
          p: playlistKey,
          i: idx
        });
      })
      .join("\n");

    if (orderedSegments.length > 0) {
      recordPlaylistSegments(playlistKey, orderedSegments);
    }
    return rewritten;
  }

  function serveStatic(req, res, pathname) {
    const cleanPath = decodeURIComponent(pathname === "/" ? "/vidaa.html" : pathname);
    const candidate = path.resolve(resolvedStaticDir, `.${cleanPath}`);
    if (!candidate.startsWith(resolvedStaticDir)) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }
    let filePath = candidate;
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || "application/octet-stream";
    const baseName = path.basename(filePath).toLowerCase();
    const isVolatile = ext === ".html" || baseName === "sw.js" || baseName === "manifest.json";
    const isImmutable =
      /\.[0-9a-f]{16}\.(?:js|css)$/i.test(baseName) ||
      cleanPath.startsWith("/assets/") ||
      ext === ".woff2" ||
      ext === ".woff" ||
      ext === ".ttf" ||
      ext === ".wasm";

    const stat = fs.statSync(filePath);
    res.writeHead(200, {
      ...buildCorsHeaders(),
      "Content-Type": contentType,
      "Content-Length": String(stat.size),
      "Cache-Control": isVolatile
        ? "no-store"
        : isImmutable
          ? "public, max-age=31536000, immutable"
          : "public, max-age=3600"
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    fs.createReadStream(filePath).pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    const cors = buildCorsHeaders();
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, cors);
      res.end("Method Not Allowed");
      return;
    }

    const reqHost = req.headers.host || `127.0.0.1:${port}`;
    const proxyOrigin = `http://${reqHost}`;
    let reqUrl;
    try {
      reqUrl = new URL(req.url || "/", proxyOrigin);
    } catch {
      res.writeHead(400, cors);
      res.end("Bad Request");
      return;
    }

    try {
      if (reqUrl.pathname === "/health") {
        const mem = process.memoryUsage();
        const body = JSON.stringify({
          ok: true,
          port: server.address()?.port || port,
          uptimeSec: Math.round(process.uptime()),
          rssMb: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
          memAvailableMb: readMemAvailableMb(),
          hlsCacheMb: Math.round((segCacheBytes / (1024 * 1024)) * 100) / 100,
          buffer: bufferManager.getStats()
        });
        res.writeHead(200, {
          ...cors,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store"
        });
        res.end(req.method === "HEAD" ? undefined : body);
        return;
      }

      if (reqUrl.pathname === "/nuvio.env.js") {
        const envPayload = {
          VIDAA_PROXY_URL: proxyOrigin,
          VIDAA_PROXY_TOKEN: LAN_TOKEN,
          VIDAA_LAN_MODE: true
        };
        const body = `window.__NUVIO_ENV__ = ${JSON.stringify(envPayload)};\n`;
        res.writeHead(200, {
          ...cors,
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "no-store"
        });
        res.end(req.method === "HEAD" ? undefined : body);
        return;
      }

      if (reqUrl.pathname === "/resolve") {
        const targetUrl = validateTargetUrl(reqUrl.searchParams.get("u"));
        if (!targetUrl) {
          res.writeHead(400, { ...cors, "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_url" }));
          return;
        }
        const headers = decodeBase64UrlHeaders(reqUrl.searchParams.get("h"));
        const { response, finalUrl } = await openUpstreamRequest(targetUrl, headers, {
          range: "bytes=0-15"
        });
        const status = Number(response.statusCode || 0);
        const contentType = String(response.headers["content-type"] || "");
        let isHls = isLikelyHlsUrlOrType(finalUrl, contentType);
        if (
          !isHls &&
          status >= 200 &&
          status < 400 &&
          (!contentType || /^text\/|octet-stream/i.test(contentType))
        ) {
          const head = await new Promise((resolve) => {
            const chunks = [];
            let got = 0;
            const finish = () => {
              response.destroy();
              resolve(Buffer.concat(chunks, got).toString("utf8").trimStart());
            };
            response.on("data", (chunk) => {
              chunks.push(chunk);
              got += chunk.byteLength;
              if (got >= 16) finish();
            });
            response.once("end", finish);
            response.once("error", () => resolve(""));
          });
          if (head.startsWith("#EXTM3U")) isHls = true;
        } else {
          response.destroy();
        }
        const body = JSON.stringify({
          finalUrl,
          status,
          contentType,
          isHls,
          directOk: true,
          corsOk: false,
          lanBuffer: true,
          redirected: finalUrl !== targetUrl
        });
        res.writeHead(200, {
          ...cors,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store"
        });
        res.end(req.method === "HEAD" ? undefined : body);
        return;
      }

      if (reqUrl.pathname === "/hls" || reqUrl.pathname === "/hls/index.m3u8") {
        const targetUrl = validateTargetUrl(reqUrl.searchParams.get("u"));
        if (!targetUrl) {
          res.writeHead(400, { ...cors, "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_url" }));
          return;
        }
        const encodedHeaders = String(reqUrl.searchParams.get("h") || "").trim();
        const headers = decodeBase64UrlHeaders(encodedHeaders);
        const { response, finalUrl } = await openUpstreamRequest(targetUrl, headers);
        const status = Number(response.statusCode || 0);
        if (status < 200 || status >= 300) {
          response.resume();
          res.writeHead(status || 502, { ...cors, "Cache-Control": "no-store" });
          res.end("upstream_error");
          return;
        }
        const data = await readStreamBounded(response, MAX_PLAYLIST_BYTES);
        const rewritten = rewriteHlsForLan(
          data.toString("utf8"),
          finalUrl,
          proxyOrigin,
          encodedHeaders
        );
        res.writeHead(200, {
          ...cors,
          "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
          "Cache-Control": "no-store"
        });
        res.end(req.method === "HEAD" ? undefined : rewritten);
        return;
      }

      if (reqUrl.pathname === "/seg") {
        const targetUrl = validateTargetUrl(reqUrl.searchParams.get("u"));
        if (!targetUrl) {
          res.writeHead(400, { ...cors, "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_url" }));
          return;
        }
        const headers = decodeBase64UrlHeaders(reqUrl.searchParams.get("h"));
        const playlistKey = String(reqUrl.searchParams.get("p") || "").trim();
        const rawIndex = reqUrl.searchParams.get("i");
        const segIndex = rawIndex !== null && /^\d+$/.test(rawIndex) ? Number(rawIndex) : -1;
        const entry = await fetchSegmentCached(targetUrl, headers);
        prefetchNextSegments(playlistKey, segIndex, headers);
        res.writeHead(200, {
          ...cors,
          "Content-Type": entry.contentType,
          "Content-Length": String(entry.data.byteLength),
          "Cache-Control": "private, max-age=3600"
        });
        res.end(req.method === "HEAD" ? undefined : entry.data);
        return;
      }

      if (reqUrl.pathname === "/buf") {
        const targetUrl = validateTargetUrl(reqUrl.searchParams.get("u"));
        if (!targetUrl) {
          res.writeHead(400, { ...cors, "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_url" }));
          return;
        }
        const headers = decodeBase64UrlHeaders(reqUrl.searchParams.get("h"));
        await bufferManager.handleRequest(req, res, targetUrl, headers);
        return;
      }

      if (reqUrl.pathname === "/key" || reqUrl.pathname === "/sub") {
        const targetUrl = validateTargetUrl(reqUrl.searchParams.get("u"));
        if (!targetUrl) {
          res.writeHead(400, { ...cors, "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_url" }));
          return;
        }
        const headers = decodeBase64UrlHeaders(reqUrl.searchParams.get("h"));
        const maxBytes = reqUrl.pathname === "/key" ? MAX_KEY_BYTES : MAX_SUB_BYTES;
        const { response } = await openUpstreamRequest(targetUrl, headers);
        const status = Number(response.statusCode || 0);
        if (status < 200 || status >= 300) {
          response.resume();
          res.writeHead(status || 502, { ...cors, "Cache-Control": "no-store" });
          res.end("upstream_error");
          return;
        }
        const data = await readStreamBounded(response, maxBytes);
        res.writeHead(200, {
          ...cors,
          "Content-Type": String(
            response.headers["content-type"] ||
              (reqUrl.pathname === "/key"
                ? "application/octet-stream"
                : "text/plain; charset=utf-8")
          ),
          "Content-Length": String(data.byteLength),
          "Cache-Control": reqUrl.pathname === "/key" ? "no-store" : "private, max-age=300"
        });
        res.end(req.method === "HEAD" ? undefined : data);
        return;
      }

      serveStatic(req, res, reqUrl.pathname);
    } catch (err) {
      const status = Number(err?.statusCode || 502);
      if (!res.headersSent) {
        res.writeHead(status, { ...cors, "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ error: "lan_server_error", message: String(err?.message || err) })
        );
      } else {
        res.destroy();
      }
    }
  });

  return {
    server,
    start: () =>
      new Promise((resolve) => {
        server.listen(port, host, () => resolve(server.address()));
      }),
    stop: () =>
      new Promise((resolve) => {
        bufferManager.destroyAll();
        segCache.clear();
        segCacheBytes = 0;
        playlistSegments.clear();
        server.close(() => resolve());
      })
  };
}

const isMain =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const lan = createLanServer();
  lan.start().then((addr) => {
    console.log(
      `[nuvio-lan] listening on http://${addr.address}:${addr.port} (static=${process.env.STATIC_DIR || path.join(__dirname, "public")})`
    );
  });
}
