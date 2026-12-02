import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

// Every job targets a SYSTEM_FUNCTIONS entry whose trigger names it (tests/convex/authz-matrix.test.ts).
const crons = cronJobs();

crons.interval("outbox-sweep", { minutes: 1 }, internal.outbox.sweep, {});

export default crons;
