// Browser rectangles include the frame rotation. Layout and animation use the
// display's own coordinate system, including fractional pixels and artwork tilt.
export function displayRect(element) {
  const rect = element.getBoundingClientRect();
  const { rotation } = document.body.dataset;
  switch (rotation) {
    case "left":
      return new DOMRect(window.innerHeight - rect.bottom, rect.left, rect.height, rect.width);
    case "right":
      return new DOMRect(rect.top, window.innerWidth - rect.right, rect.height, rect.width);
    case "inverted":
      return new DOMRect(window.innerWidth - rect.right, window.innerHeight - rect.bottom, rect.width, rect.height);
    default:
      return rect;
  }
}
