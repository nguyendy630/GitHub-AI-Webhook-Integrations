const { Queue } = require("bullmq");
const { config } = require("../config");

/** @type {Queue<import("../types").ReviewJobData>} */
const reviewQueue = new Queue("pr-review", {
    connection: config.redis,
    defaultJobOptions: {
        removeOnComplete: 1000,
        attempts: 3,
        backoff: { type: "exponential", delay: 5000 },
    },
});

module.exports = reviewQueue;
