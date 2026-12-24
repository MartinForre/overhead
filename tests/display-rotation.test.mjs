import assert from "node:assert/strict";
import { test } from "node:test";
import { displayRect } from "../apps/shared/display/display-rect.js";
import { defaultSettings, isValidSetting } from "../apps/shared/settings-schema.js";

test("Existing installations stay upright and only supported frame rotations are accepted", () => {
  assert.equal(defaultSettings.displayRotation, "none");
  for (const rotation of ["none", "left", "right", "inverted"]) {
    assert.ok(isValidSetting("displayRotation", rotation));
  }
  for (const rotation of [undefined, null, 90, "45deg", ""]) {
    assert.equal(isValidSetting("displayRotation", rotation), false);
  }
});

test("Aircraft layout recovers the same local rectangle at every frame rotation", t => {
  const dataset = {};
  class Rect {
    constructor(left, top, width, height) {
      Object.assign(this, { left, top, width, height, right: left + width, bottom: top + height });
    }
  }
  for (const [key, value] of Object.entries({
    document: { body: { dataset } },
    window: { innerWidth: 1280, innerHeight: 720 },
    DOMRect: Rect,
  })) {
    globalThis[key] = value;
    t.after(() => { delete globalThis[key]; });
  }
  const local = new Rect(30.5, 70, 200, 100);
  for (const [rotation, rect] of Object.entries({
    none: local,
    left: new Rect(70, 489.5, 100, 200),
    right: new Rect(1110, 30.5, 100, 200),
    inverted: new Rect(1049.5, 550, 200, 100),
  })) {
    dataset.rotation = rotation;
    assert.deepEqual(displayRect({ getBoundingClientRect: () => rect }), local, rotation);
  }
});
