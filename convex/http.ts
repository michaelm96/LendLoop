import { httpRouter } from "convex/server";

// n8n -> Convex routes: POST only, each built by n8nRoute and registered inline here (never exported).
// tests/convex/authz-matrix.test.ts pins the routes to HTTP_ROUTES and every handler to the n8nRoute tag.
const http = httpRouter();

export default http;
