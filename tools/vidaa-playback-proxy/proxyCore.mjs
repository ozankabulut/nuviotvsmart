// Pure helpers for the private VIDAA playback edge proxy (Cloudflare Worker).
// Kept free of Cloudflare-specific globals so Node unit tests can import directly.

export const DEFAULT_ALLOWED_ORIGINS = ["https://nuviotvsmart-two.vercel.app"];

export const ROBOTS_HEADERS = {
  "X-Robots-Tag": "noindex, nofollow, noarchive, nosnippet",
  "Referrer-Policy": "no-referrer"
};

const MAX_REDIRECTS = 10;
const ALLOWED_FORWARD_HEADERS = new Set([
  "referer",
  "origin",
  "user-agent",
  "authorization",
  "cookie",
  "accept",
  "accept-language"
]);

export function isAllowedOrigin(origin, allowedOrigins = DEFAULT_ALLOWED_ORIGINS) {
  if (!origin) return true; // Native <video> / non-CORS requests omit Origin (still require token).
  const normalized = String(origin).trim();
  if (allowedOrigins.includes(normalized)) return true;
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(normalized);
}

export function buildCorsHeaders(origin, allowedOrigins = DEFAULT_ALLOWED_ORIGINS) {
  const headers = {
    ...ROBOTS_HEADERS,
    Vary: "Origin",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Range, X-Proxy-Token, Accept, Content-Type",
    "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, Content-Type",
    "Access-Control-Max-Age": "600"
  };
  if (origin && isAllowedOrigin(origin, allowedOrigins)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

export function timingSafeEqualStrings(a, b) {
  const left = new TextEncoder().encode(String(a || ""));
  const right = new TextEncoder().encode(String(b || ""));
  if (left.byteLength === 0 || left.byteLength !== right.byteLength) {
    return false;
  }
  if (typeof crypto !== "undefined" && typeof crypto.subtle?.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(left, right);
  }
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) {
    diff |= left[i] ^ right[i];
  }
  return diff === 0;
}

export function isPrivateOrBlockedHost(hostname) {
  const host = String(hostname || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal"
  ) {
    return true;
  }
  if (
    host === "::1" ||
    host === "0:0:0:0:0:0:0:1" ||
    host.startsWith("fe80:") ||
    host.startsWith("fc") ||
    host.startsWith("fd")
  ) {
    return true;
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

export function validateTargetUrl(rawUrl) {
  const value = String(rawUrl || "").trim();
  if (!value || value.length > 4096) return null;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (isPrivateOrBlockedHost(parsed.hostname)) return null;
  return parsed.toString();
}

export function decodeBase64UrlHeaders(encoded) {
  const raw = String(encoded || "").trim();
  if (!raw || raw.length > 4096) return {};
  try {
    const padded =
      raw.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (raw.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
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

export function isLikelyHlsUrlOrType(url = "", contentType = "") {
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("mpegurl") || ct.includes("vnd.apple.mpegurl")) return true;
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    return pathname.endsWith(".m3u8") || pathname.endsWith(".m3u");
  } catch {
    return /\.m3u8(?:$|\?)/i.test(String(url || ""));
  }
}

export function buildProxyEndpointUrl(
  proxyOrigin,
  endpoint,
  targetUrl,
  { token = "", encodedHeaders = "", proxySegments = false } = {}
) {
  const url = new URL(endpoint, proxyOrigin);
  if (token) url.searchParams.set("t", token);
  url.searchParams.set("u", targetUrl);
  if (encodedHeaders) url.searchParams.set("h", encodedHeaders);
  if (endpoint === "/hls" && proxySegments) url.searchParams.set("seg", "1");
  return url.toString();
}

function resolveAbsoluteUri(uri, baseUrl) {
  try {
    return new URL(uri, baseUrl).toString();
  } catch {
    return uri;
  }
}

/**
 * Rewrites an HLS playlist (.m3u8) so nested playlists route through /hls,
 * encryption keys route through /key, and media segments either go direct to
 * the CDN (proxySegments=false, zero Worker media bandwidth) or route through
 * /seg (proxySegments=true, fallback for Referer/CORS-locked CDNs).
 */
export function rewriteHlsPlaylist(
  playlistText,
  baseUrl,
  { proxyOrigin, token = "", encodedHeaders = "", proxySegments = false } = {}
) {
  const lines = String(playlistText || "").split(/\r?\n/);
  let nextLineIsVariantPlaylist = false;

  const rewriteUriAttr = (line, endpointForAttr, alwaysProxy) =>
    line.replace(/URI="([^"]+)"/gi, (_match, rawUri) => {
      const abs = resolveAbsoluteUri(rawUri, baseUrl);
      const safe = validateTargetUrl(abs);
      if (!safe) return `URI="${abs}"`;
      if (!alwaysProxy && !proxySegments) return `URI="${safe}"`;
      const proxied = buildProxyEndpointUrl(proxyOrigin, endpointForAttr, safe, {
        token,
        encodedHeaders,
        proxySegments
      });
      return `URI="${proxied}"`;
    });

  return lines
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        if (/^#EXT-X-STREAM-INF:/i.test(trimmed)) {
          nextLineIsVariantPlaylist = true;
          return line;
        }
        if (/^#EXT-X-MEDIA:/i.test(trimmed) || /^#EXT-X-I-FRAME-STREAM-INF:/i.test(trimmed)) {
          return rewriteUriAttr(line, "/hls", true);
        }
        if (/^#EXT-X-KEY:/i.test(trimmed) || /^#EXT-X-SESSION-KEY:/i.test(trimmed)) {
          return rewriteUriAttr(line, "/key", true);
        }
        if (/^#EXT-X-MAP:/i.test(trimmed)) {
          return rewriteUriAttr(line, "/seg", false);
        }
        return line;
      }

      const abs = resolveAbsoluteUri(trimmed, baseUrl);
      const safe = validateTargetUrl(abs);
      const isNestedPlaylist = nextLineIsVariantPlaylist || isLikelyHlsUrlOrType(abs, "");
      nextLineIsVariantPlaylist = false;

      if (!safe) return abs;
      if (isNestedPlaylist) {
        return buildProxyEndpointUrl(proxyOrigin, "/hls", safe, {
          token,
          encodedHeaders,
          proxySegments
        });
      }
      if (proxySegments) {
        return buildProxyEndpointUrl(proxyOrigin, "/seg", safe, {
          token,
          encodedHeaders
        });
      }
      return safe;
    })
    .join("\n");
}

export async function fetchFollowingSafeRedirects(initialUrl, headers = {}, fetchImpl = fetch) {
  let currentUrl = validateTargetUrl(initialUrl);
  if (!currentUrl) {
    throw new Error("invalid_target_url");
  }
  let redirected = false;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await fetchImpl(currentUrl, {
      method: "GET",
      headers,
      redirect: "manual"
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel?.();
      if (!location) {
        return { response, finalUrl: currentUrl, redirected };
      }
      const nextUrl = validateTargetUrl(resolveAbsoluteUri(location, currentUrl));
      if (!nextUrl) {
        throw new Error("blocked_redirect_target");
      }
      currentUrl = nextUrl;
      redirected = true;
      continue;
    }
    return { response, finalUrl: currentUrl, redirected };
  }
  throw new Error("too_many_redirects");
}
