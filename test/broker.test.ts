import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as http from "node:http";
import {
	brokerAlive,
	brokerPort,
	brokerPortFile,
	brokerUrl,
	readBrokerPortFile,
	removeBrokerPortFileIfOurs,
	writeBrokerPortFile,
} from "../src/broker.js";
import { config } from "../src/config.js";

/**
 * Offline tests for the CDP broker: port-file roundtrip (temp directory),
 * port source (config) and health check against a local HTTP server.
 * No Chrome, no daemon – only Node stdlib.
 */

test("brokerPort: liefert config.cdpPort (Env-Validierung liegt in config.ts)", () => {
	// brokerPort() has been a plain view onto the loaded config since R2;
	// default/override/edge cases are covered by test/config.test.ts.
	assert.equal(brokerPort(), config.cdpPort);
	assert.equal(typeof brokerPort(), "number");
});

test("brokerPortFile/brokerUrl: Konventionen", () => {
	assert.equal(path.basename(brokerPortFile()), "cdp.json");
	assert.match(brokerPortFile(), /cdp\.json$/);
	assert.equal(brokerUrl(9333), "http://127.0.0.1:9333");
});

test("Port-File: schreiben → lesen → löschen (pid-Check)", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "broker-test-"));
	const file = path.join(dir, "cdp.json");
	const info = { port: 9333, pid: 4242, startedAt: new Date().toISOString() };

	writeBrokerPortFile(info, file);
	assert.deepEqual(await readBrokerPortFile(file), info);

	// Foreign pid → deleting doesn't work
	removeBrokerPortFileIfOurs(1, file);
	assert.notEqual(await readBrokerPortFile(file), null);

	// Own pid → gone
	removeBrokerPortFileIfOurs(4242, file);
	assert.equal(await readBrokerPortFile(file), null);

	// pid=null deletes unconditionally (stale cleanup)
	writeBrokerPortFile(info, file);
	removeBrokerPortFileIfOurs(null, file);
	assert.equal(await readBrokerPortFile(file), null);

	// Broken/missing file → null, no throw
	assert.equal(await readBrokerPortFile(path.join(dir, "gibts-nicht.json")), null);
	await fs.writeFile(file, "{kein json");
	assert.equal(await readBrokerPortFile(file), null);

	await fs.rm(dir, { recursive: true, force: true });
});

test("brokerAlive: lokaler Server antwortet, leerer Port nicht", async () => {
	const server = http.createServer((_req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ Browser: "Chrome/x", webSocketDebuggerUrl: "ws://…" }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	assert.ok(addr && typeof addr === "object");
	const port = addr.port;

	try {
		assert.equal(await brokerAlive(port), true);
		// A port nothing listens on → false (fast, no timeout)
		assert.equal(await brokerAlive(1), false);
	} finally {
		await new Promise<void>((resolve, reject) =>
			server.close((err) => (err ? reject(err) : resolve())),
		);
	}
});