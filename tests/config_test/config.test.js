const { parseConfig, parseRedisUrl } = require("../../src/config");

const REQUIRED_ENV = { GH_WEBHOOK: "secret", GH_TOKEN: "token", OPENAI_API_KEY: "key" };

describe("parseConfig", () => {
    it("names every missing required variable in one error", () => {
        expect(() => parseConfig({ GH_TOKEN: "token" })).toThrow(
            "Missing required environment variables: GH_WEBHOOK, OPENAI_API_KEY",
        );
    });

    it("treats blank values as missing", () => {
        expect(() => parseConfig({ ...REQUIRED_ENV, GH_TOKEN: "  " })).toThrow("GH_TOKEN");
    });

    it("applies defaults for optional variables", () => {
        expect(parseConfig(REQUIRED_ENV)).toMatchObject({
            port: 3000,
            host: null,
            logLevel: "info",
            githubBotLogin: null,
            reviewModel: "gpt-5.4-nano",
            redis: { host: "localhost", port: 6379 },
        });
    });

    it("reads HOST as the bind address", () => {
        expect(parseConfig({ ...REQUIRED_ENV, HOST: "127.0.0.1" }).host).toBe("127.0.0.1");
    });

    it("trims GH_BOT_LOGIN and reads REVIEW_MODEL", () => {
        expect(parseConfig({ ...REQUIRED_ENV, GH_BOT_LOGIN: " review-bot[bot] ", REVIEW_MODEL: "custom-model" }))
            .toMatchObject({ githubBotLogin: "review-bot[bot]", reviewModel: "custom-model" });
    });
});

describe("parseRedisUrl", () => {

    it.each([
        ["redis://example.com", 6379, undefined],
        ["rediss://example.com", 6380, {}],
    ])("parses %s with the expected defaults", (value, port, tls) => {
        expect(parseRedisUrl(value)).toEqual({
            host: "example.com",
            port,
            ...(tls && { tls }),
        });
    });

    it("decodes URL-encoded credentials for ioredis", () => {
        expect(parseRedisUrl("redis://user%40name:p%40ss%2Fword@example.com")).toMatchObject({
            username: "user@name",
            password: "p@ss/word",
        });
    });

    it("keeps malformed encoded credentials when decoding fails", () => {
        expect(parseRedisUrl("redis://user:%E0%A4%A@example.com")).toMatchObject({
            username: "user",
            password: "%E0%A4%A",
        });
    });

    it.each([
        "http://example.com:6379",
        "redis:///",
        "redis://example.com:notaport",
        "redis://example.com:-1",
        "redis://example.com:0",
        "redis://example.com:65536",
    ])("rejects invalid URL %s", (value) => {
        expect(() => parseRedisUrl(value)).toThrow("Invalid REDIS_URL");
    });
});
