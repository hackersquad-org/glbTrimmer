// A stand-in for `sharp`. glTF-Transform's Node build depends on sharp (through ndarray-pixels) for its own
// picture functions. This project never calls those: in the browser it resizes pictures with a canvas, and in
// Node it takes a resize function from you (see README, "Pictures in Node"). The stand-in keeps
// `npm install` free of native binaries. To use the real sharp, delete the "overrides" block in package.json.
module.exports = function sharp() {
  throw new Error("sharp is stubbed out in this project; see stubs/sharp/index.js");
};
