#!/usr/bin/env node
// Compare two measurement summaries window by window.
//   npm run measure:compare -- <before summary.json> <after summary.json>
const fs = require("fs");
const {
  compare,
  formatComparison,
} = require("../server/backrun/validation/measurement");

function run(argv = process.argv.slice(2)) {
  if (argv.length !== 2)
    throw new Error(
      "Usage: measure:compare <before summary.json> <after summary.json>"
    );
  const [before, after] = argv.map((file) => {
    const summary = JSON.parse(fs.readFileSync(file, "utf8"));
    if (summary.kind !== "MEASUREMENT")
      throw new Error(`${file} is not a measurement summary`);
    return summary;
  });
  return formatComparison(compare(before, after));
}

if (require.main === module) {
  try {
    console.log(run());
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
module.exports = { run };
