import "@testing-library/jest-dom";
import { TextDecoder, TextEncoder } from "util";

// react-router v7 uses TextEncoder at import time; the jsdom bundled with
// react-scripts 5 (Jest 27) does not provide it.
if (typeof global.TextEncoder === "undefined") {
  global.TextEncoder = TextEncoder;
  global.TextDecoder = TextDecoder;
}
