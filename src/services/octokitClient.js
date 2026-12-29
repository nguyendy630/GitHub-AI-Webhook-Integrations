const { config } = require("../config");

/** @type {Promise<import("@octokit/rest").Octokit> | null} */
let octokitPromise = null;

/**
 * Returns the shared Octokit client, created on first use.
 * @octokit/rest is ESM-only, so this CommonJS project must load it with import().
 * @returns {Promise<import("@octokit/rest").Octokit>}
 */
function getOctokit() {
    if (!octokitPromise) {
        octokitPromise = import("@octokit/rest").then(({ Octokit }) => new Octokit({
            auth: config.githubToken,
            baseUrl: config.githubApiUrl,
        }));
    }
    return octokitPromise;
}

module.exports = { getOctokit };
