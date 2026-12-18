import { defineRoute } from "../../../../server/api";
import { healthBuildHandler } from "../../../../server/health-build";
import { ROUTES } from "../../../../server/routes";

// The runner's build, read on each request: public, no database, no session.
export const dynamic = "force-dynamic";

export const GET = defineRoute(ROUTES.healthBuild, healthBuildHandler());
