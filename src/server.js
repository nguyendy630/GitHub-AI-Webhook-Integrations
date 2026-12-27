require("dotenv").config();
const { config } = require("./config");
const express = require("express");
const logger = require("./utils/logger");
const webhookHandler = require("./webhooks/handler");
const { captureRawBody, verifySignature } = require("./webhooks/verifySignature");

const app = express();

app.use(express.json({ verify: captureRawBody }));

// Health Check Endpoint.
app.get("/health", (req, res) => {
    res.status(200).json({
        status: "Healthy",
        timestamp: new Date().toISOString(),
        message: "GitHub Webhooks endpoint is live"
    });
});

// Stats Endpoint
app.get("/stats", (req, res) => {
    res.json({ message: "Stats Endpoint not implemented yet!" });
});

// Github Webhook Endpoint. Only signed requests get past verifySignature.
app.post("/api/webhooks", verifySignature, (req, res) => {
    const event = /** @type {string} */ (req.headers["x-github-event"]);
    const id = /** @type {string | undefined} */ (req.headers["x-github-delivery"]);

    // Respond immediately so GitHub does not time out.
    res.status(200).json({ message: "Webhook received", received: true });
    logger.info("Webhook verified", { event, id });

    // Not awaited: handleEvent never rejects and logs its own failures.
    webhookHandler.handleEvent(event, req.body, id);
});

// Error Handling middleware.
app.use((err, req, res, _next) => {
    logger.error("Unhandled error", { error: err.message });
    res.status(500).json({ message: "Something Went Wrong!" });
});

function start() {
    const { worker } = require("./queue/reviewWorker");

    // Graceful shutdown: close the BullMQ worker so in-flight jobs finish.
    const shutdown = (signal) => async () => {
        logger.info("Shutting down server", { signal });
        await worker.close();
        process.exit(0);
    };
    process.on("SIGINT", shutdown("SIGINT"));
    process.on("SIGTERM", shutdown("SIGTERM"));

    const onListen = () => {
        logger.info(`Server is running on port ${config.port}`, config.host ? { host: config.host } : undefined);
    };
    if (config.host) {
        app.listen(config.port, config.host, onListen);
    } else {
        app.listen(config.port, onListen);
    }
}

if (require.main === module) {
    start();
}

module.exports = { app };
