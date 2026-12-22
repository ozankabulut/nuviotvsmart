// Zero-dependency parallel Range RAM buffer for the VIDAA LAN server.
// Uses only Node.js built-ins so it runs cleanly inside Termux on Fire TV Stick.
import fs from "node:fs";
import http from "node:http";
import https from "node:https";

const MAX_REDIRECTS = 10;
const RETRY_DELAYS_MS = [300, 800, 1500];
const DEFAULT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const DEFAULT_BLOCK_BYTES = 2 * 1024 * 1024;
const DEFAULT_PARALLEL_CONNECTIONS = 3;
const DEFAULT_IDLE_TTL_MS = 90_000;
const DEFAULT_PAUSE_PREFETCH_MS = 20_000;
const REQUEST_TIMEOUT_MS = 20_000;

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 16, maxFreeSockets: 6 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16, maxFreeSockets: 6 });

export function readMemAvailableMb() {
  try {
    const text = fs.readFileSync("/proc/meminfo", "utf8");
    const values = {};
    for (const line of text.split(/\r?\n/)) {
      const match = /^([A-Za-z_()]+):\s+(\d+)\s+kB/i.exec(line);
      if (match) values[match[1]] = Number(match[2]);
    }
    if (Number.isFinite(values.MemAvailable) && values.MemAvailable >= 0) {
      return Math.floor(values.MemAvailable / 1024);
    }
    if (Number.isFinite(values.MemFree)) {
      const total =
        values.MemFree +
        (Number(values.Buffers) || 0) +
        (Number(values.Cached) || 0) +
        (Number(values.SReclaimable) || 0);
      return Math.floor(total / 1024);
    }
    return -1;
  } catch {
    return -1;
  }
}

export function computeEffectiveBufferBytes(maxBufferBytes, memAvailableMb = readMemAvailableMb()) {
  if (memAvailableMb > 0 && memAvailableMb < 220) {
    return Math.min(maxBufferBytes, 32 * 1024 * 1024);
  }
  if (memAvailableMb > 0 && memAvailableMb < 320) {
    return Math.min(maxBufferBytes, 48 * 1024 * 1024);
  }
  return maxBufferBytes;
}

function parseRangeHeader(rangeHeader, totalSize) {
  if (!rangeHeader || !/^bytes=/i.test(rangeHeader)) return null;
  const spec = String(rangeHeader)
    .replace(/^bytes=/i, "")
    .split(",")[0]
    .trim();
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (rawStart === "" && rawEnd === "") return null;
  if (rawStart === "") {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    if (!totalSize) return null;
    const start = Math.max(0, totalSize - suffix);
    return { start, end: totalSize - 1, isPartial: true };
  }
  const start = Number(rawStart);
  if (!Number.isFinite(start) || start < 0) return null;
  if (totalSize > 0 && start >= totalSize) return { invalid: true };
  let end = rawEnd === "" ? (totalSize > 0 ? totalSize - 1 : null) : Number(rawEnd);
  if (end !== null && (!Number.isFinite(end) || end < start)) return { invalid: true };
  if (totalSize > 0 && (end === null || end >= totalSize)) {
    end = totalSize - 1;
  }
  return { start, end, isPartial: true };
}

function parseContentRangeTotal(contentRange = "") {
  const match = /\/(\d+)\s*$/.exec(String(contentRange || ""));
  if (!match) return 0;
  const total = Number(match[1]);
  return Number.isFinite(total) && total > 0 ? total : 0;
}

function sanitizeUpstreamHeaders(headers = {}, extraRange = "") {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const name = String(k || "").trim();
    const lower = name.toLowerCase();
    const value = String(v ?? "").trim();
    if (!name || !value || /[\r\n]/.test(name) || /[\r\n]/.test(value)) continue;
    if (
      lower === "host" ||
      lower === "connection" ||
      lower === "accept-encoding" ||
      lower === "content-length" ||
      lower === "transfer-encoding" ||
      lower === "range"
    ) {
      continue;
    }
    out[name] = value;
  }
  if (extraRange) out.Range = extraRange;
  return out;
}

export function openUpstreamRequest(
  initialUrl,
  headers = {},
  { range = "", redirectsLeft = MAX_REDIRECTS, signal = null } = {}
) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    let parsed;
    try {
      parsed = new URL(initialUrl);
    } catch (err) {
      reject(err);
      return;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      reject(new Error("invalid_protocol"));
      return;
    }
    const client = parsed.protocol === "https:" ? https : http;
    const agent = parsed.protocol === "https:" ? httpsAgent : httpAgent;
    let settled = false;
    const req = client.request(
      parsed,
      {
        method: "GET",
        agent,
        headers: sanitizeUpstreamHeaders(headers, range)
      },
      (res) => {
        const status = Number(res.statusCode || 0);
        if (status >= 300 && status < 400 && res.headers.location && redirectsLeft > 0) {
          res.resume();
          let nextUrl;
          try {
            nextUrl = new URL(res.headers.location, parsed).toString();
          } catch (err) {
            settled = true;
            reject(err);
            return;
          }
          openUpstreamRequest(nextUrl, headers, {
            range,
            redirectsLeft: redirectsLeft - 1,
            signal
          }).then(
            (result) => {
              settled = true;
              resolve(result);
            },
            (err) => {
              settled = true;
              reject(err);
            }
          );
          return;
        }
        if (signal && onAbort) {
          signal.removeEventListener("abort", onAbort);
        }
        settled = true;
        resolve({ response: res, finalUrl: parsed.toString() });
      }
    );

    const onAbort = () => {
      if (!settled) {
        settled = true;
        req.destroy(new Error("aborted"));
        reject(new Error("aborted"));
      }
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    req.setTimeout(REQUEST_TIMEOUT_MS, () => {
      if (!settled) {
        settled = true;
        req.destroy(new Error("upstream_timeout"));
        reject(new Error("upstream_timeout"));
      }
    });
    req.on("error", (err) => {
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    req.end();
  });
}

function buildLanCorsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Range, X-Proxy-Token, Accept, Content-Type",
    "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, Content-Type",
    "Access-Control-Allow-Private-Network": "true"
  };
}

function writeDrain(res, chunk) {
  return new Promise((resolve) => {
    if (res.destroyed || res.writableEnded) {
      resolve(false);
      return;
    }
    const ok = res.write(chunk);
    if (ok) {
      resolve(true);
      return;
    }
    const onDone = () => {
      res.removeListener("drain", onDone);
      res.removeListener("close", onDone);
      res.removeListener("error", onDone);
      resolve(!res.destroyed && !res.writableEnded);
    };
    res.once("drain", onDone);
    res.once("close", onDone);
    res.once("error", onDone);
  });
}

export function createParallelBufferManager({
  maxBufferBytes = DEFAULT_MAX_BUFFER_BYTES,
  blockBytes = DEFAULT_BLOCK_BYTES,
  parallelConnections = DEFAULT_PARALLEL_CONNECTIONS,
  idleTtlMs = DEFAULT_IDLE_TTL_MS,
  pausePrefetchMs = DEFAULT_PAUSE_PREFETCH_MS
} = {}) {
  let activeSession = null;

  function destroySession(session) {
    if (!session || session.destroyed) return;
    session.destroyed = true;
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    for (const entry of session.blocks.values()) {
      entry.controller?.abort?.();
      for (const waiter of entry.waiters) {
        waiter.reject(new Error("session_destroyed"));
      }
      entry.waiters.length = 0;
    }
    session.blocks.clear();
    session.bufferedBytes = 0;
    if (activeSession === session) {
      activeSession = null;
    }
  }

  function touchSession(session) {
    session.lastAccessAt = Date.now();
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => destroySession(session), idleTtlMs);
    session.idleTimer.unref?.();
  }

  function getMaxBlocks(session) {
    const effectiveBytes = computeEffectiveBufferBytes(maxBufferBytes);
    session.effectiveBufferBytes = effectiveBytes;
    return Math.max(4, Math.floor(effectiveBytes / blockBytes));
  }

  function evictBlocks(session) {
    const maxBlocks = getMaxBlocks(session);
    const minKeep = Math.max(0, session.currentBlockIdx - 1);
    const maxKeep = session.currentBlockIdx + maxBlocks;
    for (const [idx, entry] of session.blocks.entries()) {
      if (idx < minKeep || idx > maxKeep) {
        entry.controller?.abort?.();
        if (entry.data) {
          session.bufferedBytes -= entry.data.byteLength;
        }
        for (const waiter of entry.waiters) {
          waiter.reject(new Error("block_evicted"));
        }
        entry.waiters.length = 0;
        session.blocks.delete(idx);
      }
    }
  }

  function countInFlight(session) {
    let count = 0;
    for (const entry of session.blocks.values()) {
      if (entry.state === "loading") count += 1;
    }
    return count;
  }

  function fetchBlock(session, blockIdx, attempt = 0) {
    const blockStart = blockIdx * blockBytes;
    if (blockStart >= session.totalSize) return;
    const blockEnd = Math.min(session.totalSize - 1, blockStart + blockBytes - 1);
    const expectedLen = blockEnd - blockStart + 1;

    let entry = session.blocks.get(blockIdx);
    if (entry && (entry.state === "ready" || entry.state === "loading")) return;
    if (!entry) {
      entry = {
        idx: blockIdx,
        state: "loading",
        data: null,
        error: null,
        controller: null,
        waiters: []
      };
      session.blocks.set(blockIdx, entry);
    } else {
      entry.state = "loading";
      entry.error = null;
    }

    const controller = new AbortController();
    entry.controller = controller;
    const rangeStr = `bytes=${blockStart}-${blockEnd}`;

    openUpstreamRequest(session.finalUrl, session.headers, {
      range: rangeStr,
      signal: controller.signal
    })
      .then(({ response }) => {
        if (session.destroyed || controller.signal.aborted) {
          response.destroy();
          return;
        }
        const status = Number(response.statusCode || 0);
        if (status === 200) {
          // Upstream ignored Range end; switch session to direct streaming fallback.
          response.destroy();
          session.singleStreamFallback = true;
          const err = new Error("range_end_ignored");
          entry.state = "error";
          entry.error = err;
          entry.controller = null;
          for (const w of entry.waiters) w.reject(err);
          entry.waiters.length = 0;
          return;
        }
        if (status !== 206) {
          response.resume();
          throw new Error(`unexpected_status_${status}`);
        }
        const chunks = [];
        let received = 0;
        response.on("data", (chunk) => {
          received += chunk.byteLength;
          chunks.push(chunk);
          if (received > expectedLen + 65536) {
            response.destroy(new Error("block_overflow"));
          }
        });
        response.on("end", () => {
          if (session.destroyed || controller.signal.aborted) return;
          if (received < expectedLen) {
            const retryErr = new Error("short_block");
            handleBlockFailure(session, entry, blockIdx, attempt, retryErr);
            return;
          }
          const merged = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, received);
          entry.data = merged.byteLength > expectedLen ? merged.subarray(0, expectedLen) : merged;
          entry.state = "ready";
          entry.controller = null;
          entry.error = null;
          session.bufferedBytes += entry.data.byteLength;
          session.bytesFetched += entry.data.byteLength;
          for (const w of entry.waiters) w.resolve(entry.data);
          entry.waiters.length = 0;
          schedulePrefetch(session);
        });
        response.on("error", (err) => {
          if (session.destroyed || controller.signal.aborted) return;
          handleBlockFailure(session, entry, blockIdx, attempt, err);
        });
      })
      .catch((err) => {
        if (session.destroyed || controller.signal.aborted) return;
        handleBlockFailure(session, entry, blockIdx, attempt, err);
      });
  }

  function handleBlockFailure(session, entry, blockIdx, attempt, err) {
    entry.controller = null;
    if (session.singleStreamFallback) {
      entry.state = "error";
      entry.error = err;
      for (const w of entry.waiters) w.reject(err);
      entry.waiters.length = 0;
      return;
    }
    if (attempt < RETRY_DELAYS_MS.length) {
      const delayMs = RETRY_DELAYS_MS[attempt];
      const timer = setTimeout(() => {
        if (session.destroyed || !session.blocks.has(blockIdx)) return;
        fetchBlock(session, blockIdx, attempt + 1);
      }, delayMs);
      timer.unref?.();
      return;
    }
    entry.state = "error";
    entry.error = err;
    for (const w of entry.waiters) w.reject(err);
    entry.waiters.length = 0;
    schedulePrefetch(session);
  }

  function schedulePrefetch(session) {
    if (session.destroyed || !session.supportsRange || session.singleStreamFallback) return;
    if (Date.now() - session.lastAccessAt > pausePrefetchMs && session.activeReaders === 0) {
      return;
    }
    evictBlocks(session);
    const maxBlocks = getMaxBlocks(session);
    const lastBlockIdx = Math.ceil(session.totalSize / blockBytes) - 1;
    const targetEnd = Math.min(lastBlockIdx, session.currentBlockIdx + maxBlocks - 1);
    let inFlight = countInFlight(session);
    for (
      let idx = session.currentBlockIdx;
      idx <= targetEnd && inFlight < parallelConnections;
      idx += 1
    ) {
      const existing = session.blocks.get(idx);
      if (existing && (existing.state === "ready" || existing.state === "loading")) continue;
      fetchBlock(session, idx, 0);
      inFlight += 1;
    }
  }

  function waitForBlock(session, blockIdx) {
    const entry = session.blocks.get(blockIdx);
    if (entry?.state === "ready" && entry.data) {
      return Promise.resolve(entry.data);
    }
    if (entry?.state === "error") {
      session.blocks.delete(blockIdx);
    }
    fetchBlock(session, blockIdx, 0);
    const activeEntry = session.blocks.get(blockIdx);
    if (!activeEntry) {
      return Promise.reject(new Error("block_out_of_range"));
    }
    if (activeEntry.state === "ready" && activeEntry.data) {
      return Promise.resolve(activeEntry.data);
    }
    return new Promise((resolve, reject) => {
      activeEntry.waiters.push({ resolve, reject });
    });
  }

  async function probeSource(targetUrl, headers) {
    const { response, finalUrl } = await openUpstreamRequest(targetUrl, headers, {
      range: "bytes=0-0"
    });
    const status = Number(response.statusCode || 0);
    const contentType = String(response.headers["content-type"] || "video/mp4");
    const totalFromRange = parseContentRangeTotal(response.headers["content-range"]);
    const contentLength = Number(response.headers["content-length"] || 0);
    const supportsRange = status === 206 && totalFromRange > 0;
    const totalSize = supportsRange ? totalFromRange : contentLength > 0 ? contentLength : 0;
    response.destroy();
    return { status, finalUrl, contentType, totalSize, supportsRange };
  }

  async function ensureSession(targetUrl, headers) {
    const headerKey = JSON.stringify(headers || {});
    if (
      activeSession &&
      !activeSession.destroyed &&
      activeSession.url === targetUrl &&
      activeSession.headerKey === headerKey
    ) {
      touchSession(activeSession);
      return activeSession;
    }
    if (activeSession) {
      destroySession(activeSession);
    }
    const probe = await probeSource(targetUrl, headers);
    const session = {
      url: targetUrl,
      finalUrl: probe.finalUrl,
      headers: { ...(headers || {}) },
      headerKey,
      status: probe.status,
      contentType: probe.contentType,
      totalSize: probe.totalSize,
      supportsRange: probe.supportsRange,
      singleStreamFallback: false,
      effectiveBufferBytes: computeEffectiveBufferBytes(maxBufferBytes),
      blocks: new Map(),
      currentBlockIdx: 0,
      bufferedBytes: 0,
      bytesFetched: 0,
      activeReaders: 0,
      lastAccessAt: Date.now(),
      idleTimer: null,
      destroyed: false
    };
    activeSession = session;
    touchSession(session);
    return session;
  }

  async function streamDirectFallback(req, res, targetUrl, headers) {
    const rangeHeader = String(req.headers.range || "").trim();
    const { response } = await openUpstreamRequest(targetUrl, headers, { range: rangeHeader });
    const status = Number(response.statusCode || 200);
    const outHeaders = {
      ...buildLanCorsHeaders(),
      "Content-Type": String(response.headers["content-type"] || "video/mp4"),
      "Cache-Control": "private, max-age=3600"
    };
    if (response.headers["accept-ranges"]) {
      outHeaders["Accept-Ranges"] = String(response.headers["accept-ranges"]);
    }
    if (response.headers["content-range"]) {
      outHeaders["Content-Range"] = String(response.headers["content-range"]);
    }
    if (response.headers["content-length"]) {
      outHeaders["Content-Length"] = String(response.headers["content-length"]);
    }
    res.writeHead(status, outHeaders);
    if (req.method === "HEAD") {
      response.destroy();
      res.end();
      return;
    }
    req.once("close", () => response.destroy());
    response.pipe(res);
  }

  async function handleRequest(req, res, targetUrl, headers = {}) {
    let session;
    try {
      session = await ensureSession(targetUrl, headers);
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { ...buildLanCorsHeaders(), "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "probe_failed", message: String(err?.message || err) }));
      }
      return;
    }

    if (session.status >= 400) {
      res.writeHead(session.status, { ...buildLanCorsHeaders(), "Content-Type": "text/plain" });
      res.end("upstream_error");
      return;
    }

    if (!session.supportsRange || session.singleStreamFallback || session.totalSize <= 0) {
      await streamDirectFallback(req, res, session.finalUrl, session.headers);
      return;
    }

    const totalSize = session.totalSize;
    const rangeHeader = String(req.headers.range || "").trim();
    const parsedRange = parseRangeHeader(rangeHeader, totalSize);
    if (parsedRange?.invalid) {
      res.writeHead(416, {
        ...buildLanCorsHeaders(),
        "Content-Range": `bytes */${totalSize}`
      });
      res.end();
      return;
    }

    const start = parsedRange ? parsedRange.start : 0;
    const end = parsedRange && parsedRange.end !== null ? parsedRange.end : totalSize - 1;
    const length = end - start + 1;
    const status = parsedRange ? 206 : 200;

    res.writeHead(status, {
      ...buildLanCorsHeaders(),
      "Content-Type": session.contentType,
      "Accept-Ranges": "bytes",
      "Content-Length": String(length),
      ...(parsedRange ? { "Content-Range": `bytes ${start}-${end}/${totalSize}` } : {}),
      "Cache-Control": "private, max-age=3600"
    });

    if (req.method === "HEAD") {
      res.end();
      return;
    }

    let clientClosed = false;
    const onClose = () => {
      clientClosed = true;
    };
    res.once("close", onClose);

    session.activeReaders += 1;
    session.currentBlockIdx = Math.floor(start / blockBytes);
    touchSession(session);
    schedulePrefetch(session);

    try {
      let cursor = start;
      while (cursor <= end && !clientClosed && !session.destroyed) {
        const blockIdx = Math.floor(cursor / blockBytes);
        session.currentBlockIdx = blockIdx;
        touchSession(session);
        schedulePrefetch(session);
        let data;
        try {
          data = await waitForBlock(session, blockIdx);
        } catch (err) {
          if (session.singleStreamFallback && cursor === start && !clientClosed) {
            res.removeListener("close", onClose);
            session.activeReaders = Math.max(0, session.activeReaders - 1);
            await streamDirectFallback(req, res, session.finalUrl, session.headers);
            return;
          }
          if (!clientClosed) {
            res.destroy(err);
          }
          return;
        }
        if (clientClosed || session.destroyed) break;
        const blockOffset = blockIdx * blockBytes;
        const sliceStart = cursor - blockOffset;
        const sliceEnd = Math.min(data.byteLength, end - blockOffset + 1);
        const chunk = data.subarray(sliceStart, sliceEnd);
        const canContinue = await writeDrain(res, chunk);
        if (!canContinue) break;
        cursor += chunk.byteLength;
      }
      if (!clientClosed && !res.writableEnded) {
        res.end();
      }
    } finally {
      res.removeListener("close", onClose);
      session.activeReaders = Math.max(0, session.activeReaders - 1);
      touchSession(session);
      if (!session.destroyed && !session.singleStreamFallback) {
        schedulePrefetch(session);
      }
    }
  }

  function getStats() {
    if (!activeSession || activeSession.destroyed) {
      return {
        active: false,
        bufferedMb: 0,
        maxBufferMb: Math.round(computeEffectiveBufferBytes(maxBufferBytes) / (1024 * 1024)),
        blocksReady: 0,
        blocksLoading: 0
      };
    }
    let blocksReady = 0;
    let blocksLoading = 0;
    for (const entry of activeSession.blocks.values()) {
      if (entry.state === "ready") blocksReady += 1;
      else if (entry.state === "loading") blocksLoading += 1;
    }
    return {
      active: true,
      bufferedMb: Math.round((activeSession.bufferedBytes / (1024 * 1024)) * 100) / 100,
      maxBufferMb: Math.round(activeSession.effectiveBufferBytes / (1024 * 1024)),
      blocksReady,
      blocksLoading,
      bytesFetchedMb: Math.round((activeSession.bytesFetched / (1024 * 1024)) * 100) / 100,
      singleStreamFallback: activeSession.singleStreamFallback
    };
  }

  return {
    handleRequest,
    getStats,
    destroyAll: () => {
      if (activeSession) destroySession(activeSession);
    }
  };
}
