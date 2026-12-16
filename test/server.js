/*
Author: Ing. Luca Gian Scaringella
GitHub: LucaCode
Copyright(c) Ing. Luca Gian Scaringella

A small server of ws and ziron-engine for the tests of the built client.
 */

const {WebSocketServer} = require('ws');
const {Transport} = require('ziron-engine');

/**
 * A server that answers the handshake like ziron-server (ConnectionReady with its ping interval)
 * unless ready is false, then the client stays connecting.
 * It sends a ping only on ping() (ziron-server sends one every ping interval) and counts the pongs.
 */
async function startServer(port = 0, pingInterval = 60000) {
    const wss = new WebSocketServer({port, host: '127.0.0.1'});
    await new Promise(resolve => wss.once('listening', resolve));
    const transports = new Set();
    const server = {
        port: wss.address().port,
        connections: 0,
        sockets: new Set(),
        ready: true,
        pongs: 0,
        /** Pings every connection. */
        ping() {for(const transport of transports) transport.sendPing();},
        /** Closes every connection with a close frame of the code. */
        closeAll(code) {for(const ws of server.sockets) ws.close(code);},
        /** Cuts every connection without a close frame (1006 on the client). */
        cutAll() {for(const ws of server.sockets) ws.terminate();},
        stop() {
            server.cutAll();
            return new Promise(resolve => wss.close(() => resolve()));
        }
    };
    wss.on('connection', (ws) => {
        server.connections++;
        server.sockets.add(ws);
        const transport = new Transport({send: (msg) => ws.send(msg), cork: (cb) => cb(),
            onPong: () => server.pongs++}, undefined, true);
        transports.add(transport);
        ws.on('close', () => {
            server.sockets.delete(ws);
            transports.delete(transport);
        });
        ws.on('message', (data, isBinary) => transport.emitMessage(isBinary ?
            data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data.toString()));
        if(server.ready) transport.transmit('#', [pingInterval, 4194304, -1]);
    });
    return server;
}

module.exports = {startServer};
