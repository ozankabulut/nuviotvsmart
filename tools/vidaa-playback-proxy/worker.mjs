import {
  DEFAULT_ALLOWED_ORIGINS,
  ROBOTS_HEADERS,
  buildCorsHeaders,
  decodeBase64UrlHeaders,
  fetchFollowingSafeRedirects,
  isAllowedOrigin,
  isLikelyHlsUrlOrType,
  rewriteHlsPlaylist,
  timingSafeEqualStrings,
  validateTargetUrl
} from "./proxyCore.mjs";

const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024;
const MAX_KEY_BYTES = 64 * 1024;
const MAX_SUBTITLE_BYTES = 5 * 1024 * 1024;

function parseAllowedOrigins(env) {
  const raw = String(env?.ALLOWED_ORIGINS || "").trim();
  if (!raw) return DEFAULT_ALLOWED_ORIGINS;
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function notFound(extraHeaders = {}) {
  return new Response("Not Found", {
    status: 404,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      ...ROBOTS_HEADERS,
      ...extraHeaders
    }
  });
}

async function readBoundedBytes(response, maxBytes) {
  const contentLength = Number(response.headers.get("content-length") || 0);
  if (contentLength > maxBytes) {
    await response.body?.cancel?.();
    throw new Error("payload_too_large");
  }
  const reader = response.body?.getReader?.();
  if (!reader) {
    return new Uint8Array(await response.arrayBuffer());
  }
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error("payload_too_large");
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export default {
  async fetch(request, env) {
    const reqUrl = new URL(request.url);
    const origin = request.headers.get("Origin") || "";
    const allowedOrigins = parseAllowedOrigins(env);

    if (reqUrl.pathname === "/robots.txt") {
      return new Response("User-agent: *\nDisallow: /\n", {
        status: 200,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "public, max-age=86400",
          ...ROBOTS_HEADERS
        }
      });
    }

    if (!isAllowedOrigin(origin, allowedOrigins)) {
      return notFound();
    }

    const cors = buildCorsHeaders(origin, allowedOrigins);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return notFound(cors);
    }

    const expectedToken = String(env?.PROXY_TOKEN || "").trim();
    const providedToken = String(
      request.headers.get("X-Proxy-Token") || reqUrl.searchParams.get("t") || ""
    ).trim();
    if (!expectedToken || !timingSafeEqualStrings(providedToken, expectedToken)) {
      return notFound();
    }

    const targetUrl = validateTargetUrl(reqUrl.searchParams.get("u"));
    if (!targetUrl) {
      return new Response(JSON.stringify({ error: "invalid_url" }), {
        status: 400,
        headers: {
          ...cors,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store"
        }
      });
    }

    const encodedHeaders = String(reqUrl.searchParams.get("h") || "").trim();
    const forwardedHeaders = decodeBase64UrlHeaders(encodedHeaders);

    try {
      if (reqUrl.pathname === "/resolve") {
        const probeHeaders = { ...forwardedHeaders, Range: "bytes=0-15" };
        const { response, finalUrl, redirected } = await fetchFollowingSafeRedirects(
          targetUrl,
          probeHeaders
        );
        const status = response.status;
        const contentType = response.headers.get("content-type") || "";
        const cacheControl = response.headers.get("cache-control") || "";
        const noStore = /\bno-store\b/i.test(cacheControl);
        let isHls = isLikelyHlsUrlOrType(finalUrl, contentType);
        if (
          !isHls &&
          status >= 200 &&
          status < 400 &&
          (!contentType || /^text\/|octet-stream/i.test(contentType))
        ) {
          try {
            const reader = response.body?.getReader?.();
            if (reader) {
              const first = await reader.read();
              await reader.cancel();
              if (first?.value?.byteLength) {
                const head = new TextDecoder().decode(first.value.slice(0, 16)).trimStart();
                if (head.startsWith("#EXTM3U")) isHls = true;
              }
            }
          } catch {
            // ignore body sniff errors
          }
        } else {
          await response.body?.cancel?.();
        }
        let directOk =
          Object.keys(forwardedHeaders).length === 0 ? status >= 200 && status < 400 : false;
        if (Object.keys(forwardedHeaders).length > 0 && status >= 200 && status < 400) {
          try {
            const directProbe = await fetchFollowingSafeRedirects(finalUrl, { Range: "bytes=0-1" });
            directOk = directProbe.response.status >= 200 && directProbe.response.status < 400;
            await directProbe.response.body?.cancel?.();
          } catch {
            directOk = false;
          }
        }

        return new Response(
          JSON.stringify({
            finalUrl,
            status,
            contentType,
            isHls,
            directOk,
            redirected,
            noStore
          }),
          {
            status: 200,
            headers: {
              ...cors,
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store"
            }
          }
        );
      }

      if (reqUrl.pathname === "/hls") {
        const proxySegments = reqUrl.searchParams.get("seg") === "1";
        const { response, finalUrl } = await fetchFollowingSafeRedirects(
          targetUrl,
          forwardedHeaders
        );
        if (!response.ok) {
          await response.body?.cancel?.();
          return new Response("upstream_error", {
            status: response.status,
            headers: { ...cors, "Cache-Control": "no-store" }
          });
        }
        const bytes = await readBoundedBytes(response, MAX_PLAYLIST_BYTES);
        const text = new TextDecoder().decode(bytes);
        const rewritten = rewriteHlsPlaylist(text, finalUrl, {
          proxyOrigin: reqUrl.origin,
          token: providedToken,
          encodedHeaders,
          proxySegments
        });
        return new Response(rewritten, {
          status: 200,
          headers: {
            ...cors,
            "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
            "Cache-Control": "no-store"
          }
        });
      }

      if (reqUrl.pathname === "/key") {
        const { response } = await fetchFollowingSafeRedirects(targetUrl, forwardedHeaders);
        if (!response.ok) {
          await response.body?.cancel?.();
          return new Response("upstream_error", {
            status: response.status,
            headers: { ...cors, "Cache-Control": "no-store" }
          });
        }
        const bytes = await readBoundedBytes(response, MAX_KEY_BYTES);
        return new Response(bytes, {
          status: 200,
          headers: {
            ...cors,
            "Content-Type": response.headers.get("content-type") || "application/octet-stream",
            "Cache-Control": "no-store"
          }
        });
      }

      if (reqUrl.pathname === "/sub") {
        const { response } = await fetchFollowingSafeRedirects(targetUrl, forwardedHeaders);
        if (!response.ok) {
          await response.body?.cancel?.();
          return new Response("upstream_error", {
            status: response.status,
            headers: { ...cors, "Cache-Control": "no-store" }
          });
        }
        const bytes = await readBoundedBytes(response, MAX_SUBTITLE_BYTES);
        return new Response(bytes, {
          status: 200,
          headers: {
            ...cors,
            "Content-Type": response.headers.get("content-type") || "text/plain; charset=utf-8",
            "Cache-Control": "private, max-age=300"
          }
        });
      }

      if (reqUrl.pathname === "/seg") {
        const segHeaders = { ...forwardedHeaders };
        const incomingRange = request.headers.get("Range");
        if (incomingRange) {
          segHeaders.Range = incomingRange;
        }
        const { response } = await fetchFollowingSafeRedirects(targetUrl, segHeaders);
        const outHeaders = new Headers(cors);
        for (const h of [
          "content-type",
          "content-length",
          "content-range",
          "accept-ranges",
          "etag"
        ]) {
          const val = response.headers.get(h);
          if (val) outHeaders.set(h, val);
        }
        const isSuccessMedia = response.status >= 200 && response.status < 300;
        outHeaders.set("Cache-Control", isSuccessMedia ? "private, max-age=3600" : "no-store");
        if (response.status === 206 && !outHeaders.has("accept-ranges")) {
          outHeaders.set("Accept-Ranges", "bytes");
        }
        if (request.method === "HEAD") {
          await response.body?.cancel?.();
          return new Response(null, {
            status: response.status,
            headers: outHeaders
          });
        }
        return new Response(response.body, {
          status: response.status,
          headers: outHeaders
        });
      }

      return notFound(cors);
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "vidaa_proxy_error",
          path: reqUrl.pathname,
          message: String(error?.message || error || "unknown")
        })
      );
      return new Response(JSON.stringify({ error: "proxy_fetch_failed" }), {
        status: 502,
        headers: {
          ...cors,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store"
        }
      });
    }
  }
};
