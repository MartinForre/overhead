import { hasCoordinates } from "../shared/display/route-progress.js";
import { matchesReferenceRoute } from "../shared/display/reference-route.js";

const endpoint = "https://www.flightera.net/dapi/v1/";
const minute = 60_000;
const hour = 60 * minute;
const flightLookbackMs = 16 * hour;
const earlyDepartureMs = 20 * minute;
const lateArrivalMs = 90 * minute;
const retryMs = 30 * minute;
const maxEntries = 256;
const airportIdent = /^[A-Z0-9-]{2,12}$/;
const aircraftRegistration = /^(?=.*[A-Z])[A-Z0-9-]{2,12}$/;

export function createFlighteraRoutes({ key, fetcher, now }) {
  key = key?.trim();
  if (!key) return;
  const flights = new Map();
  const airports = new Map();
  let pending = false;
  let nextRequestAt = 0;

  return function peekRoute(aircraft, callsign, position, observedAt, observedTakeoff, allowLookup) {
    const registration = typeof aircraft.r === "string" ? aircraft.r.trim().toUpperCase() : "";
    const age = now() - observedAt;
    if (!aircraftRegistration.test(registration) || !(age >= -5_000 && age <= 30_000)) return;

    const identity = registration + "/" + callsign;
    const cached = flights.get(identity);
    const matches = cached?.routes.filter(route =>
      route.startsAt <= observedAt && observedAt <= route.endsAt &&
      matchesReferenceRoute(route, position, observedTakeoff));
    if (matches?.length) {
      const [route] = matches;
      if (matches.every(match => match.from === route.from && match.to === route.to)) {
        return { departure: route.departure, destination: route.destination };
      }
      return;
    }
    // Reuse a known route through landing, but only start new lookups using airborne reports.
    const airborne = !position.ground &&
      (aircraft.ground === false || Number.isFinite(aircraft.alt_baro) || Number.isFinite(aircraft.alt_geom));
    if (!allowLookup || !airborne || pending || nextRequestAt > now() || cached?.retryAt > now()) return;

    const entry = { routes: [], retryAt: now() + retryMs };
    remember(flights, identity, entry);
    pending = true;
    void readRoutes(registration, observedAt).then(routes => {
      entry.routes = routes;
    }).catch(() => {
      // Leave the aircraft visible without route details if the lookup fails.
    }).finally(() => { pending = false; });
  };

  async function readRoutes(registration, observedAt) {
    const payload = await get("aircraft/flights", {
      reg: registration,
      start: new Date(observedAt - flightLookbackMs).toISOString(),
      end: new Date(observedAt + earlyDepartureMs).toISOString(),
    });
    if (!Array.isArray(payload?.flights)) return [];
    const routes = [];
    for (const row of payload.flights) {
      const from = row?.departure_ident;
      const to = row?.arrival_ident;
      const departureAt = Date.parse(row?.scheduled_departure_utc);
      const arrivalAt = Date.parse(row?.scheduled_arrival_utc);
      const startsAt = departureAt - earlyDepartureMs;
      const endsAt = arrivalAt + lateArrivalMs;
      if (row?.status !== "live" || typeof from !== "string" || typeof to !== "string" ||
        !airportIdent.test(from) || !airportIdent.test(to) || from === to ||
        !(arrivalAt > departureAt && startsAt <= observedAt && observedAt <= endsAt)) continue;
      const departure = await airport(from);
      const destination = departure && await airport(to);
      if (destination) routes.push({ departure, destination, from, to, startsAt, endsAt });
    }
    return routes;
  }

  async function airport(ident) {
    if (airports.has(ident)) return airports.get(ident);
    const payload = await get("airport/info", { ident });
    const record = Array.isArray(payload) && payload.find(airport => airport?.ident === ident);
    if (!record) return;
    const airport = {
      code: /^[A-Z]{3}$/.test(record.iata ?? "") ? record.iata : record.icao || ident,
      city: typeof record.city === "string" ? record.city : "",
      latitude: record.pos_lat,
      longitude: record.pos_lng,
    };
    if (!hasCoordinates(airport)) return;
    remember(airports, ident, airport);
    return airport;
  }

  async function get(path, parameters) {
    if (nextRequestAt > now()) return;
    const url = new URL(path, endpoint);
    url.search = new URLSearchParams(parameters);
    const response = await fetcher(url, {
      headers: { "X-Api-Key": key, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if ([401, 402, 403].includes(response.status) || response.headers.get("X-Credit-Balance") === "0") {
      nextRequestAt = now() + hour;
    } else if (response.status === 429) {
      const retryAfter = response.headers.get("Retry-After");
      const wait = /^\d+$/.test(retryAfter ?? "") ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - now();
      nextRequestAt = now() + Math.max(minute, Number.isFinite(wait) ? wait : 0);
    }
    if (response.ok) return response.json();
    await response.body?.cancel();
  }
}

function remember(cache, key, value) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > maxEntries) cache.delete(cache.keys().next().value);
}
