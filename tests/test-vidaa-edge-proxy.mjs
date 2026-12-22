import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import worker from "../tools/vidaa-playback-proxy/worker.mjs";
import {
  hasCleanCorsHeader,
  rewriteHlsPlaylist,
  validateTargetUrl
} from "../tools/vidaa-playback-proxy/proxyCore.mjs";
import {
  buildVidaaEdgeUrl,
  isVidaaEdgeProxyConfigured,
  resolveVidaaEdgePlayback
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

// 4. HLS playlist rewriter always keeps media segments direct (never /seg) while proxying nested playlists/keys.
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
    encodedHeaders: "e30"
  });
  assert.match(directSegs, /\/key\?t=fixture-secret-token-123/);
  assert.match(directSegs, /\/hls\/index\.m3u8\?t=fixture-secret-token-123.*audio%2Ftr\.m3u8/);
  assert.match(directSegs, /\/hls\/index\.m3u8\?t=fixture-secret-token-123.*1080p%2Findex\.m3u8/);
  assert.ok(
    directSegs.includes("\nhttps://cdn.example.test/movies/seg001.ts"),
    "media segments must always stay direct"
  );
  assert.ok(!directSegs.includes("/seg?"), "playlist rewriter must never emit /seg");
  assert.ok(!directSegs.includes("seg=1"), "playlist rewriter must never emit seg=1");

  const forcedFlag = rewriteHlsPlaylist(playlist, "https://cdn.example.test/movies/master.m3u8", {
    proxyOrigin: PROXY_ORIGIN,
    token: TOKEN,
    encodedHeaders: "e30",
    proxySegments: true
  });
  assert.ok(
    forcedFlag.includes("\nhttps://cdn.example.test/movies/seg001.ts"),
    "proxySegments flag must be ignored so media segments stay direct"
  );
  assert.ok(!forcedFlag.includes("/seg?"), "playlist rewriter must never emit /seg");
}

// 5. Client helper: unconfigured -> no-op; configured -> resolves 302 and HLS manifests only (never /seg).
{
  const prevEnv = globalThis.__NUVIO_ENV__;
  try {
    globalThis.__NUVIO_ENV__ = { VIDAA_PROXY_URL: "", VIDAA_PROXY_TOKEN: "" };
    assert.equal(isVidaaEdgeProxyConfigured(), false);
    assert.equal(await resolveVidaaEdgePlayback("https://addon.example.test/stream"), null);

    globalThis.__NUVIO_ENV__ = { VIDAA_PROXY_URL: PROXY_ORIGIN, VIDAA_PROXY_TOKEN: TOKEN };
    assert.equal(isVidaaEdgeProxyConfigured(), true);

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

    // Known HLS endpoint with restricted headers (RecTV /rtv) skips /resolve and proxies manifest only (no seg=1).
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
    assert.equal(rtvRes.preferEngine, "native-hls");
    assert.equal(rtvRes.mode, "hls-manifest");
    assert.match(rtvRes.url, /^https:\/\/edge-fixture\.invalid\/hls\/index\.m3u8\?/);
    assert.equal(new URL(rtvRes.url).searchParams.get("seg"), null);

    // Non-CORS HLS stream -> /hls/index.m3u8 manifest proxy without seg=1.
    const hlsRes = await resolveVidaaEdgePlayback("https://addon.example.test/live.m3u8", {
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          finalUrl: "https://cdn.example.test/playlist.m3u8",
          status: 200,
          contentType: "application/vnd.apple.mpegurl",
          isHls: true,
          directOk: true,
          corsOk: false,
          redirected: true
        })
      })
    });
    assert.equal(hlsRes.preferEngine, "hls.js");
    assert.equal(hlsRes.mode, "hls-manifest");
    assert.match(hlsRes.url, /^https:\/\/edge-fixture\.invalid\/hls\/index\.m3u8\?/);
    assert.equal(new URL(hlsRes.url).searchParams.get("seg"), null);

    // CORS-clean HLS stream without restricted headers (e.g. Dizipal) bypasses Worker /hls completely.
    const directHlsRes = await resolveVidaaEdgePlayback(
      "https://tr-addon.vercel.app/hls?u=https%3A%2F%2Fstreamcorecdn.com%2Fplay.m3u8",
      {
        fetchImpl: async () => ({
          ok: true,
          json: async () => ({
            finalUrl:
              "https://tr-addon.vercel.app/hls?u=https%3A%2F%2Fstreamcorecdn.com%2Fplay.m3u8",
            status: 200,
            contentType: "application/vnd.apple.mpegurl",
            isHls: true,
            directOk: true,
            corsOk: true,
            redirected: false
          })
        })
      }
    );
    assert.equal(directHlsRes.preferEngine, "hls.js");
    assert.equal(directHlsRes.mode, "direct");
    assert.equal(
      directHlsRes.url,
      "https://tr-addon.vercel.app/hls?u=https%3A%2F%2Fstreamcorecdn.com%2Fplay.m3u8"
    );

    // Non-HLS MP4 must never route through /seg even when directOk=false.
    const headerStream = await resolveVidaaEdgePlayback("https://cdn.example.test/protected.mp4", {
      requestHeaders: { Referer: "https://site.example.test/" },
      restrictedHeaders: true,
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
    assert.equal(headerStream.mode, "direct");
    assert.equal(headerStream.url, "https://cdn.example.test/protected.mp4");
    assert.ok(buildVidaaEdgeUrl("/sub", "https://subs.example.test/tr.srt").includes("/sub?"));

    // Datacenter IP blocks (403/427 text/html on Pixeldrain/HubCloud/PlavioHD) must fail open (null).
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

    // VIDAA_LAN_MODE routes all HLS through local /hls/index.m3u8 (hls.js) and progressive MP4 through /buf.
    globalThis.__NUVIO_ENV__ = {
      VIDAA_PROXY_URL: "http://192.168.1.4:8787",
      VIDAA_PROXY_TOKEN: "lan-local",
      VIDAA_LAN_MODE: true
    };
    const lanHls = await resolveVidaaEdgePlayback(
      "https://tr-addon.vercel.app/rtv?u=https%3A%2F%2Fload.prectv63.lol%2Fa.m3u8",
      {
        requestHeaders: { Referer: "https://a.psrectv80.xyz/" },
        restrictedHeaders: true,
        fetchImpl: async () => {
          throw new Error("LAN mode must skip /resolve for known HLS endpoints");
        }
      }
    );
    assert.equal(lanHls.preferEngine, "hls.js");
    assert.equal(lanHls.mode, "hls-manifest");
    assert.match(lanHls.url, /^http:\/\/192\.168\.1\.4:8787\/hls\/index\.m3u8\?/);

    const lanMp4 = await resolveVidaaEdgePlayback("https://aloysia-4.cfd/file/video.mp4", {
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          finalUrl: "https://aloysia-4.cfd/file/video.mp4",
          status: 206,
          contentType: "video/mp4",
          isHls: false,
          directOk: true,
          corsOk: true,
          redirected: false
        })
      })
    });
    assert.equal(lanMp4.mode, "lan-buffer");
    assert.match(lanMp4.url, /^http:\/\/192\.168\.1\.4:8787\/buf\?/);
  } finally {
    globalThis.__NUVIO_ENV__ = prevEnv;
  }
}

// 6. hasCleanCorsHeader rejects duplicate/empty values; Worker /seg stays 404 and accepts /hls/index.m3u8.
{
  assert.equal(hasCleanCorsHeader("*"), true);
  assert.equal(hasCleanCorsHeader("*, *"), false);
  assert.equal(hasCleanCorsHeader(""), false);
  assert.equal(hasCleanCorsHeader(ORIGIN, ORIGIN), true);
  assert.equal(hasCleanCorsHeader("https://other.invalid", ORIGIN), false);

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () =>
      new Response("#EXTM3U\n#EXT-X-VERSION:3\nseg0.ts\n", {
        status: 200,
        headers: { "Content-Type": "application/vnd.apple.mpegurl" }
      });
    for (const hlsPath of ["/hls", "/hls/index.m3u8"]) {
      const hlsRes = await worker.fetch(
        new Request(
          `${PROXY_ORIGIN}${hlsPath}?t=${TOKEN}&u=${encodeURIComponent("https://cdn.example.test/master.m3u8")}`,
          { headers: { Origin: ORIGIN } }
        ),
        ENV
      );
      assert.equal(hlsRes.status, 200, `${hlsPath} must return 200`);
      const body = await hlsRes.text();
      assert.ok(body.includes("https://cdn.example.test/seg0.ts"));
    }
  } finally {
    globalThis.fetch = origFetch;
  }

  const segRes = await worker.fetch(
    new Request(
      `${PROXY_ORIGIN}/seg?t=${TOKEN}&u=${encodeURIComponent("https://cdn.example.test/video.mp4")}`,
      { headers: { Origin: ORIGIN, Range: "bytes=0-9" } }
    ),
    ENV
  );
  assert.equal(segRes.status, 404);
  assert.match(segRes.headers.get("X-Robots-Tag") || "", /noindex/);
}

// 7. Player controller honors edgeResolution.preferEngine for both native-hls (RecTV) and hls.js (Dizipal).
{
  const playSource = await readFile(
    new URL("../js/core/player/playerControllerMethods-18-play.js", import.meta.url),
    "utf8"
  );
  assert.match(
    playSource,
    /edgeResolution\.preferEngine\s*===\s*"native-hls"[\s\S]*?Platform\.isVidaa\(\)\s*&&\s*this\.canPlayNatively\("application\/vnd\.apple\.mpegurl"\)\)[\s\S]*?preferredEngine\s*=\s*"native-hls";/,
    "VIDAA must honor native-hls preference for restricted-header edge /hls manifests"
  );
  assert.match(
    playSource,
    /else\s+if\s*\(!forceEngine\s*&&\s*edgeResolution\.preferEngine\s*===\s*"hls\.js"\)/,
    "VIDAA must honor hls.js preference for CORS-clean direct HLS streams"
  );
}

console.log("test-vidaa-edge-proxy passed");
