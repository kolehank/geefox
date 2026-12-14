import assert from "node:assert/strict";
import { after, test } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const server = await createServer({
  root: fileURLToPath(new URL("../", import.meta.url)), configFile: false, logLevel: "silent",
  server: { middlewareMode: true, hmr: false, watch: null },
});
after(() => server.close());
const { systemHealthStatus, watchServiceHealth } = await server.ssrLoadModule("/src/serviceHealth.ts");

test("a pending runtime stays neutral while confirmed failures remain visible", () => {
  assert.equal(systemHealthStatus(null, null, null), "pending");
  assert.equal(systemHealthStatus(true, true, null), "pending");
  assert.equal(systemHealthStatus(false, true, null), "partial");
  assert.equal(systemHealthStatus(false, false, false), "unavailable");
  assert.equal(systemHealthStatus(true, true, true), "healthy");
});

test("each service confirms consecutive misses and reports its own recovery", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let actuatorOnline = true;
  let agentOnline = false;
  t.mock.method(globalThis, "fetch", async (url) => {
    const actuator = url === "/api/actuator/health";
    return (actuator ? actuatorOnline : agentOnline)
      ? Response.json({ service: actuator ? "dscrawler-actuator" : "dscrawler-agent" })
      : Response.json({ status: "offline" }, { status: 503 });
  });
  const actuator = [], agent = [];
  const stopActuator = watchServiceHealth("actuator", online => actuator.push(online));
  const stopAgent = watchServiceHealth("agent", online => agent.push(online));
  t.after(stopActuator);
  t.after(stopAgent);
  await settle();
  assert.deepEqual(actuator, [true]);
  assert.deepEqual(agent, []);
  t.mock.timers.tick(800);
  await settle();
  assert.deepEqual(agent, [false]);
  agentOnline = true;
  t.mock.timers.tick(800);
  await settle();
  assert.deepEqual(agent, [false, true]);
  actuatorOnline = false;
  t.mock.timers.tick(1900);
  await settle();
  assert.deepEqual(actuator, [true]);
  t.mock.timers.tick(800);
  await settle();
  assert.deepEqual(actuator, [true, false]);
  actuatorOnline = true;
  t.mock.timers.tick(800);
  await settle();
  assert.deepEqual(actuator, [true, false, true]);
});

test("a waiting Actuator cannot hold up the Agent or report after monitoring stops", async (t) => {
  const pending = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", url => url === "/api/actuator/health" ? pending.promise
    : Promise.resolve(Response.json({ service: "dscrawler-agent" })));
  const actuator = [], agent = [];
  const stopActuator = watchServiceHealth("actuator", online => actuator.push(online));
  const stopAgent = watchServiceHealth("agent", online => agent.push(online));
  try {
    await settle();
    assert.deepEqual(agent, [true]);
    assert.deepEqual(actuator, []);
    stopActuator();
    pending.resolve(Response.json({ service: "dscrawler-actuator" }));
    await settle();
    assert.deepEqual(actuator, []);
  } finally {
    stopActuator();
    stopAgent();
  }
});
