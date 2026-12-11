import type { ImChannelInstance } from "../lib.js";
import { WebServer, type WebServerOptions } from "./server.js";

export { WebServer, type WebServerOptions } from "./server.js";

export type CreateWebServerOptions = Pick<WebServerOptions, "host" | "port" | "publicDir">;

export function createWebServer(
  channel: ImChannelInstance,
  options: CreateWebServerOptions = {}
): WebServer {
  return new WebServer({
    host: options.host,
    port: options.port,
    publicDir: options.publicDir,
    registry: channel.registry,
    store: channel.store,
    runner: channel.runner,
    channelManager: channel.channelManager,
    orchestrator: channel.orchestrator,
    taskQueue: channel.taskQueue,
    nameResolver: channel.nameResolver,
  });
}
