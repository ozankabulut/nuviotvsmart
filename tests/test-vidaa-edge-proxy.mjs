import assert from "node:assert/strict";
import worker from "../tools/vidaa-playback-proxy/worker.mjs";
import { rewriteHlsPlaylist, validateTargetUrl } from "../tools/vidaa-playback-proxy/proxyCore.mjs";
import {
  buildVidaaEdgeUrl,
  isVidaaEdgeProxyConfigured,
  isVidaaEdgeProxyUrl,
  resolveVidaaEdgePlayback,
  upgradeVidaaHlsProxyToSegmentMode
} from "../js/platform/vidaa/vidaaEdgeProxy.js";

const ORIGIN = "https://nuviotvsmart-two.vercel.app";
const PROXY_ORIGIN = "https://edge-fixture.invalid";
const TOKEN = "fixture-secret-token-123";
const ENV = { PROXY_TOKEN: TOKEN, ALLOWED_ORIGINS: ORIGIN };

// 1. robots.txt blocks all crawlers and sets X-Robots-Tag.
{
  const res = await worker.fetch(new Request(`${PROXY_ORIGIN}/robots.txt`), ENV);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Disallow: \//);
  assert.match(res.headers.get("X-Robots-Tag") || "", /noindex/);
}

// 2. Unauthenticated or wrong-origin requests get plain 404 with X-Robots-Tag.
{
  const res = await worker.fetch(
    new Request(
      `${PROXY_ORIGIN}/resolve?u=${encodeURIComponent("https://cdn.example.test/video.mp4")}`,
      {
        headers: { Origin: ORIGIN }
      }
    ),
    ENV
  );
  assert.equal(res.status, 404);
  assert.match(res.headers.get("X-Robots-Tag") || "", /noindex/);

  const badOrigin = await worker.fetch(
    new Request(
      `${PROXY_ORIGIN}/resolve?t=${TOKEN}&u=${encodeURIComponent("https://cdn.example.test/video.mp4")}`,
      {
        headers: { Origin: "https://evil.invalid" }
      }
    ),
    ENV
  );
  assert.equal(badOrigin.status, 404);
}

// 3. SSRF protection blocks private/loopback/non-HTTP targets.
for (const bad of [
  "http://127.0.0.1/secret",
  "http://localhost:8080/x",
  "http://192.168.1.1/admin",
  "http://10.0.0.1/internal",
  "http://169.254.169.254/latest/meta-data/",
  "file:///etc/passwd"
]) {
  assert.equal(validateTargetUrl(bad), null, `must block ${bad}`);
}

// 4. HLS playlist rewriter keeps segments direct by default (seg=0) and proxies manifests/keys,
// while seg=1 routes segments through /seg.
{
  const playlist = [
    "#EXTM3U",
    '#EXT-X-KEY:METHOD=AES-128,URI="keys/enc.key"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="TR",URI="audio/tr.m3u8"',
    "#EXT-X-STREAM-INF:BANDWIDTH=4000000",
    "1080p/index.m3u8",
    "seg001.ts"
  ].join("\n");

  const directSegs = rewriteHlsPlaylist(playlist, "https://cdn.example.test/movies/master.m3u8", {
    proxyOrigin: PROXY_ORIGIN,
    token: TOKEN,
    encodedHeaders: "e30",
    proxySegments: false
  });
  assert.match(directSegs, /\/key\?t=fixture-secret-token-123/);
  assert.match(directSegs, /\/hls\?t=fixture-secret-token-123.*audio%2Ftr\.m3u8/);
  assert.match(directSegs, /\/hls\?t=fixture-secret-token-123.*1080p%2Findex\.m3u8/);
  assert.ok(
    directSegs.includes("\nhttps://cdn.example.test/movies/seg001.ts"),
    "seg=0 must keep video segments direct"
  );

  const proxiedSegs = rewriteHlsPlaylist(playlist, "https://cdn.example.test/movies/master.m3u8", {
    proxyOrigin: PROXY_ORIGIN,
    token: TOKEN,
    encodedHeaders: "e30",
    proxySegments: true
  });
  assert.match(proxiedSegs, /\/seg\?t=fixture-secret-token-123.*seg001\.ts/);
}

// 5. Client helper: unconfigured -> no-op; configured -> resolves 302, HLS, header-locked streams, and seg=1 upgrade.
{
  const prevEnv = globalThis.__NUVIO_ENV__;
  try {
    globalThis.__NUVIO_ENV__ = { VIDAA_PROXY_URL: "", VIDAA_PROXY_TOKEN: "" };
    assert.equal(isVidaaEdgeProxyConfigured(), false);
    assert.equal(await resolveVidaaEdgePlayback("https://addon.example.test/stream"), null);

    globalThis.__NUVIO_ENV__ = { VIDAA_PROXY_URL: PROXY_ORIGIN, VIDAA_PROXY_TOKEN: TOKEN };
    assert.equal(isVidaaEdgeProxyConfigured(), true);
    assert.equal(isVidaaEdgeProxyUrl(`${PROXY_ORIGIN}/seg?t=${TOKEN}&u=https://x`), true);
    assert.equal(isVidaaEdgeProxyUrl("https://cdn.example.test/final.mp4"), false);

    // 302 redirect to direct MP4 -> plays resolved finalUrl directly (0 worker media bytes).
    const directRes = await resolveVidaaEdgePlayback("https://addon.example.test/redirect", {
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          finalUrl: "https://cdn.example.test/final.mp4",
          status: 206,
          contentType: "video/mp4",
          isHls: false,
          directOk: true,
          redirected: true
        })
      })
    });
    assert.equal(directRes.url, "https://cdn.example.test/final.mp4");
    assert.equal(directRes.mode, "redirect-resolved");

    // Known HLS endpoint with restricted headers (RecTV /rtv) skips /resolve and goes straight to seg=1.
    let resolveCalledForRtv = false;
    const rtvRes = await resolveVidaaEdgePlayback(
      "https://tr-addon.vercel.app/rtv?u=https%3A%2F%2Fload.prectv63.lol%2Fa.m3u8&s=abc",
      {
        requestHeaders: { "User-Agent": "app okhttp/4.12.0", Referer: "https://a.psrectv80.xyz/" },
        restrictedHeaders: true,
        fetchImpl: async () => {
          resolveCalledForRtv = true;
          throw new Error("should not call /resolve");
        }
      }
    );
    assert.equal(
      resolveCalledForRtv,
      false,
      "known HLS endpoint with restricted headers must skip /resolve"
    );
    assert.equal(rtvRes.preferEngine, "hls.js");
    assert.equal(rtvRes.mode, "hls-manifest-segments");
    assert.equal(new URL(rtvRes.url).searchParams.get("seg"), "1");

    // Plain HLS stream without restricted headers -> /hls manifest proxy with seg=0, upgradeable to seg=1.
    const hlsRes = await resolveVidaaEdgePlayback("https://addon.example.test/live.m3u8", {
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          finalUrl: "https://cdn.example.test/playlist.m3u8",
          status: 200,
          contentType: "application/vnd.apple.mpegurl",
          isHls: true,
          directOk: true,
          redirected: true
        })
      })
    });
    assert.equal(hlsRes.preferEngine, "hls.js");
    assert.equal(hlsRes.mode, "hls-manifest");
    assert.match(hlsRes.url, /^https:\/\/edge-fixture\.invalid\/hls\?/);
    assert.equal(new URL(hlsRes.url).searchParams.get("seg"), null);

    const upgraded = upgradeVidaaHlsProxyToSegmentMode(hlsRes.url);
    assert.equal(new URL(upgraded).searchParams.get("seg"), "1");
    assert.equal(
      upgradeVidaaHlsProxyToSegmentMode(upgraded),
      null,
      "already seg=1 should not upgrade twice"
    );

    // Header-restricted MP4 where direct CDN fails -> routes through /seg.
    const headerStream = await resolveVidaaEdgePlayback("https://cdn.example.test/protected.mp4", {
      requestHeaders: { Referer: "https://site.example.test/" },
      restrictedHeaders: true,
      notWebReady: true,
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          finalUrl: "https://cdn.example.test/protected.mp4",
          status: 206,
          contentType: "video/mp4",
          isHls: false,
          directOk: false,
          redirected: false
        })
      })
    });
    assert.equal(headerStream.mode, "stream-headers");
    assert.match(headerStream.url, /^https:\/\/edge-fixture\.invalid\/seg\?/);
    assert.ok(buildVidaaEdgeUrl("/sub", "https://subs.example.test/tr.srt").includes("/sub?"));

    // Datacenter IP blocks (403/427 text/html on Pixeldrain/HubCloud/PlavioHD) must fail open (null)
    // so the TV plays directly without sourceType being poisoned to text/html or forced through /seg.
    for (const blockedStatus of [403, 427]) {
      const blocked = await resolveVidaaEdgePlayback(
        "https://pixeldrain.dev/api/file/abc?download",
        {
          requestHeaders: { Referer: "https://site.example.test/" },
          restrictedHeaders: true,
          fetchImpl: async () => ({
            ok: true,
            json: async () => ({
              finalUrl: "https://pixeldrain.dev/api/file/abc?download",
              status: blockedStatus,
              contentType: "text/html; charset=utf-8",
              isHls: false,
              directOk: false,
              redirected: false
            })
          })
        }
      );
      assert.equal(blocked, null, `upstream ${blockedStatus} must fail open to direct playback`);
    }

    // forceStreamProxy=true routes direct 206 MP4 through /seg as fallback, while still failing open on 403/427.
    const forcedSeg = await resolveVidaaEdgePlayback("https://cdn.example.test/slow.mp4", {
      forceStreamProxy: true,
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          finalUrl: "https://cdn.example.test/slow.mp4",
          status: 206,
          contentType: "video/mp4",
          isHls: false,
          directOk: true,
          redirected: false,
          noStore: true
        })
      })
    });
    assert.equal(forcedSeg.mode, "stream-proxy-fallback");
    assert.match(forcedSeg.url, /^https:\/\/edge-fixture\.invalid\/seg\?/);

    const forcedBlocked = await resolveVidaaEdgePlayback("https://cdn.example.test/blocked.mp4", {
      forceStreamProxy: true,
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          finalUrl: "https://cdn.example.test/blocked.mp4",
          status: 403,
          contentType: "text/html; charset=utf-8",
          isHls: false,
          directOk: false,
          redirected: false
        })
      })
    });
    assert.equal(forcedBlocked, null, "forceStreamProxy must still fail open on 4xx");
  } finally {
    globalThis.__NUVIO_ENV__ = prevEnv;
  }
}

// 6. Worker /seg sets private Cache-Control on 206/200 and preserves Accept-Ranges: bytes.
{
  const origFetch = globalThis.fetch;
  try {
    let cancelled = false;
    globalThis.fetch = async () =>
      new Response("0123456789", {
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "content-range": "bytes 0-9/100",
          "cache-control": "no-store"
        }
      });

    const segRes = await worker.fetch(
      new Request(
        `${PROXY_ORIGIN}/seg?t=${TOKEN}&u=${encodeURIComponent("https://cdn.example.test/video.mp4")}`,
        { headers: { Origin: ORIGIN, Range: "bytes=0-9" } }
      ),
      ENV
    );
    assert.equal(segRes.status, 206);
    assert.equal(segRes.headers.get("Cache-Control"), "private, max-age=3600");
    assert.equal(segRes.headers.get("Accept-Ranges"), "bytes");
    assert.equal(await segRes.text(), "0123456789");

    globalThis.fetch = async () => ({
      status: 206,
      headers: new Headers({
        "content-type": "video/mp4",
        "content-range": "bytes 0-9/100"
      }),
      body: {
        cancel: async () => {
          cancelled = true;
        }
      }
    });
    const headRes = await worker.fetch(
      new Request(
        `${PROXY_ORIGIN}/seg?t=${TOKEN}&u=${encodeURIComponent("https://cdn.example.test/video.mp4")}`,
        { method: "HEAD", headers: { Origin: ORIGIN, Range: "bytes=0-9" } }
      ),
      ENV
    );
    assert.equal(headRes.status, 206);
    assert.equal(headRes.headers.get("Cache-Control"), "private, max-age=3600");
    assert.equal(cancelled, true, "HEAD /seg must cancel upstream body");
  } finally {
    globalThis.fetch = origFetch;
  }
}

console.log("test-vidaa-edge-proxy passed");
