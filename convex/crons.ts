import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

// Every job targets a SYSTEM_FUNCTIONS entry whose trigger names it (tests/convex/authz-matrix.test.ts).
const crons = cronJobs();

crons.interval("outbox-sweep", { minutes: 1 }, internal.outbox.sweep, {});
crons.daily("loan-jobs", { hourUTC: 0, minuteUTC: 15 }, internal.jobs.daily, {});
crons.daily("retention", { hourUTC: 3, minuteUTC: 0 }, internal.retention.run, {});
crons.hourly("nonce-purge", { minuteUTC: 30 }, internal.retention.purgeNonces, {});

export default crons;
