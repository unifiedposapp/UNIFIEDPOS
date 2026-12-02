import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { app } from '../src/index';

// ─── HTTP surface: routing, prefixes and content-type honesty ────────────────
// These are the invariants an outside-in prober checks, and none of them needs a
// database — they were all broken silently until a monitoring script happened to
// request `//api/health` (what a `proxy_pass http://origin/` join produces) and
// was served the SPA shell with HTTP 200. Two lessons are pinned here:
//
//   1. A success status must never carry a body of the wrong type. An HTML 200 on
//      an API path is worse than a 404: the client cannot tell it was routed wrong,
//      the availability SLI counts it as good, and the operator sees a green probe.
//   2. The §28 promise that /api/v1 mirrors /api has to include the operational
//      probes, which are app-level routes rather than routers — the loop that
//      aliases every router over them, so a client pinned to the versioned prefix
//      got a JSON 404 from a perfectly healthy server.
//
// Nothing here asserts a database result: /api/ready may answer 200 or 503
// depending on connectivity, and both prove the route exists. A 404 is the only
// failure.

const JSONish = (res: request.Response) =>
  String(res.headers['content-type'] || '').includes('application/json') || String(res.text || '').trim().startsWith('{');

describe('operational probes over HTTP (no database required)', () => {
  it('answers liveness on both API prefixes as JSON', async () => {
    for (const path of ['/api/health', '/api/v1/health']) {
      const res = await request(app).get(path);
      expect(res.status, path).toBe(200);
      expect(JSONish(res), `${path} body type`).toBe(true);
      expect(res.body.status, path).toBe('ok');
    }
  });

  it('answers readiness on both prefixes without a 404, whichever way the DB looks', async () => {
    for (const path of ['/api/ready', '/api/v1/ready']) {
      const res = await request(app).get(path);
      // 200 = database reachable; 503 = not, and the probe fails closed. Neither
      // is a routing answer, which is what this asserts.
      expect([200, 503], `${path} status`).toContain(res.status);
      expect(JSONish(res), `${path} body type`).toBe(true);
      expect(['ready', 'unavailable'], `${path} status field`).toContain(res.body.status);
    }
  });

  it('serves the metrics endpoint from both prefixes and never as a page', async () => {
    for (const path of ['/api/metrics', '/api/v1/metrics']) {
      const res = await request(app).get(path);
      expect(res.status, path).not.toBe(404);
      // Token-gated when METRICS_TOKEN is set: a refusal is plain text, an
      // exposition is plain text. Either way it must not be the SPA shell.
      expect(String(res.headers['content-type'] || ''), path).toMatch(/text\/plain|application\/json/);
    }
  });

  it('refuses an unauthenticated scrape when a metrics token is configured', async () => {
    const res = await request(app).get('/api/metrics');
    if (process.env.METRICS_TOKEN) expect(res.status).toBe(401);
    else expect(res.status).toBe(200);
  });
});

describe('doubled leading slashes stay on the API side', () => {
  it('routes //api/health to the real probe instead of the SPA fallback', async () => {
    // The exact shape a mis-joined base URL produces.
    const res = await request(app).get('//api/health');
    expect(res.status).toBe(200);
    expect(JSONish(res), 'must not be HTML').toBe(true);
    expect(res.body.status).toBe('ok');
  });

  it('collapses any run of leading slashes', async () => {
    const res = await request(app).get('///api/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });

  it('404s a doubled-slash unknown API route as JSON, never as a page', async () => {
    const res = await request(app).get('//api/definitely-not-a-route');
    expect(res.status).toBe(404);
    expect(JSONish(res), 'must not be HTML').toBe(true);
    expect(res.body.message).toContain('Route not found');
  });
});

describe('unmatched routes answer in the client\'s own language', () => {
  it('404s an unknown API route with a JSON body naming the method and path', async () => {
    const res = await request(app).get('/api/definitely-not-a-route');
    expect(res.status).toBe(404);
    expect(JSONish(res)).toBe(true);
    expect(res.body.message).toContain('Route not found');
    expect(res.body.message).toContain('GET /api/definitely-not-a-route');
  });

  it('treats a POST to an unknown API route the same way', async () => {
    const res = await request(app).post('/api/definitely-not-a-route').send({ a: 1 });
    expect(res.status).toBe(404);
    expect(JSONish(res)).toBe(true);
  });
});
