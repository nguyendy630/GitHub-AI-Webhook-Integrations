// The only module that reads process.env. Everything else requires `config`.
// The entry point must load .env (dotenv) before anything requires this file.

const REQUIRED = {
    githubWebhookSecret: "GH_WEBHOOK",
    githubToken: "GH_TOKEN",
    openaiApiKey: "OPENAI_API_KEY",
};

const DEFAULT_REDIS_URL = "redis://localhost:6379";
const DEFAULT_GITHUB_API_URL = "https://api.github.com";
const DEFAULT_REVIEW_MODEL = "gpt-5.4-nano";
const ALLOWED_REDIS_PROTOCOLS = new Set(["redis:", "rediss:"]);

function decodeOrRaw(value) {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

/**
 * Parses a Redis URL into ioredis connection options.
 * @param {string|URL} value
 * @returns {{host: string, port: number, db?: number, tls?: object, username?: string, password?: string}}
 */
function parseRedisUrl(value) {
    let url;

    try {
        url = value instanceof URL ? value : new URL(value);
    } catch {
        throw new Error("Invalid REDIS_URL: URL could not be parsed.");
    }

    if (!ALLOWED_REDIS_PROTOCOLS.has(url.protocol)) {
        throw new Error(`Invalid REDIS_URL: Unsupported protocol "${url.protocol}".`);
    }

    if (!url.hostname) {
        throw new Error("Invalid REDIS_URL: Hostname is required.");
    }

    let port;

    if (url.port) {
        port = Number(url.port);

        if (isNaN(port)) {
            throw new Error("Invalid REDIS_URL: Port must be a number.");
        }

        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw new Error("Invalid REDIS_URL: Port must be between 1 and 65535.");
        }
    } else {
        port = url.protocol === "rediss:" ? 6380 : 6379;
    }

    const database = url.pathname.replace(/^\//, "");

    if (database !== "" && !/^\d+$/.test(database)) {
        throw new Error("Invalid REDIS_URL: Database must be a non-negative integer.");
    }

    return {
        host: url.hostname,
        port,
        ...(database !== "" && { db: Number(database) }),
        ...(url.protocol === "rediss:" && { tls: {} }),
        ...(url.username !== "" && { username: decodeOrRaw(url.username) }),
        ...(url.password !== "" && { password: decodeOrRaw(url.password) }),
    };
}

function optional(env, name) {
    const value = typeof env[name] === "string" ? env[name].trim() : "";
    return value || null;
}

/**
 * Validates an environment and returns the app config. Throws one error
 * naming every missing required variable.
 * @param {object} env
 */
function parseConfig(env) {
    const missing = Object.values(REQUIRED).filter((name) => !optional(env, name));
    if (missing.length > 0) {
        throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
    }

    return Object.freeze({
        port: Number(optional(env, "PORT") || 3000),
        host: optional(env, "HOST"),
        logLevel: optional(env, "LOG_LEVEL") || "info",
        githubWebhookSecret: /** @type {string} */ (optional(env, REQUIRED.githubWebhookSecret)),
        githubToken: /** @type {string} */ (optional(env, REQUIRED.githubToken)),
        githubApiUrl: optional(env, "GH_API_URL") || DEFAULT_GITHUB_API_URL,
        githubBotLogin: optional(env, "GH_BOT_LOGIN"),
        openaiApiKey: /** @type {string} */ (optional(env, REQUIRED.openaiApiKey)),
        reviewModel: optional(env, "REVIEW_MODEL") || DEFAULT_REVIEW_MODEL,
        redis: Object.freeze(parseRedisUrl(optional(env, "REDIS_URL") || DEFAULT_REDIS_URL)),
    });
}

module.exports = {
    config: parseConfig(process.env),
    parseConfig,
    parseRedisUrl,
};
