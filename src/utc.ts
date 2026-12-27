// THE PROCESS RUNS ON UTC, as the container did (docs/specs/the-npm-install-behaves-as-the-container-did.md,
// item 1). A source value without a zone (an all-day date, a floating time) becomes an instant through the
// process's own zone: in a library (ical.js `toJSDate`), in `new Date(y, m, d)`, anywhere. In the container
// that zone was UTC. Outside it, the machine's zone made an all-day event a day early east of UTC.
//
// THIS MODULE IS THE FIRST IMPORT of every entry of the program (src/cli/main.ts and src/index.ts): ESM runs
// the body of the first import before any other module, so no date is made before the zone is set. A test
// (src/utc.test.ts) fails when another import, or an `export … from`, comes before it.
//
// Node takes a change of process.env.TZ at once, and a DELETE of it puts the process back on the machine's
// zone at once. So the environment rewrites of the npm install keep TZ=UTC (src/local/settings.ts,
// inheritedEnv): a key that the allow-list dropped would undo this line.

process.env.TZ = "UTC";

export {};
