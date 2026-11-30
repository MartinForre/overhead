import { distanceBetween } from "../flight-weather.js";
import { isOnGround } from "./landing-gear.js";
import { bearingTo, estimateRouteProgress, hasCoordinates } from "./route-progress.js";

const airportVicinityKm = 8;
const maneuveringDistanceKm = 100;

export function referenceAirports(route) {
  const departure = airportDetails(route?.origin);
  const destination = airportDetails(route?.destination);
  return route?.midpoint
    ? { departure, destination, midpoint: airportDetails(route.midpoint), hasIntermediateStop: true }
    : { departure, destination };
}

export function broadcastRoutePosition(aircraft) {
  return { latitude: aircraft.lat, longitude: aircraft.lon, heading: aircraft.track, ground: isOnGround(aircraft) };
}

export function matchesReferenceRoute(route, position, observedTakeoff) {
  return referenceRouteMatch(route, position, observedTakeoff) === true;
}

// An unknown result is different from evidence that the aircraft is off the route.
export function referenceRouteMatch({ departure, destination, midpoint, hasIntermediateStop }, position, observedTakeoff) {
  if (![departure, destination, position].every(hasCoordinates)) return;
  if (hasIntermediateStop) {
    if (!hasCoordinates(midpoint)) return;
    return matchesLeg(departure, midpoint, position, observedTakeoff) ||
      matchesLeg(midpoint, destination, position, observedTakeoff);
  }
  return matchesLeg(departure, destination, position, observedTakeoff);
}

function matchesLeg(departure, destination, position, observedTakeoff) {
  const point = { lat: position.latitude, lon: position.longitude };
  const distanceFromAirport = Math.min(distanceBetween(departure, point), distanceBetween(destination, point));
  if (position.ground) return distanceFromAirport <= airportVicinityKm;
  if (hasCoordinates(observedTakeoff) && distanceBetween(departure, {
    lat: observedTakeoff.latitude, lon: observedTakeoff.longitude,
  }) > airportVicinityKm) return false;
  if (!Number.isFinite(estimateRouteProgress(departure, destination, position))) return false;

  const { heading } = position;
  if (distanceFromAirport <= maneuveringDistanceKm || !Number.isFinite(heading) || heading < 0 || heading >= 360) return true;
  const difference = (heading - bearingTo(position, destination) + 540) % 360 - 180;
  return Math.abs(difference) <= 120;
}

function airportDetails(airport) {
  const code = (text(airport?.iata_code) || text(airport?.icao_code)).toUpperCase();
  const city = text(airport?.municipality) || text(airport?.name);
  if (code || city) {
    const { elevation, latitude, longitude } = airport;
    return { code, city, elevation: Number.isFinite(elevation) ? elevation : undefined, latitude, longitude };
  }
}

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}
