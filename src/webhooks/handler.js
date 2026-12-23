const logger = require("../utils/logger");
const reviewQueue = require("../queue/reviewQueue");

/**
 * Handles a verified webhook event. It runs after the 200 response has gone
 * to GitHub, so it never rejects: every failure is logged here and nowhere else.
 * @param {string} eventType
 * @param {object} payload
 * @param {string} [deliveryId]
 * @returns {Promise<void>}
 */
async function handleEvent(eventType, payload, deliveryId) {
    try {
        await routeEvent(eventType, payload);
        logger.info("Webhook event handled", { eventType, deliveryId });
    } catch (error) {
        logger.error("Error handling webhook event", { eventType, deliveryId, error: error.message });
    }
}

/**
 * Dispatches a webhook event to its handler.
 * @param {string} eventType
 * @param {object} payload
 */
async function routeEvent(eventType, payload) {
    logger.info("Processing webhook event", {
        eventType,
        action: payload.action,
    });

    switch (eventType) {
        case "pull_request":
            logger.info("Pull request event received")
            await handlePullRequest(payload);
            break;

        case "pull_request_review":
            logger.info("Pull request review event received")
            await handlePullRequestReview(payload);
            break;

        case "push":
            logger.info("Push event received (not processing yet)");
            break;

        case "ping":
            logger.info("Ping event received from GitHub");
            break;

        default:
            logger.info("Unhandled event type", { eventType });
    }
}

/**
 * Handles pull request events.
 * @param {object} payload
 */
async function handlePullRequest(payload) {
    const { action, pull_request, repository } = payload;

    logger.info("Handling pull request event", {
        action,
        prNumber: pull_request.number,
        repo: repository.full_name,
    });

    const relevantActions = ["opened", "synchronize", "reopened"];
    if (!relevantActions.includes(action)) {
        logger.info("Ignoring PR action", { action });
        return;
    }

    const prInfo = {
        number: pull_request.number,
        title: pull_request.title,
        body: pull_request.body,
        repoName: repository.name,
        repoOwner: repository.owner.login,
    };

    await queueReview(prInfo);
}

/**
 * Handles pull request review events.
 * @param {object} payload
 */
async function handlePullRequestReview(payload) {
    const { review, pull_request } = payload;

    logger.info("Review submitted", {
        prNumber: pull_request.number,
        reviewer: review.user.login,
        state: review.state,
    });

    // TODO: Store this for training data collection
}

/**
 * Enqueues a PR review job.
 * @param {object} prInfo
 */
async function queueReview(prInfo) {
    logger.info("Queueing PR for review", {
        number: prInfo.number,
        repo: prInfo.repoName,
        owner: prInfo.repoOwner,
    });

    try {
        await reviewQueue.add("review", {
            owner: prInfo.repoOwner,
            repo: prInfo.repoName,
            prNumber: prInfo.number,
        });
    } catch (error) {
        logger.error("Failed to enqueue PR review job", {
            owner: prInfo.repoOwner,
            repo: prInfo.repoName,
            prNumber: prInfo.number,
            error,
        });
        throw error;
    }

    logger.info("PR review job enqueued", {
        pr: prInfo.number,
        repo: prInfo.repoName,
    });
}

module.exports = {
    handleEvent,
    queueReview,
};
