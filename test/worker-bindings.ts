// Load the configured Worker during module setup. Otherwise its module graph is first
// evaluated inside the first binding call and that test pays for the whole Worker startup.
import "./entry";
export { env, exports } from "cloudflare:workers";
