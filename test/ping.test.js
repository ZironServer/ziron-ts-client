/*
Author: Ing. Luca Gian Scaringella
GitHub: LucaCode
Copyright(c) Ing. Luca Gian Scaringella

Tests of the built ping timeout (npm test builds first): how long the client waits for the next ping of the server.
 */

const {test, afterEach} = require('node:test');
const assert = require('node:assert/strict');
const {Socket} = require('../dist/index');
const {startServer} = require('./server');
const {sleep, waitUntil} = require('./wait');

const cleanups = [];
afterEach(async () => {
    while(cleanups.length) await cleanups.pop()();
});

async function serve(pingInterval) {
    const server = await startServer(0, pingInterval);
    cleanups.push(() => server.stop());
    return server;
}

/** A socket without reconnects that notes when it connected and each disconnect with its time. */
function createSocket(port, options = {}) {
    const socket = new Socket({hostname: '127.0.0.1', port, autoReconnect: {active: false}, ...options});
    socket.disconnects = [];
    socket.on('connect', () => socket.connectedAt = Date.now());
    socket.on('disconnect', (code) => socket.disconnects.push({code, at: Date.now()}));
    cleanups.push(() => socket.disconnect());
    return socket;
}

test('a server that stands for 5 s keeps its clients by default, a small pingTimeoutMultiplier drops them', async () => {
    //ziron-server pings every 8 s (its default and zation's) and drops a client
    //that sent nothing for two of them (the idleTimeout of uWS): 16 s
    const server = await serve(8000);
    const lenient = createSocket(server.port);
    //the tolerance before: one interval and 2 s (10 s)
    const strict = createSocket(server.port, {pingTimeoutMultiplier: 1.25});
    await Promise.all([lenient.connect(), strict.connect()]);
    //the server stood for 5 s: the ping comes 13 s after the last one instead of 8 s
    await sleep(13000);
    server.ping();
    await waitUntil(() => server.pongs === 1, 1000, 'No pong for the late ping.');
    assert.ok(lenient.isConnected());
    assert.deepEqual(lenient.disconnects, []);
    assert.equal(strict.disconnects.length, 1);
    assert.equal(strict.disconnects[0].code, 4000);
    const after = strict.disconnects[0].at - strict.connectedAt;
    assert.ok(after >= 9950 && after <= 10500, `The strict client let go after ${after} ms instead of 10000 ms.`);
});

test('by default the client drops a connection after two ping intervals without a ping, by its timer and by the wall clock', async () => {
    const server = await serve(200);
    //explicitly undefined keeps the default
    const socket = createSocket(server.port, {pingTimeoutMultiplier: undefined});
    await socket.connect();
    assert.equal(socket._currentPingTimeout, 400);
    const deadline = socket._pingDeadline - socket.connectedAt;
    assert.ok(deadline >= 390 && deadline <= 400, `The wall-clock deadline is in ${deadline} ms.`);
    await waitUntil(() => socket.disconnects.length === 1, 3000, 'The dead connection stayed.');
    assert.equal(socket.disconnects[0].code, 4000);
    const after = socket.disconnects[0].at - socket.connectedAt;
    assert.ok(after >= 395 && after <= 1000, `It let go after ${after} ms instead of 400 ms.`);
});

test('pingTimeoutMultiplier sets the wait for the next ping as a multiple of the interval the server told', async () => {
    const server = await serve(200);
    const socket = createSocket(server.port, {pingTimeoutMultiplier: 3});
    await socket.connect();
    assert.equal(socket._currentPingTimeout, 600);
    //pings on time keep the connection, each one renews the timer and the wall-clock deadline
    let lastPing = 0;
    for(let i = 1; i <= 5; i++) {
        await sleep(200);
        lastPing = Date.now();
        server.ping();
        await waitUntil(() => server.pongs === i, 1000, `No pong for ping ${i}.`);
        assert.ok(socket.isConnected(), `Dropped before ping ${i}.`);
    }
    const deadline = socket._pingDeadline - lastPing;
    assert.ok(deadline >= 600 && deadline <= 700, `The wall-clock deadline is ${deadline} ms after the last ping.`);
    //then the pings stop: the connection is dead
    await waitUntil(() => socket.disconnects.length === 1, 3000, 'The dead connection stayed.');
    assert.equal(socket.disconnects[0].code, 4000);
    const after = socket.disconnects[0].at - lastPing;
    assert.ok(after >= 600 && after <= 1100, `It let go ${after} ms after the last ping instead of 600 ms.`);
});

test('a huge pingTimeoutMultiplier waits as long as a timer can instead of letting go at once', async () => {
    const server = await serve(200);
    const socket = createSocket(server.port, {pingTimeoutMultiplier: Number.POSITIVE_INFINITY});
    await socket.connect();
    assert.equal(socket._currentPingTimeout, 2147483647);
    await sleep(300);
    assert.ok(socket.isConnected());
    assert.deepEqual(socket.disconnects, []);
});
