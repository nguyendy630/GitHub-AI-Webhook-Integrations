const crypto = require("node:crypto");
const { config } = require("../config");
const logger = require("../utils/logger");

/**
 * True when `signature` is GitHub's `sha256=<hex>` HMAC of `rawBody` under
 * `secret`. Compares in constant time; any malformed input is a mismatch.
 * @param {string} secret
 * @param {Buffer} rawBody
 * @param {string} signature
 * @returns {boolean}
 */
function isValidSignature(secret, rawBody, signature) {
    const expected = Buffer.from(
        "sha256=" + crypto.createHmac("sha256", secret).update(rawBody).digest("hex"),
    );
    const received = Buffer.from(signature);
    return received.length === expected.length && crypto.timingSafeEqual(received, expected);
}

/**
 * express.json() `verify` hook. Keeps the exact bytes GitHub signed, since
 * re-serialized JSON would not match the HMAC.
 * @param {import("http").IncomingMessage & {rawBody?: Buffer}} req
 * @param {import("http").ServerResponse} _res
 * @param {Buffer} buf
 */
function captureRawBody(req, _res, buf) {
    req.rawBody = buf;
}

/**
 * Express middleware that admits only requests carrying a valid GitHub
 * HMAC-SHA256 signature over the raw body. Responds 400 for missing headers
 * and 401 for a bad signature; otherwise calls next().
 * @param {import("express").Request & {rawBody?: Buffer}} req
 * @param {import("express").Response} res
 * @param {import("express").NextFunction} next
 */
function verifySignature(req, res, next) {
    const signature = req.headers["x-hub-signature-256"];
    const event = req.headers["x-github-event"];
    const id = req.headers["x-github-delivery"];

    if (typeof signature !== "string" || !signature) {
        logger.warn("Missing signature header", { event, id });
        res.status(400).json({ message: "Missing signature header" });
        return;
    }

    if (typeof event !== "string" || !event) {
        logger.warn("Missing event header", { id });
        res.status(400).json({ message: "Missing event header" });
        return;
    }

    if (!isValidSignature(config.githubWebhookSecret, req.rawBody ?? Buffer.alloc(0), signature)) {
        logger.warn("Invalid webhook signature", { event, id });
        res.status(401).json({ message: "Invalid signature, not processing" });
        return;
    }

    next();
}

module.exports = { captureRawBody, verifySignature };
