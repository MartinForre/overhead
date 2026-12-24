import { mountDisplay } from "../shared/display/index.js";
import { connectSettings } from "../shared/settings-client.js";

const display = mountDisplay(document.querySelector("#aircraft-display"));

connectSettings({
  onSettings(settings) {
    document.body.dataset.rotation = settings.displayRotation;
    display.applySettings(settings);
  },
  onGalleryStep: display.applyGalleryStep,
});
