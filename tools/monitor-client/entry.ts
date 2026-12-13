// VPN4TV: what build.sh bundles into client.cjs.
import { main } from "./client";

void main().then((code) => {
  process.exitCode = code;
});
