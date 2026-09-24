// `RN_JS_ENGINE=jsc` builds the tester on JavaScriptCore (see .detoxrc.js),
// but the engine a debug bundle is transformed for is decided by Metro, from
// `jsEngine` here: Expo's dev server gives every entry request the Hermes
// transform profile unless the config says `jsc`, and that profile keeps `?.`
// and `??`, which Android's JSC cannot parse. Metro reads this in its own
// process, so it has to be started with the same variable - `make start-metro`
// restarts it when the engine it was started for differs.
module.exports = ({ config }) =>
  process.env.RN_JS_ENGINE ? { ...config, jsEngine: process.env.RN_JS_ENGINE } : config;
