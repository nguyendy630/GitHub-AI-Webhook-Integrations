// Required config values for tests. src/config.js validates these at require time.
process.env.GH_WEBHOOK = process.env.GH_WEBHOOK || "test-webhook-secret";
process.env.GH_TOKEN = process.env.GH_TOKEN || "test-token";
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || "test-openai-key";
