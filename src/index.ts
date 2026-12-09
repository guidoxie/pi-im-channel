#!/usr/bin/env node
import { createImChannel } from "./lib.js";
import { createWebServer } from "./web/index.js";

async function main(): Promise<void> {
  const channel = createImChannel();
  const webServer = createWebServer(channel);

  const url = await webServer.start();
  await channel.start();

  const platforms = channel.registry
    .listDescriptors()
    .map((c) => `${c.displayName}(${c.platform})`)
    .join(", ");

  console.log(`[pi-im-channel] Web 管理台已启动: ${url}`);
  console.log(`[pi-im-channel] 数据目录: ${channel.store.dataDir}`);
  console.log(`[pi-im-channel] 已注册平台: ${platforms}`);
  console.log(`[pi-im-channel] Agent Runner: ${channel.runner.name}`);

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[pi-im-channel] 收到 ${signal}，正在优雅关闭...`);
    try {
      await channel.stop();
      await webServer.stop();
    } finally {
      process.exit(0);
    }
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[pi-im-channel] 启动失败:", err);
  process.exit(1);
});
