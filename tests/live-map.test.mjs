import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { createSettingsApi } from "../apps/settings/settings-api.mjs";
import {
  clipDestinationLine, destinationGuideArc, destinationPoint, inViewport, mapDiameterBounds, mapTrack,
  projectFromCenter, projectTrackBounds, trackedAircraftBounds,
} from "../apps/shared/display/map-geometry.js";
import { artworkAnchor, cropArtworkAnchor, groupGroundAircraft, mapAircraftScale, trackedMapEntry } from "../apps/shared/display/map-aircraft.js";
import { sampleMapMotion, updateMapMotion } from "../apps/shared/display/map-motion.js";
import { aircraftForList, selectNearbyAircraft } from "../apps/shared/display/nearby-aircraft.js";
import { matchesReferenceRoute } from "../apps/shared/display/reference-route.js";
import { distanceBetween } from "../apps/shared/flight-weather.js";
import { isMapAircraftKey, mapAircraftKey, trackMapAircraftKey } from "../apps/shared/settings-schema.js";

test("Route checks handle connecting legs, runway reports and observed takeoff", () => {
  const departure = { latitude: 0, longitude: 0 };
  const midpoint = { latitude: 0, longitude: 6 };
  const destination = { latitude: 6, longitude: 6 };
  const route = { departure, midpoint, destination, hasIntermediateStop: true };
  assert.equal(matchesReferenceRoute(route, { latitude: 0, longitude: 3, heading: 90 }, departure), true);
  assert.equal(matchesReferenceRoute(route, { latitude: 3, longitude: 6, heading: 0 }, midpoint), true);
  assert.equal(matchesReferenceRoute(route, { latitude: 3, longitude: 6, heading: 0 }, departure), false);
  assert.equal(matchesReferenceRoute(route, { ...midpoint, ground: true }), true);
  assert.equal(matchesReferenceRoute(route, { latitude: 0, longitude: 3, ground: true }), false);
  assert.equal(matchesReferenceRoute(route, { ground: true }), false);
});

test("Map rotates north-up artwork to match every ground track", () => {
  for (let step = 0; step < 3600; step++) {
    const track = step / 10;
    const [x, y] = artworkAnchor(0, 0, track, 20, 2, [.5, 0]);
    const bearing = track * Math.PI / 180;
    assert.ok(Math.abs(x - Math.sin(bearing)) < 1e-12);
    assert.ok(Math.abs(y + Math.cos(bearing)) < 1e-12);
  }
  assert.equal(mapTrack(0), 0);
  assert.equal(mapTrack(360), undefined);
  assert.equal(mapTrack(null), undefined);
});

test("Destination guides start at the nose and end at the airport or viewport edge", () => {
  assert.deepEqual(artworkAnchor(40, 60, 0, 20, 40, [.5, 0]), [40, 40]);
  assert.deepEqual(artworkAnchor(40, 60, 180, 20, 40, [.5, 0]), [40, 80]);
  assert.deepEqual(artworkAnchor(40, 60, 0, 20, 40, [.5, 1]), [40, 80]);
  assert.deepEqual(artworkAnchor(40, 60, undefined, 20, 40, [.5, 0]), [40, 60]);
  assert.deepEqual(clipDestinationLine([40, 40], [70, 60], 100, 100), [70, 60]);
  assert.deepEqual(clipDestinationLine([40, 40], [40040, -39960], 100, 100), [80, 0]);
  assert.deepEqual(clipDestinationLine([-10, 40], [-20, 70], 100, 100), [-20, 70]);
});

test("Destination arcs straighten as the ground track lines up with the airport", () => {
  const nose = [60, 250];
  const airport = [340, 250];
  assert.equal(destinationGuideArc(nose, airport, 90, 400, 800), undefined);
  assert.equal(destinationGuideArc(nose, airport, 90.4, 400, 800), undefined);

  for (const side of [-1, 1]) {
    let previousSweep = 0;
    for (const difference of [1, 15, 35, 65, 95, 150, 179]) {
      const arc = destinationGuideArc(nose, airport, 90 + side * difference, 400, 800);
      const sweep = Math.abs(arc.endAngle - arc.startAngle);
      assert.equal(arc.counterclockwise, side === 1);
      assert.ok(sweep > previousSweep && sweep < 2 * Math.PI);
      previousSweep = sweep;
    }
  }
});

test("Destination arcs start along the nose and join their final line tangentially across the date line", () => {
  const width = 900;
  const height = 500;
  const reference = 179.8;
  const project = projectTrackBounds({ center: { longitude: 180 }, bounds: [[178.5, -.75], [181.5, .75]] },
    width, height, { left: 0, right: 0, top: 0, bottom: 0 });
  const center = project([reference, 0], reference);
  const airport = project([-179.2, 0], reference);
  assert.ok(airport[0] > center[0]);

  for (const track of [0, 70, 110, 180, 269.9, 270, 270.1]) {
    const nose = artworkAnchor(...center, track, 22, 30, [.5, 0]);
    const arc = destinationGuideArc(nose, airport, track, width, height);
    const start = [arc.x + arc.radius * Math.cos(arc.startAngle), arc.y + arc.radius * Math.sin(arc.startAngle)];
    assert.ok(Math.hypot(start[0] - nose[0], start[1] - nose[1]) < 1e-9);
    const direction = arc.counterclockwise ? -1 : 1;
    const startTangent = arc.startAngle + direction * Math.PI / 2;
    assert.ok(Math.abs(startTangent - (track - 90) * Math.PI / 180) < 1e-9);
    const endTangent = arc.endAngle + direction * Math.PI / 2;
    const dx = airport[0] - arc.end[0];
    const dy = airport[1] - arc.end[1];
    assert.ok(Math.abs(dx * Math.sin(endTangent) - dy * Math.cos(endTangent)) < 1e-9);
    assert.ok(dx * Math.cos(endTangent) + dy * Math.sin(endTangent) > 0);
  }
});

test("Aircraft size is bounded by airframe and altitude and close ground aircraft can share a pin", () => {
  const helicopter = { category: "A7", alt_baro: 500 };
  const airliner = { t: "A388", alt_baro: 28_000 };
  assert.ok(mapAircraftScale(helicopter) >= .43);
  assert.ok(mapAircraftScale(airliner) <= 1.2);
  assert.ok(mapAircraftScale(airliner) > 2 * mapAircraftScale(helicopter));
  assert.ok(mapAircraftScale({ ...airliner, alt_baro: "ground" }) < mapAircraftScale(airliner));
  const first = { x: 22, y: 10 };
  const next = { x: 35, y: 30 };
  const alone = { x: 100, y: 100 };
  assert.deepEqual(groupGroundAircraft([first, next, alone]), [[first, next]]);
});

test("Cropped sprites retain off-centre catalogue anchors through rotation", () => {
  const crop = [.125, .125, .625, .875];
  const nose = cropArtworkAnchor([.375, .125], crop);
  const tail = cropArtworkAnchor([.4375, .6875], crop);
  assert.deepEqual(nose, [.5, 0]);
  assert.deepEqual(tail, [.625, .75]);
  assert.deepEqual(artworkAnchor(40, 60, 90, 40, 20, nose), [50, 60]);
  assert.deepEqual(artworkAnchor(40, 60, 90, 40, 20, tail), [35, 65]);
});

test("Map provides a diameter for either axis and handles the date line", () => {
  const dateline = { latitude: 40, longitude: 179.9 };
  const { horizontal, vertical } = mapDiameterBounds(dateline, 50);
  assert.ok(horizontal[0][0] < 180 && horizontal[1][0] > 180);
  assert.equal(horizontal[0][1], horizontal[1][1]);
  assert.equal(vertical[0][0], vertical[1][0]);
  for (const [lon, lat] of [...horizontal, ...vertical]) {
    assert.ok(Math.abs(distanceBetween(dateline, { lat, lon }) - 50) < 1e-9);
  }
});

test("Fallback projection also uses the longer side for the diameter", () => {
  const pole = { latitude: 90, longitude: 8 };
  assert.equal(mapDiameterBounds(pole, 50), null);
  for (const [width, height] of [[300, 600], [600, 300]]) {
    const [x, y] = projectFromCenter(pole, destinationPoint(pole, 50, 75), 50, width, height);
    assert.ok(Math.abs(Math.hypot(x - width / 2, y - height / 2) - 300) < 1e-6);
  }
});

test("The portrait map shows only aircraft artwork that overlaps the viewport", () => {
  const location = { latitude: 59, longitude: 5 };
  const width = 400;
  const height = 800;
  const radius = 150;
  for (const bearing of [90, 270]) {
    const nearEdge = projectFromCenter(location, destinationPoint(location, 78, bearing), radius, width, height);
    const fartherOut = projectFromCenter(location, destinationPoint(location, 100, bearing), radius, width, height);
    assert.equal(inViewport(nearEdge, width, height), false);
    assert.equal(inViewport(nearEdge, width, height, 25, 30), true);
    assert.equal(inViewport(fartherOut, width, height, 25, 30), false);
  }
});

test("Track Map frames queued aircraft across the date line with room for the details card", () => {
  const positions = [[179, 60], [-178, 61], [-179, 59]];
  const frame = trackedAircraftBounds(positions);
  assert.equal(frame.bounds[1][0] - frame.bounds[0][0], 3);
  for (const [width, height] of [[400, 800], [900, 520]]) {
    const project = projectTrackBounds(frame, width, height, { top: 40, left: 40, right: 40, bottom: 200 });
    const points = positions.map(position => project(position));
    assert.ok(points[0][0] < points[1][0]);
    for (const [x, y] of points) {
      assert.ok(x >= 39.99 && x <= width - 39.99);
      assert.ok(y >= 39.99 && y <= height - 199.99);
    }
  }
  const one = trackedAircraftBounds([[5, 59]]);
  assert.ok(one.bounds[0][0] < 5 && one.bounds[1][0] > 5);
});

test("Map records only distinct reports and bounds its prediction and history", () => {
  const start = { latitude: 60, longitude: 5 };
  const observation = (n, bearing) => {
    const [lon, lat] = destinationPoint(start, n * .5, 90);
    return { item: { lon, lat, track: bearing, gs: 180 }, observedAt: n * 5_000 };
  };
  const first = updateMapMotion(undefined, observation(0, 359), 0);
  assert.equal(first.history.length, 1);
  assert.equal(sampleMapMotion(first, 2_000).moving, true);
  assert.notDeepEqual(sampleMapMotion(first, 2_000).position, sampleMapMotion(first, 3_000).position);
  assert.strictEqual(updateMapMotion(first, observation(0, 359), 1_000), first);
  const next = updateMapMotion(first, observation(1, 1), 5_000);
  assert.equal(next.history.length, 2);
  const before = sampleMapMotion(first, 5_000);
  const after = sampleMapMotion(next, 5_000);
  assert.equal(after.track, before.track);
  assert.ok(Math.hypot(after.position[0] - before.position[0], after.position[1] - before.position[1]) < 1e-9);
  assert.ok(Math.abs(sampleMapMotion(next, 5_600).track % 360) < 1e-6);
  const corrected = sampleMapMotion(next, 6_200);
  const { lon, lat } = observation(1, 1).item;
  assert.deepEqual(corrected.position, destinationPoint({ longitude: lon, latitude: lat }, 180 * 1.852 / 3_000, 1));
  assert.equal(corrected.track, 1);
  assert.equal(corrected.moving, true);
  assert.deepEqual(sampleMapMotion(next, 6_200, false), { position: [lon, lat], track: 1, moving: false });
  assert.equal(sampleMapMotion(next, 14_000).moving, true);
  assert.equal(sampleMapMotion(next, 20_000).moving, false);
  assert.deepEqual(sampleMapMotion(next, 25_000).position, sampleMapMotion(next, 20_000).position);

  let state = next;
  for (let n = 2; n <= 24; n++) state = updateMapMotion(state, observation(n, 90), n * 5_000);
  assert.equal(state.history.length, 19);
  assert.equal(state.history[0].observedAt, 30_000);
  const returned = updateMapMotion(undefined, observation(25, 90), 125_000);
  assert.equal(returned.history.length, 1);
  assert.equal(sampleMapMotion(returned, 126_000).moving, true);
});

test("Track keeps predicting through a normal poll with an aged fix and eases to a stop without a new fix", () => {
  const observedAt = 100_000;
  const receivedAt = observedAt + 4_000;
  const position = { latitude: 0, longitude: 5, timestamp: observedAt, heading: 90, speed: 720 };
  const entry = trackedMapEntry({ position }, { id: "adsb-fi-TEST", callsign: "TEST" }, undefined, receivedAt);
  const motion = updateMapMotion(undefined, entry, receivedAt);
  assert.equal(sampleMapMotion(motion, receivedAt + 16_000).moving, true);
  assert.strictEqual(updateMapMotion(motion, entry, receivedAt + 16_000), motion);
  const longitudeAt = age => sampleMapMotion(motion, observedAt + age).position[0];
  const fullSpeedStep = longitudeAt(28_000) - longitudeAt(27_000);
  const firstSlowingStep = longitudeAt(29_000) - longitudeAt(28_000);
  const lastSlowingStep = longitudeAt(30_000) - longitudeAt(29_000);
  assert.ok(fullSpeedStep > firstSlowingStep && firstSlowingStep > lastSlowingStep && lastSlowingStep > 0);
  assert.equal(longitudeAt(30_000), longitudeAt(35_000));
  assert.equal(sampleMapMotion(motion, observedAt + 30_000).moving, false);
});

test("Predicted turns continue along the new track when the turn estimate ends", () => {
  const item = { lat: 0, lon: 0, gs: 320, track: 90, track_rate: 4 };
  const motion = updateMapMotion(undefined, { item, observedAt: 0 }, 0);
  const turnEnd = sampleMapMotion(motion, 4_000);
  const later = sampleMapMotion(motion, 10_000);
  const [longitude, latitude] = turnEnd.position;
  assert.equal(turnEnd.track, 106);
  assert.equal(later.track, 106);
  const [expectedLongitude, expectedLatitude] = destinationPoint({ longitude, latitude }, 320 * 1.852 / 600, 106);
  assert.ok(Math.hypot(later.position[0] - expectedLongitude, later.position[1] - expectedLatitude) < 1e-9);
});

test("Map estimates velocity from observed positions when feed speed and track are missing", () => {
  const first = updateMapMotion(undefined, { item: { lat: 0, lon: 179.999 }, observedAt: 1_000 }, 1_000);
  const next = updateMapMotion(first, { item: { lat: 0, lon: -179.999 }, observedAt: 6_000 }, 6_000);
  const pose = sampleMapMotion(next, 8_000);
  assert.equal(pose.track, 90);
  assert.ok(pose.position[0] > -179.999);
  const badFix = updateMapMotion(next, { item: { lat: 0, lon: 130 }, observedAt: 11_000 }, 11_000);
  assert.equal(badFix.history.length, 1);
});

test("Map sees all eligible traffic and List still prioritizes one helicopter", () => {
  const center = { latitude: 0, longitude: 0 };
  const rows = [1, 2, 3, 4, 5, 6].map((distance, i) => {
    const [lon, lat] = destinationPoint(center, distance, 90);
    return { lat, lon, hex: (123456 + i).toString(16).padStart(6, "0"), seen_pos: 5, category: i === 5 ? "A7" : "A3" };
  });
  const entries = selectNearbyAircraft([
    ...rows,
    { lat: 0, lon: 2, seen_pos: 0 },
    { lat: 0, lon: 0, seen_pos: 27 },
    { lat: 0, lon: 0, seen_pos: 0, t: " GND " },
    { lat: 0, lon: 0, seen_pos: 0, category: "C2" },
    { lat: null, lon: 0, seen_pos: 0 },
  ], center, 50, 4);
  assert.deepEqual(entries.map(entry => entry.item), rows);
  assert.deepEqual(aircraftForList(entries).map(entry => entry.item), [rows[5], rows[0], rows[1]]);
  assert.ok(isMapAircraftKey(mapAircraftKey({ hex: "~abc123" })));
  assert.ok(isMapAircraftKey(mapAircraftKey({ r: "LN-ABC" })));
  assert.ok(isMapAircraftKey(mapAircraftKey({ flight: " KLM 12 " })));
  assert.ok(isMapAircraftKey(mapAircraftKey({ lat: -85, lon: 180 })));
});

test("Map selection synchronizes and clears when its shared scope changes", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "overhead-live-map-"));
  const path = join(directory, "config.json");
  await writeFile(path, JSON.stringify({ mode: "live", radiusKm: 80 }));
  const api = createSettingsApi(path, { configured: false }, {});
  const subscribers = [];
  t.after(async () => {
    for (const subscriber of subscribers) subscriber.emit("close");
    await rm(directory, { recursive: true, force: true });
  });

  async function request(url, method = "GET", data) {
    const request = Object.assign(Readable.from(data ? [Buffer.from(JSON.stringify(data))] : []), {
      url, method, headers: data ? { "content-type": "application/json" } : {},
    });
    const response = Object.assign(new EventEmitter(), {
      setHeader() {},
      messages: [],
      writeHead(status) { this.status = status; return this; },
      write(chunk) { this.messages.push(chunk); },
      end(body) { this.body = body === undefined ? undefined : JSON.parse(body); },
    });
    await api(request, response, () => assert.fail(`Unexpected route ${url}`));
    if (url.endsWith("/events")) subscribers.push(response);
    return response;
  }

  const select = aircraft => request("/api/map/selection", "POST", { aircraft });
  const patch = settings => request("/api/settings", "PATCH", settings);
  const snapshot = subscriber => JSON.parse(subscriber.messages.at(-1).split("data: ")[1]);
  const aircraft = "hex:478129";
  assert.equal((await request("/api/settings")).body.liveView, "list");
  assert.equal((await request("/api/settings")).body.trackView, "list");
  assert.equal((await select(aircraft)).status, 409);
  assert.equal((await patch({ liveView: "map" })).status, 200);
  const companion = await request("/api/settings/events");
  const display = await request("/api/settings/events");
  assert.equal((await select("not-an-aircraft")).status, 400);
  assert.equal((await select(aircraft)).status, 204);
  assert.equal(snapshot(companion).mapAircraft, aircraft);
  assert.equal(snapshot(display).mapAircraft, aircraft);
  assert.equal(snapshot(await request("/api/settings/events")).mapAircraft, aircraft);
  await patch({ theme: "serengeti-safari" });
  assert.equal(snapshot(display).mapAircraft, aircraft);
  await patch({ radiusKm: 50 });
  assert.equal(snapshot(display).mapAircraft, null);
  await select(aircraft);
  await request("/api/traffic-preview", "POST", { mode: "2" });
  assert.equal(snapshot(display).mapAircraft, null);
  await select(aircraft);
  await select(null);
  assert.equal(snapshot(companion).mapAircraft, null);
  await select(aircraft);
  await patch({ mode: "gallery" });
  assert.equal(snapshot(display).mapAircraft, null);
  const { body: queue } = await request("/api/track/queue", "POST", { action: "add-live", hex: "478129", callsign: "SAS588" });
  const id = queue.trackedFlights[0].id;
  const trackKey = trackMapAircraftKey(id);
  await patch({ mode: "track" });
  assert.equal((await select(trackKey)).status, 409);
  assert.equal((await patch({ trackView: "map" })).status, 200);
  assert.equal((await select(aircraft)).status, 409);
  assert.equal((await select(trackMapAircraftKey("other-flight"))).status, 409);
  assert.equal((await select(trackKey)).status, 204);
  assert.equal(snapshot(companion).mapAircraft, trackKey);
  assert.equal(snapshot(display).mapAircraft, trackKey);
  await patch({ radiusKm: 5 });
  assert.equal(snapshot(display).mapAircraft, trackKey);
  await patch({ trackView: "list" });
  assert.equal(snapshot(display).mapAircraft, null);
  await patch({ trackView: "map" });
  await select(trackKey);
  await request("/api/track/queue", "POST", { action: "remove", id });
  assert.equal(snapshot(display).mapAircraft, null);
  await patch({ mode: "live" });
  assert.equal((await select(trackKey)).status, 409);
  const saved = JSON.parse(await readFile(path, "utf8"));
  assert.equal(saved.liveView, "map");
  assert.equal(saved.trackView, "map");
  assert.equal(Object.hasOwn(saved, "mapAircraft"), false);
});
