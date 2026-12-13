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

/**
 * Offline-Tests für den CDP-Broker: Port-File-Roundtrip (Temp-Verzeichnis),
 * Env-Override des Ports und Health-Check gegen einen lokalen HTTP-Server.
 * Kein Chrome, kein Daemon – nur Node-Stdlib.
 */

test("brokerPort: Default 9333, Env-Override gewinnt", () => {
	const saved = process.env.GOOGLESEARCH_CDP_PORT;
	try {
		delete process.env.GOOGLESEARCH_CDP_PORT;
		assert.equal(brokerPort(), 9333);

		process.env.GOOGLESEARCH_CDP_PORT = "9444";
		assert.equal(brokerPort(), 9444);

		// Müll/ausserhalb → zurück auf Default
		process.env.GOOGLESEARCH_CDP_PORT = "kaputt";
		assert.equal(brokerPort(), 9333);
	} finally {
		if (saved === undefined) delete process.env.GOOGLESEARCH_CDP_PORT;
		else process.env.GOOGLESEARCH_CDP_PORT = saved;
	}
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

	// Fremde pid → löschen tut's nicht
	removeBrokerPortFileIfOurs(1, file);
	assert.notEqual(await readBrokerPortFile(file), null);

	// Eigene pid → weg
	removeBrokerPortFileIfOurs(4242, file);
	assert.equal(await readBrokerPortFile(file), null);

	// pid=null löscht bedingungslos (Stale-Cleanup)
	writeBrokerPortFile(info, file);
	removeBrokerPortFileIfOurs(null, file);
	assert.equal(await readBrokerPortFile(file), null);

	// Kaputtes/fehlendes File → null, kein Throw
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
		// Ein Port, auf dem nichts lauscht → false (schnell, kein Timeout)
		assert.equal(await brokerAlive(1), false);
	} finally {
		await new Promise<void>((resolve, reject) =>
			server.close((err) => (err ? reject(err) : resolve())),
		);
	}
});