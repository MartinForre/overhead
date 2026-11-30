import { fileURLToPath } from "node:url";
import { loadEnv } from "vite";
import { createCallsignTracker } from "./adsb/callsign-tracker.mjs";
import { createNearbyFeed } from "./adsb/nearby-feed.mjs";
import { createFlightReference } from "./adsb/flight-reference.mjs";
import { createTakeoffTracker } from "./adsb/takeoff-tracker.mjs";
import { createSettingsApi } from "./settings/settings-api.mjs";
import { mapLibreAssets } from "./maplibre-assets.mjs";

function registerDisplayApi(server) {
  const repository = fileURLToPath(new URL("../", import.meta.url));
  const { OVERHEAD_FLIGHTERA_API_KEY: flighteraKey } = loadEnv(server.config.mode, repository, "OVERHEAD_FLIGHTERA_API_KEY");
  const flightReference = createFlightReference({ flighteraKey });
  const observeTakeoff = createTakeoffTracker();
  const adsbOptions = { liveRoute: flightReference.liveRoute, observeTakeoff };
  server.middlewares.use(mapLibreAssets);
  server.middlewares.use(createSettingsApi("overhead.config.json", undefined, createCallsignTracker(adsbOptions)));
  server.middlewares.use(createNearbyFeed(adsbOptions));
  server.middlewares.use(flightReference);
}

export default {
  publicDir: "../assets",
  server: {
    fs: {
      deny: [
        ".env", ".env.*", "*.{crt,pem,key,p12,pfx,cer,der}", ".npmrc", ".yarnrc.yml", "**/.git/**",
        "overhead.config.json", "overhead.config.json.tmp",
      ],
    },
  },
  plugins: [{
    name: "overhead-display-api",
    configureServer: registerDisplayApi,
    configurePreviewServer: registerDisplayApi,
  }],
};
