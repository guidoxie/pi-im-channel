import type { ChannelAdapter, ChannelDescriptor } from "./types.js";

export class ChannelRegistry {
  private readonly adapters = new Map<string, ChannelAdapter>();

  constructor(initialAdapters: ChannelAdapter[] = []) {
    for (const adapter of initialAdapters) {
      this.register(adapter);
    }
  }

  register(adapter: ChannelAdapter): void {
    const key = adapter.platform.trim();
    if (!key) {
      throw new Error("ChannelAdapter platform cannot be empty");
    }
    this.adapters.set(key, adapter);
  }

  get(platform: string): ChannelAdapter | undefined {
    return this.adapters.get(platform);
  }

  has(platform: string): boolean {
    return this.adapters.has(platform);
  }

  list(): ChannelAdapter[] {
    return Array.from(this.adapters.values());
  }

  listDescriptors(): ChannelDescriptor[] {
    return this.list().map((adapter) => ({
      platform: adapter.platform,
      displayName: adapter.displayName,
      credentialFields: adapter.credentialFields,
      supportsQrOnboarding: Boolean(adapter.qrOnboarding),
      supportsProactiveSend: Boolean(adapter.supportsProactiveSend),
    }));
  }

  maskCredentials(platform: string, credentials: Record<string, string>): Record<string, string> {
    const adapter = this.get(platform);
    const secretKeys = new Set<string>(
      (adapter?.credentialFields ?? [])
        .filter((f) => f.type === "password")
        .map((f) => f.key)
    );

    const masked: Record<string, string> = {};
    for (const [key, value] of Object.entries(credentials)) {
      if (secretKeys.has(key) || /secret|token|password|key/i.test(key)) {
        masked[key] = maskSecretValue(value);
      } else {
        masked[key] = value;
      }
    }
    return masked;
  }
}

export function maskSecretValue(value: string): string {
  if (!value) return "";
  if (value.length <= 6) {
    return "******";
  }
  return `${value.slice(0, 3)}***${value.slice(-3)}`;
}
