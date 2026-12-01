import fs from "node:fs";
import path from "node:path";
import type { BrowserContext, BrowserContextOptions } from "playwright-core";
import type { Viewport } from "./config.ts";
import type { IdentityName } from "./protocol.ts";

type Brand = { brand: string; version: string };

type UserAgentDataHint = {
  platform: string;
  platformVersion: string;
  architecture: string;
  bitness: string;
  model: string;
  mobile: boolean;
  brands: Brand[];
};

type DeviceIdentity = {
  name: IdentityName;
  viewport: Viewport;
  deviceScaleFactor: number;
  isMobile: boolean;
  hasTouch: boolean;
  userAgent: string;
  locale: string;
  timezoneId: string;
  platform: string;
  vendor: string;
  webglVendor: string;
  webglRenderer: string;
  hardwareConcurrency: number;
  deviceMemory: number;
  maxTouchPoints: number;
  uaData: UserAgentDataHint | undefined;
};

const identities: Record<IdentityName, Omit<DeviceIdentity, "locale" | "timezoneId">> = {
  "macos-chrome": {
    name: "macos-chrome",
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
    isMobile: false,
    hasTouch: false,
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36",
    platform: "MacIntel",
    vendor: "Google Inc.",
    webglVendor: "Google Inc. (Apple)",
    webglRenderer: "ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro, Unspecified Version)",
    hardwareConcurrency: 10,
    deviceMemory: 8,
    maxTouchPoints: 0,
    uaData: {
      platform: "macOS",
      platformVersion: "15.3.0",
      architecture: "arm",
      bitness: "64",
      model: "",
      mobile: false,
      brands: [
        { brand: "Chromium", version: "146" },
        { brand: "Google Chrome", version: "146" },
        { brand: "Not.A/Brand", version: "24" },
      ],
    },
  },
  "iphone-safari": {
    name: "iphone-safari",
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1",
    platform: "iPhone",
    vendor: "Apple Computer, Inc.",
    webglVendor: "Apple Inc.",
    webglRenderer: "Apple GPU",
    hardwareConcurrency: 6,
    deviceMemory: 4,
    maxTouchPoints: 5,
    uaData: undefined,
  },
  "linux-desktop": {
    name: "linux-desktop",
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
    userAgent:
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36",
    platform: "Linux x86_64",
    vendor: "Google Inc.",
    webglVendor: "Google Inc. (Mesa)",
    webglRenderer: "ANGLE (Mesa, Mesa Intel(R) Graphics, OpenGL 4.6)",
    hardwareConcurrency: 8,
    deviceMemory: 8,
    maxTouchPoints: 0,
    uaData: {
      platform: "Linux",
      platformVersion: "6.12.0",
      architecture: "x86",
      bitness: "64",
      model: "",
      mobile: false,
      brands: [
        { brand: "Chromium", version: "146" },
        { brand: "Google Chrome", version: "146" },
        { brand: "Not.A/Brand", version: "24" },
      ],
    },
  },
};

export function resolveIdentity(
  name: IdentityName,
  overrides: { viewport?: Viewport; locale: string; timezoneId: string },
): DeviceIdentity {
  const base = identities[name];
  return {
    ...base,
    viewport: overrides.viewport ?? base.viewport,
    locale: overrides.locale,
    timezoneId: overrides.timezoneId,
  };
}

export function contextOptionsForIdentity(
  identity: DeviceIdentity,
  supportsMobile: boolean,
): BrowserContextOptions {
  return {
    viewport: identity.viewport,
    deviceScaleFactor: identity.deviceScaleFactor,
    hasTouch: identity.hasTouch,
    userAgent: identity.userAgent,
    locale: identity.locale,
    timezoneId: identity.timezoneId,
    ...(supportsMobile ? { isMobile: identity.isMobile } : {}),
  };
}

type IdentityPatchPayload = {
  platform: string;
  vendor: string;
  webglVendor: string;
  webglRenderer: string;
  hardwareConcurrency: number;
  deviceMemory: number;
  maxTouchPoints: number;
  languages: string[];
  uaData: UserAgentDataHint | null;
};

export async function applyIdentityScript(context: BrowserContext, identity: DeviceIdentity): Promise<void> {
  const primaryLang = identity.locale.split("-")[0] ?? "en";
  const languages = identity.locale === primaryLang ? [identity.locale] : [identity.locale, primaryLang];
  const payload: IdentityPatchPayload = {
    platform: identity.platform,
    vendor: identity.vendor,
    webglVendor: identity.webglVendor,
    webglRenderer: identity.webglRenderer,
    hardwareConcurrency: identity.hardwareConcurrency,
    deviceMemory: identity.deviceMemory,
    maxTouchPoints: identity.maxTouchPoints,
    languages,
    uaData: identity.uaData ?? null,
  };
  await context.addInitScript((hint: IdentityPatchPayload) => {
    const define = (target: object, key: string, value: unknown) => {
      Object.defineProperty(target, key, { get: () => value, configurable: true });
    };
    const navProto = Object.getPrototypeOf(navigator) as object;
    define(navProto, "platform", hint.platform);
    define(navProto, "vendor", hint.vendor);
    define(navProto, "hardwareConcurrency", hint.hardwareConcurrency);
    define(navProto, "deviceMemory", hint.deviceMemory);
    define(navProto, "maxTouchPoints", hint.maxTouchPoints);
    define(navProto, "languages", Object.freeze([...hint.languages]));
    define(navProto, "language", hint.languages[0] ?? "en-AU");

    if (hint.uaData === null) {
      define(navProto, "userAgentData", undefined);
    } else {
      const data = hint.uaData;
      const fakeUaData = {
        brands: data.brands.map((item) => ({ ...item })),
        mobile: data.mobile,
        platform: data.platform,
        toJSON: () => ({ brands: data.brands, mobile: data.mobile, platform: data.platform }),
        getHighEntropyValues: async (keys: string[]) => {
          const full: Record<string, unknown> = {
            brands: data.brands,
            mobile: data.mobile,
            platform: data.platform,
            platformVersion: data.platformVersion,
            architecture: data.architecture,
            bitness: data.bitness,
            model: data.model,
            fullVersionList: data.brands.map((item) => ({ brand: item.brand, version: `${item.version}.0.0.0` })),
          };
          const out: Record<string, unknown> = { brands: data.brands, mobile: data.mobile, platform: data.platform };
          for (const key of keys) {
            if (key in full) out[key] = full[key];
          }
          return out;
        },
      };
      define(navProto, "userAgentData", fakeUaData);
    }

    const patchWebGL = (name: "WebGLRenderingContext" | "WebGL2RenderingContext") => {
      const ctor: unknown = Reflect.get(globalThis, name);
      if (typeof ctor !== "function") return;
      const proto: unknown = Reflect.get(ctor, "prototype");
      if (typeof proto !== "object" || proto === null) return;
      const original: unknown = Reflect.get(proto, "getParameter");
      if (typeof original !== "function") return;
      Reflect.set(proto, "getParameter", function patchedGetParameter(this: unknown, parameter: number) {
        if (parameter === 37445) return hint.webglVendor;
        if (parameter === 37446) return hint.webglRenderer;
        return Reflect.apply(original, this, [parameter]);
      });
    };
    patchWebGL("WebGLRenderingContext");
    patchWebGL("WebGL2RenderingContext");
  }, payload);
}

export class Profiles {
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  }

  file(name: string): string {
    return path.join(this.root, `${name}.json`);
  }

  existingFile(name: string): string | undefined {
    const target = this.file(name);
    return fs.existsSync(target) ? target : undefined;
  }

  async save(name: string, context: BrowserContext): Promise<void> {
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const target = this.file(name);
    const stagingFile = `${target}.tmp`;
    await context.storageState({ path: stagingFile });
    fs.chmodSync(stagingFile, 0o600);
    fs.renameSync(stagingFile, target);
  }

  list(): string[] {
    if (!fs.existsSync(this.root)) return [];
    return fs
      .readdirSync(this.root)
      .filter((entry) => entry.endsWith(".json"))
      .map((entry) => entry.slice(0, -5))
      .sort();
  }
}
