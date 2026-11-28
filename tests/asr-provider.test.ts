/**
 * ASR provider resolution (src/shared/asr-provider.ts) — PURE: no electron, no
 * fs, no network. Settings + env in, provider/endpoints/model/hosting out.
 * Policy under test: env wins per field; external without a URL is REFUSED
 * (never falls back to local); external without a key only WARNS.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_LOCAL_MODEL,
  asrRequestHeaders,
  parseAsrUrls,
  resolveAsrProvider,
} from "../src/shared/asr-provider";

const NO_ENV = {};

describe("resolveAsrProvider — defaults (today's behavior)", () => {
  it("nothing configured → local, hosted, :8701, large-v3-turbo, no ?model=", () => {
    const c = resolveAsrProvider({}, NO_ENV);
    expect(c.provider).toBe("local");
    expect(c.providerSource).toBe("default");
    expect(c.hostLocal).toBe(true);
    expect(c.port).toBe(8701);
    expect(c.model).toBe(DEFAULT_LOCAL_MODEL);
    expect(c.modelSource).toBe("default");
    expect(c.error).toBeNull();
    expect(c.warnings).toEqual([]);
    expect(c.apiKey).toBeNull();
    expect(c.endpoints).toEqual([
      {
        name: "local",
        baseUrl: "http://127.0.0.1:8701",
        health: "http://127.0.0.1:8701/health",
        transcribe: "http://127.0.0.1:8701/v1/transcribe",
        modelStatus: "http://127.0.0.1:8701/v1/model-status",
      },
    ]);
  });

  it("null/undefined settings are treated as empty", () => {
    expect(resolveAsrProvider(null, NO_ENV).provider).toBe("local");
    expect(resolveAsrProvider(undefined, NO_ENV).provider).toBe("local");
  });

  it("VOICECAST_ASR_PORT moves BOTH the client endpoint and the hosted port", () => {
    const c = resolveAsrProvider({}, { VOICECAST_ASR_PORT: "8799" });
    expect(c.port).toBe(8799);
    expect(c.endpoints[0].health).toBe("http://127.0.0.1:8799/health");
  });

  it("invalid port → 8701 with a warning", () => {
    for (const p of ["abc", "0", "70000", "87.5"]) {
      const c = resolveAsrProvider({}, { VOICECAST_ASR_PORT: p });
      expect(c.port).toBe(8701);
      expect(c.warnings.join()).toMatch(/VOICECAST_ASR_PORT/);
    }
  });
});

describe("resolveAsrProvider — host switch stays orthogonal", () => {
  it("settings asrHost:false → local but not hosted (settings source)", () => {
    const c = resolveAsrProvider({ asrHost: false }, NO_ENV);
    expect(c.provider).toBe("local");
    expect(c.hostLocal).toBe(false);
    expect(c.hostSwitch).toEqual({ enabled: false, source: "settings" });
    expect(c.endpoints).toHaveLength(1); // client still targets the port (an adopted service may answer)
  });

  it("VOICECAST_ASR_HOST=0 beats settings asrHost:true", () => {
    const c = resolveAsrProvider({ asrHost: true }, { VOICECAST_ASR_HOST: "0" });
    expect(c.hostLocal).toBe(false);
    expect(c.hostSwitch.source).toBe("env");
  });

  it("external never hosts, even with the switch on", () => {
    const c = resolveAsrProvider({ asrHost: true, asrProvider: "external", asrUrls: ["https://asr.example"] }, NO_ENV);
    expect(c.hostLocal).toBe(false);
    expect(c.hostSwitch.enabled).toBe(true);
  });
});

describe("resolveAsrProvider — precedence: env wins per field", () => {
  const extSettings = {
    asrProvider: "external",
    asrUrls: ["settings|https://settings.example"],
    asrApiKey: "settings-key",
    asrModel: "settings-model",
  };

  it("settings alone select external (source settings)", () => {
    const c = resolveAsrProvider(extSettings, NO_ENV);
    expect(c.provider).toBe("external");
    expect(c.providerSource).toBe("settings");
    expect(c.endpoints.map((e) => e.name)).toEqual(["settings"]);
    expect(c.apiKey).toBe("settings-key");
    expect(c.model).toBe("settings-model");
    expect(c.modelSource).toBe("settings");
    expect(c.endpoints[0].transcribe).toBe("https://settings.example/v1/transcribe?model=settings-model");
  });

  it("legacy: VOICECAST_ASR_URLS alone still means external + not hosting", () => {
    const c = resolveAsrProvider({}, { VOICECAST_ASR_URLS: "box|http://10.0.0.5:8701" });
    expect(c.provider).toBe("external");
    expect(c.providerSource).toBe("env");
    expect(c.hostLocal).toBe(false);
    expect(c.endpoints[0]).toMatchObject({ name: "box", health: "http://10.0.0.5:8701/health" });
  });

  it("VOICE_ASR_URLS is the legacy fallback; VOICECAST_ASR_URLS wins over it", () => {
    expect(resolveAsrProvider({}, { VOICE_ASR_URLS: "http://a:1" }).endpoints[0].baseUrl).toBe("http://a:1");
    const both = resolveAsrProvider({}, { VOICE_ASR_URLS: "http://a:1", VOICECAST_ASR_URLS: "http://b:2" });
    expect(both.endpoints.map((e) => e.baseUrl)).toEqual(["http://b:2"]);
  });

  it("env URLs beat settings asrProvider=local (and the override is reported)", () => {
    const c = resolveAsrProvider({ asrProvider: "local" }, { VOICECAST_ASR_URLS: "https://env.example" });
    expect(c.provider).toBe("external");
    expect(c.providerSource).toBe("env");
    expect(c.warnings.join()).toMatch(/asrProvider="local" overridden by env/);
  });

  it("env URLs/key/model beat the settings ones, field by field", () => {
    const c = resolveAsrProvider(extSettings, {
      VOICECAST_ASR_URLS: "env|https://env.example",
      VOICECAST_ASR_KEY: "env-key",
      VOICECAST_ASR_MODEL: "env-model",
    });
    expect(c.endpoints.map((e) => e.name)).toEqual(["env"]);
    expect(c.apiKey).toBe("env-key");
    expect(c.model).toBe("env-model");
    expect(c.modelSource).toBe("env");
  });

  it("env key only → settings URLs + env key (per-field, not all-or-nothing)", () => {
    const c = resolveAsrProvider(extSettings, { VOICECAST_ASR_KEY: "env-key" });
    expect(c.endpoints.map((e) => e.name)).toEqual(["settings"]);
    expect(c.apiKey).toBe("env-key");
    expect(c.providerSource).toBe("settings");
  });

  it("VOICECAST_ASR_PROVIDER=local beats settings external and ignores env URLs with a warning", () => {
    const c = resolveAsrProvider(extSettings, {
      VOICECAST_ASR_PROVIDER: "local",
      VOICECAST_ASR_URLS: "https://env.example",
    });
    expect(c.provider).toBe("local");
    expect(c.providerSource).toBe("env");
    expect(c.hostLocal).toBe(true);
    expect(c.apiKey).toBeNull(); // never send a key to the local service
    expect(c.endpoints[0].baseUrl).toBe("http://127.0.0.1:8701");
    expect(c.warnings.join()).toMatch(/ignored: VOICECAST_ASR_PROVIDER=local/);
  });

  it("VOICECAST_ASR_PROVIDER is case/space tolerant", () => {
    expect(resolveAsrProvider({}, { VOICECAST_ASR_PROVIDER: " LOCAL " }).provider).toBe("local");
  });

  it("empty env values count as unset", () => {
    const c = resolveAsrProvider(extSettings, { VOICECAST_ASR_PROVIDER: "", VOICECAST_ASR_URLS: "  ", VOICECAST_ASR_KEY: "" });
    expect(c.providerSource).toBe("settings");
    expect(c.apiKey).toBe("settings-key");
  });
});

describe("resolveAsrProvider — model", () => {
  it("local: VOICE_ASR_MODEL (legacy backend var) is honored and requested on the wire", () => {
    const c = resolveAsrProvider({ asrModel: "small" }, { VOICE_ASR_MODEL: "medium" });
    expect(c.model).toBe("medium");
    expect(c.modelSource).toBe("env");
    expect(c.endpoints[0].transcribe).toBe("http://127.0.0.1:8701/v1/transcribe?model=medium");
    expect(c.endpoints[0].modelStatus).toBe("http://127.0.0.1:8701/v1/model-status?model=medium");
  });

  it("VOICECAST_ASR_MODEL beats VOICE_ASR_MODEL", () => {
    expect(resolveAsrProvider({}, { VOICE_ASR_MODEL: "medium", VOICECAST_ASR_MODEL: "base" }).model).toBe("base");
  });

  it("external: VOICE_ASR_MODEL is NOT applied (it only ever configured our spawned backend)", () => {
    const c = resolveAsrProvider({}, { VOICECAST_ASR_URLS: "https://e.example", VOICE_ASR_MODEL: "medium" });
    expect(c.model).toBeNull();
    expect(c.endpoints[0].transcribe).toBe("https://e.example/v1/transcribe");
  });

  it("external with no model → null (server default), no ?model=", () => {
    const c = resolveAsrProvider({ asrProvider: "external", asrUrls: ["https://e.example"] }, NO_ENV);
    expect(c.model).toBeNull();
    expect(c.modelSource).toBe("default");
  });

  it("model names are URL-encoded (HF repo ids / paths)", () => {
    const c = resolveAsrProvider({ asrModel: "org/whisper pt&x" }, NO_ENV);
    expect(c.endpoints[0].transcribe).toBe(
      "http://127.0.0.1:8701/v1/transcribe?model=org%2Fwhisper%20pt%26x",
    );
  });

  it("blank/non-string settings model falls back to the default", () => {
    expect(resolveAsrProvider({ asrModel: "  " }, NO_ENV).model).toBe(DEFAULT_LOCAL_MODEL);
    expect(resolveAsrProvider({ asrModel: 42 as unknown as string }, NO_ENV).model).toBe(DEFAULT_LOCAL_MODEL);
  });
});

describe("resolveAsrProvider — misconfiguration: refuse, never fall back to local", () => {
  const refused = (c: ReturnType<typeof resolveAsrProvider>) => {
    expect(c.error).toBeTruthy();
    expect(c.endpoints).toEqual([]);
    expect(c.hostLocal).toBe(false);
    expect(c.apiKey).toBeNull();
  };

  it("external (settings) with no URL → refused", () => {
    const c = resolveAsrProvider({ asrProvider: "external", asrApiKey: "k" }, NO_ENV);
    refused(c);
    expect(c.provider).toBe("external");
    expect(c.error).toMatch(/no URL is configured.*no fallback to local/);
  });

  it("external (env provider) with no URL → refused even though settings would host", () => {
    const c = resolveAsrProvider({ asrHost: true }, { VOICECAST_ASR_PROVIDER: "external" });
    refused(c);
    expect(c.providerSource).toBe("env");
  });

  it("external with only invalid URLs → refused, warnings explain why", () => {
    const c = resolveAsrProvider(
      { asrProvider: "external", asrUrls: ["not a url", "ftp://x.example", "file:///tmp/a"] },
      NO_ENV,
    );
    refused(c);
    expect(c.warnings).toHaveLength(3);
  });

  it("env URLs that are all invalid → refused with the env-specific message", () => {
    const c = resolveAsrProvider({}, { VOICECAST_ASR_URLS: "nope, also nope" });
    refused(c);
    expect(c.error).toMatch(/VOICECAST_ASR_URLS has no valid/);
  });

  it("unknown provider (env or settings) → refused, provider null", () => {
    for (const c of [
      resolveAsrProvider({ asrProvider: "openai" }, NO_ENV),
      resolveAsrProvider({}, { VOICECAST_ASR_PROVIDER: "extrenal" }),
    ]) {
      refused(c);
      expect(c.provider).toBeNull();
      expect(c.error).toMatch(/unknown ASR provider/);
    }
  });

  it("external with a URL but NO key → usable, with a warning (keyless LAN endpoints are legit)", () => {
    const c = resolveAsrProvider({ asrProvider: "external", asrUrls: ["http://10.0.0.5:8701"] }, NO_ENV);
    expect(c.error).toBeNull();
    expect(c.endpoints).toHaveLength(1);
    expect(c.apiKey).toBeNull();
    expect(c.warnings.join()).toMatch(/without a key/);
  });
});

describe("resolveAsrProvider — secrets hygiene", () => {
  it("the key never appears in warnings, errors or endpoint names/URLs", () => {
    const key = "sk-SECRET-123";
    const c = resolveAsrProvider(
      { asrProvider: "external", asrApiKey: key, asrUrls: ["http://remote.example", "bad url"] },
      NO_ENV,
    );
    const visible = JSON.stringify({ w: c.warnings, e: c.error, ep: c.endpoints });
    expect(visible).not.toContain(key);
  });

  it("key over plain http to a non-loopback host → warning; https / loopback → none", () => {
    const env = { VOICECAST_ASR_KEY: "k" };
    expect(resolveAsrProvider({}, { ...env, VOICECAST_ASR_URLS: "http://remote.example" }).warnings.join()).toMatch(
      /plain http/,
    );
    for (const u of ["https://remote.example", "http://127.0.0.1:9000", "http://localhost:9000", "http://[::1]:9000"]) {
      expect(resolveAsrProvider({}, { ...env, VOICECAST_ASR_URLS: u }).warnings).toEqual([]);
    }
  });

  it("asrRequestHeaders: bearer only for external with a key", () => {
    expect(asrRequestHeaders({ provider: "external", apiKey: "k" })).toEqual({ Authorization: "Bearer k" });
    expect(asrRequestHeaders({ provider: "external", apiKey: null })).toEqual({});
    expect(asrRequestHeaders({ provider: "local", apiKey: "k" })).toEqual({});
  });
});

describe("parseAsrUrls", () => {
  it("keeps order, trims, strips trailing slashes, name|url and bare url", () => {
    expect(parseAsrUrls(" a|http://h1:1/ , http://h2:2/base// ")).toEqual([
      { name: "a", baseUrl: "http://h1:1" },
      { name: "http://h2:2/base", baseUrl: "http://h2:2/base" },
    ]);
  });

  it("accepts the settings array form and skips non-strings", () => {
    expect(parseAsrUrls(["https://x.example", 7 as unknown as string, ""])).toEqual([
      { name: "https://x.example", baseUrl: "https://x.example" },
    ]);
  });

  it("drops credentialed URLs without echoing the password", () => {
    const w: string[] = [];
    expect(parseAsrUrls("https://user:hunter2@x.example", w)).toEqual([]);
    expect(w.join()).toMatch(/embedded credentials/);
    expect(w.join()).not.toContain("hunter2");
  });

  it("invalid entries don't echo their raw text (may contain secrets)", () => {
    const w: string[] = [];
    parseAsrUrls("token=abc123 not-a-url", w);
    expect(w.join()).not.toContain("abc123");
  });

  it("undefined → []", () => {
    expect(parseAsrUrls(undefined)).toEqual([]);
  });
});

describe("resolveAsrProvider — api (adapter) selection", () => {
  const ext = { asrProvider: "external", asrUrls: ["https://asr.example"] };

  it("default api is voicecast, everywhere (local and external)", () => {
    expect(resolveAsrProvider({}, {})).toMatchObject({ api: "voicecast", apiSource: "default" });
    expect(resolveAsrProvider(ext, {})).toMatchObject({ api: "voicecast", apiSource: "default" });
  });

  it("settings asrApi=openai on external → openai endpoints, whisper-1 default, no model-status", () => {
    const c = resolveAsrProvider({ ...ext, asrApi: "openai" }, {});
    expect(c).toMatchObject({ provider: "external", api: "openai", apiSource: "settings", model: "whisper-1" });
    expect(c.endpoints[0]).toEqual({
      name: "https://asr.example",
      baseUrl: "https://asr.example",
      health: "https://asr.example/v1/models",
      transcribe: "https://asr.example/v1/audio/transcriptions",
      modelStatus: null,
    });
  });

  it("openai URL may already end in /v1 (SDK base_url style) — never /v1/v1", () => {
    const c = resolveAsrProvider({}, { VOICECAST_ASR_URLS: "https://api.openai.com/v1/", VOICECAST_ASR_API: "openai" });
    expect(c.endpoints[0].transcribe).toBe("https://api.openai.com/v1/audio/transcriptions");
    expect(c.endpoints[0].health).toBe("https://api.openai.com/v1/models");
  });

  it("env VOICECAST_ASR_API beats settings asrApi (both directions)", () => {
    expect(resolveAsrProvider({ ...ext, asrApi: "openai" }, { VOICECAST_ASR_API: "voicecast" })).toMatchObject({
      api: "voicecast",
      apiSource: "env",
    });
    expect(resolveAsrProvider(ext, { VOICECAST_ASR_API: "OpenAI" })).toMatchObject({ api: "openai", apiSource: "env" });
  });

  it("legacy env URLs + VOICECAST_ASR_API=openai → external openai", () => {
    const c = resolveAsrProvider({}, { VOICECAST_ASR_URLS: "https://x.example", VOICECAST_ASR_API: "openai" });
    expect(c).toMatchObject({ provider: "external", api: "openai", error: null });
  });

  it("api=openai with NO provider chosen → refused (never silently runs the local model)", () => {
    const c = resolveAsrProvider({ asrApi: "openai", asrApiKey: "k" }, {});
    expect(c.error).toMatch(/needs an external provider.*refusing rather than running the local model/);
    expect(c.hostLocal).toBe(false);
    expect(c.endpoints).toEqual([]);
    expect(c.api).toBe("openai");
  });

  it("EXPLICIT provider=local + api=openai → local wins, api ignored with a warning", () => {
    const c = resolveAsrProvider({ asrApi: "openai" }, { VOICECAST_ASR_PROVIDER: "local" });
    expect(c).toMatchObject({ provider: "local", api: "voicecast", hostLocal: true, error: null });
    expect(c.warnings.join()).toMatch(/settings asrApi="openai" ignored: provider is local/);
  });

  it("unknown api value → refused, api null", () => {
    for (const c of [
      resolveAsrProvider({ ...ext, asrApi: "whisper.cpp" }, {}),
      resolveAsrProvider(ext, { VOICECAST_ASR_API: "opanai" }),
    ]) {
      expect(c.error).toMatch(/unknown ASR api/);
      expect(c.api).toBeNull();
      expect(c.endpoints).toEqual([]);
    }
  });

  it("openai model: settings/env override whisper-1; gpt-4o* warns about verbose_json", () => {
    expect(resolveAsrProvider({ ...ext, asrApi: "openai", asrModel: "Systran/faster-whisper-small" }, {}).model).toBe(
      "Systran/faster-whisper-small",
    );
    const c = resolveAsrProvider({ ...ext, asrApi: "openai" }, { VOICECAST_ASR_MODEL: "gpt-4o-transcribe" });
    expect(c.model).toBe("gpt-4o-transcribe");
    expect(c.warnings.join()).toMatch(/may not support response_format=verbose_json/);
  });

  it("openai without URL is refused like any external", () => {
    const c = resolveAsrProvider({ asrProvider: "external", asrApi: "openai", asrApiKey: "k" }, {});
    expect(c.error).toMatch(/no URL is configured/);
  });
});

describe("resolveAsrProvider — language", () => {
  const ext = { asrProvider: "external", asrUrls: ["https://asr.example"] };

  it("unset → null, nothing on the wire: URLs byte-identical to the no-language config", () => {
    const c = resolveAsrProvider({ asrModel: "medium" }, {});
    expect(c).toMatchObject({ language: null, languageSource: "default" });
    expect(c.endpoints[0].transcribe).toBe("http://127.0.0.1:8701/v1/transcribe?model=medium");
    expect(resolveAsrProvider({}, {}).endpoints[0].transcribe).toBe("http://127.0.0.1:8701/v1/transcribe");
  });

  it("pt on voicecast → ?language=pt and the service's Portuguese prompt is left alone", () => {
    const c = resolveAsrProvider({ asrLanguage: "pt" }, {});
    expect(c).toMatchObject({ language: "pt", languageSource: "settings" });
    expect(c.endpoints[0].transcribe).toBe("http://127.0.0.1:8701/v1/transcribe?language=pt");
  });

  it("non-pt on voicecast → ?language=xx AND empty initial_prompt (switches the Portuguese prompt off)", () => {
    const c = resolveAsrProvider({ asrLanguage: "en", asrModel: "medium" }, {});
    expect(c.endpoints[0].transcribe).toBe(
      "http://127.0.0.1:8701/v1/transcribe?model=medium&language=en&initial_prompt=",
    );
    // model-status is about the model only
    expect(c.endpoints[0].modelStatus).toBe("http://127.0.0.1:8701/v1/model-status?model=medium");
  });

  it("auto on voicecast → ?language=auto (the service's auto-detect) without the Portuguese prompt", () => {
    expect(resolveAsrProvider({ asrLanguage: "auto" }, {}).endpoints[0].transcribe).toBe(
      "http://127.0.0.1:8701/v1/transcribe?language=auto&initial_prompt=",
    );
  });

  it("drives external voicecast endpoints too", () => {
    expect(resolveAsrProvider({ ...ext, asrLanguage: "es" }, {}).endpoints[0].transcribe).toBe(
      "https://asr.example/v1/transcribe?language=es&initial_prompt=",
    );
  });

  it("openai: language never goes in the URL (it's a form field)", () => {
    const c = resolveAsrProvider({ ...ext, asrApi: "openai", asrLanguage: "pt" }, {});
    expect(c.language).toBe("pt");
    expect(c.endpoints[0].transcribe).toBe("https://asr.example/v1/audio/transcriptions");
  });

  it("env VOICECAST_ASR_LANGUAGE beats settings asrLanguage", () => {
    expect(resolveAsrProvider({ asrLanguage: "pt" }, { VOICECAST_ASR_LANGUAGE: "en" })).toMatchObject({
      language: "en",
      languageSource: "env",
    });
  });

  it("names, locales and case are normalized to the ISO code", () => {
    for (const v of ["Portuguese", "pt-BR", "PT", " pt_br "]) {
      expect(resolveAsrProvider({ asrLanguage: v }, {}).language).toBe("pt");
    }
    expect(resolveAsrProvider({}, { VOICECAST_ASR_LANGUAGE: "AUTO" }).language).toBe("auto");
  });

  it("blank values count as unset", () => {
    expect(resolveAsrProvider({ asrLanguage: "  " }, { VOICECAST_ASR_LANGUAGE: "" }).language).toBeNull();
  });

  it("unknown language → refused (never silently becomes auto-detect)", () => {
    for (const c of [
      resolveAsrProvider({ asrLanguage: "brazilian" }, {}),
      resolveAsrProvider(ext, { VOICECAST_ASR_LANGUAGE: "xx" }),
    ]) {
      expect(c.error).toMatch(/unknown ASR language/);
      expect(c.endpoints).toEqual([]);
      expect(c.hostLocal).toBe(false);
      expect(c.language).toBeNull();
    }
    expect(resolveAsrProvider(ext, { VOICECAST_ASR_LANGUAGE: "xx" }).error).toMatch(/VOICECAST_ASR_LANGUAGE/);
  });

  it("local: warns when it overrides a different VOICE_ASR_LANGUAGE service default", () => {
    const c = resolveAsrProvider({ asrLanguage: "en" }, { VOICE_ASR_LANGUAGE: "pt" });
    expect(c.warnings.join()).toMatch(/VOICE_ASR_LANGUAGE="pt".*overridden per request by language "en"/);
    expect(resolveAsrProvider({ asrLanguage: "pt" }, { VOICE_ASR_LANGUAGE: "pt" }).warnings).toEqual([]);
  });
});

describe("parseAsrUrls — default names never carry the query", () => {
  it("a token in the query stays in baseUrl (requests) but not in the name (logs/errors/spans)", () => {
    expect(parseAsrUrls("https://asr.example/v1?token=SECRET#x")).toEqual([
      { name: "https://asr.example/v1", baseUrl: "https://asr.example/v1?token=SECRET#x" },
    ]);
  });
});
