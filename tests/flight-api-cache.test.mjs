import assert from "node:assert/strict";
import test from "node:test";
import { estimateTakeoffTime } from "../apps/shared/display/route-progress.js";
import { createCallsignTracker } from "../apps/adsb/callsign-tracker.mjs";
import { createFlightReference } from "../apps/adsb/flight-reference.mjs";
import { metarCache } from "../apps/adsb/metar.mjs";
import { createNearbyFeed } from "../apps/adsb/nearby-feed.mjs";
import { adsbFi, adsbLol } from "../apps/adsb/providers.mjs";
import { createTakeoffTracker } from "../apps/adsb/takeoff-tracker.mjs";

async function request(middleware, url, { method = "GET", response = {} } = {}) {
  const result = { status: 200, headers: {} };
  Object.assign(response, {
    statusCode: 200,
    setHeader(name, value) {
      result.headers[name] = value;
    },
    writeHead(status, headers) {
      this.statusCode = status;
      Object.assign(result.headers, headers);
      return this;
    },
    end(body) {
      result.status = this.statusCode;
      result.body = body;
    },
  });
  await middleware({ method, url }, response, () => assert.fail("Expected an API response"));
  return result;
}

function pendingResponse() {
  let resolve;
  const promise = new Promise((complete) => { resolve = complete; });
  return { promise, resolve };
}

test("Live ground reports pair with Track airborne reports to estimate takeoff", async (t) => {
  const start = Date.UTC(2026, 0, 1, 12);
  t.mock.timers.enable({ apis: ["Date"], now: start });
  t.mock.method(metarCache, "peek", () => []);
  const ground = { hex: "4CAD94", flight: "SAS588 ", lat: 58.88, lon: 5.64, seen_pos: 2, alt_baro: "ground" };
  const airborne = { ...ground, hex: "4cad94", flight: "SAS588", lat: 58.89, seen_pos: 0, alt_baro: 400 };
  const observeTakeoff = createTakeoffTracker();
  const nearby = createNearbyFeed({ observeTakeoff });
  const callsigns = createCallsignTracker({ observeTakeoff, lookup: async () => ({
    snapshot: { now: Date.now(), ac: [airborne] },
  }) });
  let report = ground;
  t.mock.method(adsbFi, "fetchNearby", async () => ({ snapshot: { now: Date.now(), ac: [report] } }));
  const path = "/api/aircraft/v2/lat/59/lon/5.5/dist/50";
  const readNearby = async () => JSON.parse((await request(nearby, path)).body).ac[0];
  assert.equal((await readNearby()).observedTakeoff, undefined);

  t.mock.timers.tick(18_000);
  const tracked = await callsigns.status({ id: "adsb-fi-SAS588", callsign: "SAS588" });
  assert.deepEqual(tracked.observedTakeoff, { latitude: 58.88, longitude: 5.64, timestamp: start + 8_000 });
  report = airborne;
  assert.deepEqual((await readNearby()).observedTakeoff, tracked.observedTakeoff);
  const displayedTime = (departure) => estimateTakeoffTime({ departure }, tracked.position, tracked.updatedAt, tracked.observedTakeoff);
  assert.equal(displayedTime({ latitude: 58.8767, longitude: 5.6378 }), start + 8_000);
  assert.equal(displayedTime({ latitude: 60.1939, longitude: 11.1004 }), undefined);
});

test("Airborne telemetry can estimate a takeoff when the ground report was missed", (t) => {
  const now = Date.UTC(2026, 0, 1, 12);
  t.mock.timers.enable({ apis: ["Date"], now });
  const route = { departure: { latitude: 0, longitude: 0 } };
  const position = { latitude: 0, longitude: 3, speed: 800, ground: false };
  assert.equal(estimateTakeoffTime(route, position, now), now - 25 * 60_000);
  assert.equal(estimateTakeoffTime(route, { ...position, longitude: 0 }, now), now);
  assert.equal(estimateTakeoffTime(route, { ...position, ground: true }, now), undefined);
  assert.equal(estimateTakeoffTime(route, { ...position, speed: undefined }, now), undefined);
  assert.equal(estimateTakeoffTime(route, position, now - 61_000), undefined);
  assert.equal(estimateTakeoffTime({ hasIntermediateStop: true, ...route }, position, now), undefined);
  assert.equal(estimateTakeoffTime({}, position, now), undefined);
});

test("Takeoff requires fresh consecutive ground and airborne observations for the same flight", () => {
  let now = Date.UTC(2026, 0, 1, 12);
  const observe = createTakeoffTracker({ now: () => now });
  const ground = { hex: "4CAD94", flight: "SAS588", lat: 58.88, lon: 5.64, seen_pos: 0, alt_baro: "ground" };
  const airborne = { ...ground, alt_baro: 400 };
  assert.equal(observe(airborne, now), undefined);
  assert.equal(observe(ground, now += 15_000), undefined);
  assert.equal(observe(airborne, now += 61_000), undefined);
  assert.equal(observe({ ...ground, seen_pos: 31 }, now += 32_000), undefined);
  assert.equal(observe(airborne, now += 5_000), undefined);
  const groundAt = now += 10_000;
  observe(ground, groundAt);
  const takeoff = observe(airborne, now += 10_000);
  assert.equal(takeoff.timestamp, now - 5_000);
  assert.equal(observe(ground, groundAt), undefined);
  assert.deepEqual(observe(airborne, now += 5_000), takeoff);
  assert.equal(observe({ ...airborne, flight: "SAS589" }, now += 5_000), undefined);
  assert.equal(observe(airborne, now += 5_000), undefined);
  observe(ground, now += 5_000);
  observe(airborne, now += 5_000);
  assert.equal(observe(ground, now += 5_000), undefined);
  assert.equal(observe({ ...airborne, lat: 60 }, now += 5_000), undefined);
});

test("nearby clients share an upstream request and get five seconds of reuse after it completes", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  t.mock.method(metarCache, "peek", () => []);
  const deferred = pendingResponse();
  const primary = t.mock.method(adsbFi, "fetchNearby", async () => ({ snapshot: { now: Date.now(), ac: [] } }));
  primary.mock.mockImplementationOnce(() => deferred.promise);
  const fallback = t.mock.method(adsbLol, "fetchNearby", async () => ({}));
  const nearby = createNearbyFeed();
  const path = "/api/aircraft/v2/lat/59.5/lon/11/dist/50";

  const first = request(nearby, path);
  const second = request(nearby, "/api/aircraft/v2/lat/059.5/lon/011/dist/050");
  assert.equal(primary.mock.callCount(), 1);
  t.mock.timers.tick(2_000);
  deferred.resolve({ snapshot: { now: Date.now(), ac: [{ hex: "AB1234" }] } });

  const initial = await first;
  assert.equal(initial.status, 200);
  assert.deepEqual(await second, initial);
  t.mock.timers.tick(4_999);
  assert.deepEqual(await request(nearby, path), initial);
  assert.equal(primary.mock.callCount(), 1);

  t.mock.timers.tick(1);
  assert.notEqual((await request(nearby, path)).body, initial.body);
  assert.equal(primary.mock.callCount(), 2);
  assert.equal(fallback.mock.callCount(), 0);
});

test("nearby queries keep separate snapshots and fallbacks respect their cooldown", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  t.mock.method(metarCache, "peek", () => []);
  const firstResult = pendingResponse();
  const primary = t.mock.method(adsbFi, "fetchNearby", async ({ latitude }) =>
    ({ snapshot: { now: Date.now(), ac: [{ lat: latitude }] } }));
  primary.mock.mockImplementationOnce(() => firstResult.promise);
  const fallback = t.mock.method(adsbLol, "fetchNearby", async () => ({ snapshot: { now: Date.now(), ac: [] } }));
  const nearby = createNearbyFeed();
  const area = (lat) => "/api/aircraft/v2/lat/" + lat + "/lon/11/dist/50";

  const first = request(nearby, area(59));
  t.mock.timers.tick(2_000);
  firstResult.resolve({ snapshot: { now: Date.now(), ac: [{ lat: 59 }] } });
  const initial = await first;
  t.mock.timers.tick(3_000);

  assert.equal(JSON.parse((await request(nearby, area(60))).body).ac[0].lat, 60);
  assert.deepEqual(await request(nearby, area(59)), initial);
  assert.equal(primary.mock.callCount(), 2);
  assert.equal(fallback.mock.callCount(), 0);

  primary.mock.mockImplementation(async () => ({ retryAfterMs: 30_000 }));
  const fallbackNearby = createNearbyFeed();
  const fallbackFirst = await request(fallbackNearby, area(59));
  t.mock.timers.tick(5_000);
  assert.deepEqual(await request(fallbackNearby, area(59)), fallbackFirst);
  assert.equal(primary.mock.callCount(), 3);
  assert.equal(fallback.mock.callCount(), 1);
  t.mock.timers.tick(60_000);
  assert.equal((await request(fallbackNearby, area(59))).status, 503);
  assert.equal(fallback.mock.callCount(), 1);
});

test("flight reference lookups share in-flight work, survive a disconnected client, and expire by resource type", async (t) => {
  let now = Date.UTC(2026, 0, 1);
  const deferred = pendingResponse();
  const fetcher = t.mock.fn(async () => Response.json({ response: { aircraft: { type: "A320" } } }));
  fetcher.mock.mockImplementationOnce(() => deferred.promise);
  const reference = createFlightReference({ fetcher, now: () => now });
  const firstClient = {};
  const callsignPath = "/api/flight-reference/callsign/SAS588";
  const first = request(reference, callsignPath, { response: firstClient });
  const second = request(reference, "/api/flight-reference/callsign/sas588");
  assert.equal(fetcher.mock.callCount(), 1);
  assert.equal(fetcher.mock.calls[0].arguments[0], "https://api.adsbdb.com/v0/callsign/SAS588");
  firstClient.destroyed = true;
  deferred.resolve(Response.json({ response: { flightroute: { callsign: "SAS588" } } }));

  assert.equal((await first).body, undefined);
  const result = await second;
  assert.equal(result.status, 200);
  assert.equal(result.headers["Cache-Control"], "private, max-age=900");
  assert.deepEqual(result, await request(reference, callsignPath));
  now += 20_000;
  assert.equal((await request(reference, callsignPath)).headers["Cache-Control"], "private, max-age=880");
  assert.equal(fetcher.mock.callCount(), 1);

  const aircraftPath = "/api/flight-reference/aircraft/ABC123";
  assert.equal((await request(reference, aircraftPath)).headers["Cache-Control"], "private, max-age=86400");
  now += 880_000;
  await request(reference, callsignPath);
  await request(reference, aircraftPath);
  assert.equal(fetcher.mock.callCount(), 3);
});

test("flight reference lookup validates identifiers and shares not-found and failure windows", async (t) => {
  let now = Date.UTC(2026, 0, 1);
  const fetcher = t.mock.fn(async (url) => new Response(null, {
    status: url.endsWith("/ABC") ? 404 : 503,
  }));
  const reference = createFlightReference({ fetcher, now: () => now });
  const missing = "/api/flight-reference/airline/ABC";
  const failed = "/api/flight-reference/airline/XYZ";

  assert.equal((await request(reference, "/api/flight-reference/aircraft/https:%2f%2fexample.net")).status, 400);
  assert.equal((await request(reference, missing, { method: "POST" })).status, 405);
  assert.equal(fetcher.mock.callCount(), 0);
  assert.equal((await request(reference, missing)).status, 404);
  assert.equal((await request(reference, missing)).headers["Cache-Control"], "private, max-age=300");
  assert.equal((await request(reference, failed)).status, 502);
  assert.equal((await request(reference, failed)).headers["Cache-Control"], "private, max-age=30");
  assert.equal(fetcher.mock.callCount(), 2);

  now += 30_000;
  await request(reference, missing);
  await request(reference, failed);
  assert.equal(fetcher.mock.callCount(), 3);
  now += 270_000;
  await request(reference, missing);
  assert.equal(fetcher.mock.callCount(), 4);
});

test("nearby maps only get cached destinations that fit each aircraft observation", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  t.mock.method(metarCache, "peek", () => []);
  const observation = { lat: 58.96, lon: 5.66, track: 37, alt_baro: 37_000 };
  const ac = [
    { ...observation, flight: "  ezy68yk  " },
    { ...observation, track: 225, flight: "EZY68YK" },
    { ...observation, flight: "EZY68YK", r: "EZY-68YK" },
  ];
  t.mock.method(adsbFi, "fetchNearby", async () => ({ snapshot: { now: Date.now(), ac } }));
  const barcelona = { iata_code: "BCN", latitude: 41.30, longitude: 2.08 };
  const gatwick = { iata_code: "LGW", latitude: 51.15, longitude: -.19 };
  const liverpool = { iata_code: "LPL", latitude: 53.33, longitude: -2.85 };
  const kittila = { iata_code: "KTT", latitude: 67.70, longitude: 24.85 };
  let flightroute = { origin: barcelona, destination: gatwick };
  const fetcher = t.mock.fn(async () => Response.json({ response: { flightroute } }));
  const reference = createFlightReference({ fetcher });
  const nearby = createNearbyFeed({ liveRoute: reference.liveRoute });
  const observed = async () => JSON.parse((await request(nearby, "/api/aircraft/v2/lat/59/lon/5.5/dist/50")).body).ac;
  const lookup = () => request(reference, "/api/flight-reference/callsign/EZY68YK");

  assert.deepEqual(await observed(), ac);
  assert.equal(fetcher.mock.callCount(), 0);
  await lookup();
  assert.deepEqual(await observed(), ac);
  assert.equal(fetcher.mock.callCount(), 1);

  t.mock.timers.tick(15 * 60_000);
  assert.deepEqual(await observed(), ac);
  assert.equal(fetcher.mock.callCount(), 1);
  flightroute = { origin: liverpool, destination: kittila };
  await lookup();
  const { latitude, longitude } = kittila;
  assert.deepEqual(await observed(), [{ ...ac[0], knownDestination: { latitude, longitude } }, ...ac.slice(1)]);
  assert.equal(fetcher.mock.callCount(), 2);
});

test("Flightera is opt-in and shares a correction across Live and Track only after a route mismatch", async (t) => {
  const now = Date.UTC(2026, 10, 28, 15, 18);
  t.mock.timers.enable({ apis: ["Date"], now });
  t.mock.method(metarCache, "peek", () => []);
  const aircraft = {
    hex: "406666", flight: "EZY68YK", r: "G-EZUL", lat: 58.96, lon: 5.66, track: 37, alt_baro: 37_000, seen_pos: 0,
  };
  const wrong = {
    origin: { iata_code: "BCN", latitude: 41.30, longitude: 2.08 },
    destination: { iata_code: "LGW", latitude: 51.15, longitude: -.19 },
  };
  const departure = { code: "LPL", city: "Liverpool", latitude: 53.33, longitude: -2.85 };
  const destination = { code: "KTT", city: "Kittilä", latitude: 67.70, longitude: 24.85 };
  const airports = new Map([["EGGP", departure], ["EFKT", destination]]);
  const flighteraCalls = [];
  let flightroute = wrong;
  const flightList = pendingResponse();
  const fetcher = async (url, options) => {
    const upstream = new URL(url);
    if (upstream.hostname === "api.adsbdb.com") return Response.json({ response: { flightroute } });
    assert.equal(upstream.hostname, "www.flightera.net");
    assert.equal(options.headers["X-Api-Key"], "test-key");
    flighteraCalls.push(upstream.pathname);
    if (upstream.pathname.endsWith("/aircraft/flights")) {
      assert.equal(upstream.searchParams.get("reg"), aircraft.r);
      assert.ok(Date.parse(upstream.searchParams.get("start")) < now);
      assert.ok(Date.parse(upstream.searchParams.get("end")) > now);
      return flightList.promise;
    }
    const ident = upstream.searchParams.get("ident");
    const { code, city, latitude, longitude } = airports.get(ident);
    return Response.json([{ ident, iata: code, city, pos_lat: latitude, pos_lng: longitude }]);
  };
  const disabled = createFlightReference({ fetcher, flighteraKey: "" });
  const reference = createFlightReference({ fetcher, flighteraKey: "test-key" });
  const path = "/api/flight-reference/callsign/EZY68YK";
  const nearby = createNearbyFeed({ liveRoute: reference.liveRoute });
  const snapshot = () => ({ now: Date.now(), ac: [aircraft] });
  t.mock.method(adsbFi, "fetchNearby", async () => ({ snapshot: snapshot() }));
  const tracker = createCallsignTracker({ liveRoute: reference.liveRoute, lookup: async () => ({ snapshot: snapshot() }) });
  const selection = { id: "adsb-fi-EZY68YK", callsign: "EZY68YK" };
  const readNearby = async () => JSON.parse((await request(nearby, "/api/aircraft/v2/lat/59/lon/5.5/dist/50")).body).ac[0];

  await request(disabled, path);
  assert.equal(disabled.liveRoute(aircraft, now), undefined);
  assert.equal(await readNearby().then(item => item.routeCorrection), undefined);
  flightroute = { destination: wrong.destination };
  await request(reference, path);
  assert.equal(reference.liveRoute(aircraft, now), undefined);
  assert.deepEqual(flighteraCalls, []);

  t.mock.timers.tick(15 * 60_000);
  flightroute = wrong;
  await request(reference, path);
  assert.equal(reference.liveRoute(aircraft, now), undefined);
  assert.equal(reference.liveRoute({ ...aircraft, r: "" }, Date.now()), undefined);
  assert.equal(reference.liveRoute({ ...aircraft, lat: 46.3, lon: 1, track: 350 }, Date.now())?.routeCorrection, undefined);
  assert.deepEqual(flighteraCalls, []);
  assert.equal((await readNearby()).routeCorrection, undefined);
  assert.equal((await tracker.status(selection)).routeCorrection, undefined);
  assert.deepEqual(flighteraCalls, ["/dapi/v1/aircraft/flights"]);

  flightList.resolve(Response.json({ flights: [
    { departure_ident: "EGAA", arrival_ident: "EGGP", status: "landed",
      scheduled_departure_utc: "2026-11-28T08:25:00Z", scheduled_arrival_utc: "2026-11-28T09:15:00Z" },
    { departure_ident: "EGGP", arrival_ident: "EFKT", status: "live",
      scheduled_departure_utc: "2026-11-28T13:40:00Z", scheduled_arrival_utc: "2026-11-28T16:50:00Z" },
  ] }));
  await new Promise(setImmediate);
  t.mock.timers.tick(12_000);
  const route = { departure, destination };
  const item = await readNearby();
  assert.deepEqual(item.routeCorrection, route);
  assert.deepEqual(item.knownDestination, { latitude: destination.latitude, longitude: destination.longitude });
  assert.deepEqual((await tracker.status(selection)).routeCorrection, route);
  assert.equal(flighteraCalls.length, 3);

  t.mock.timers.tick(31 * 60_000);
  assert.deepEqual((await readNearby()).routeCorrection, route);
  await request(reference, path);
  assert.deepEqual((await readNearby()).routeCorrection, route);
  assert.equal(flighteraCalls.length, 3);
  assert.equal(reference.liveRoute({ ...aircraft, r: "G-OTHER", track: 225 }, Date.now() - 31_000), undefined);
  assert.equal(flighteraCalls.length, 3);
});

test("A Flightera quota response pauses lookups for other aircraft and leaves the route unavailable", async () => {
  let now = Date.UTC(2026, 10, 28, 15, 18);
  let flighteraCalls = 0;
  const reference = createFlightReference({
    flighteraKey: "test-key", now: () => now, fetcher: async (url) => {
      if (new URL(url).hostname === "www.flightera.net") {
        flighteraCalls++;
        return new Response(null, { status: 402 });
      }
      return Response.json({ response: { flightroute: {
        origin: { iata_code: "BCN", latitude: 41.30, longitude: 2.08 },
        destination: { iata_code: "LGW", latitude: 51.15, longitude: -.19 },
      } } });
    },
  });
  const path = "/api/flight-reference/callsign/EZY68YK";
  const aircraft = { flight: "EZY68YK", r: "G-EZUL", lat: 58.96, lon: 5.66, track: 37, alt_baro: 37_000 };
  await request(reference, path);
  assert.equal(reference.liveRoute(aircraft, now), undefined);
  await new Promise(setImmediate);
  assert.equal(reference.liveRoute({ ...aircraft, r: "G-EZPV" }, now), undefined);
  now += 31 * 60_000;
  await request(reference, path);
  assert.equal(reference.liveRoute(aircraft, now), undefined);
  assert.equal(flighteraCalls, 1);
  now += 30 * 60_000;
  await request(reference, path);
  assert.equal(reference.liveRoute(aircraft, now), undefined);
  assert.equal(flighteraCalls, 2);
});
