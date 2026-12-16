/*
Author: Ing. Luca Gian Scaringella
GitHub: LucaCode
Copyright(c) Ing. Luca Gian Scaringella
 */

import SocketOptions, {AutoReconnectOptions, DEFAULT_HOSTNAME, DEFAULT_SECURE, getDefaultPort} from "./SocketOptions";
import TokenStoreEngine from "../main/tokenStore/TokenStoreEngine";
import {createWebSocket, WebSocket} from './WebSocket';
import {InternalServerProcedures, InternalServerReceivers, InternalServerTransmits} from "ziron-events";
import {
    BadConnectionType,
    DataType,
    InvokeListener,
    ComplexTypesOption,
    TimeoutError,
    TransmitListener,
    Transport, TransportOptions, BatchOption, BatchOptionsValue, ResponseTimeoutOption, ReturnDataTypeOption,
    JSONString
} from "ziron-engine";
import {Writable} from "../main/utils/Types";
import {EMPTY_HANDLER, MAX_TIMEOUT} from "../main/utils/Constants";
import Deferred from "../main/utils/Deferred";
import {socketProtocolErrorStatuses,AuthTokenError} from "ziron-errors";
import {ConnectAbortError, stringifyError} from "../main/Errors";
import EventEmitter from "emitix";
import {CancelablePromise, toCancelablePromise} from "../main/utils/CancelablePromise";
import {extractAuthToken} from "../main/utils/AuthToken";
import {CancelableOption, SendTimeoutOption} from "../main/Options";
import {preprocessPath} from "../main/utils/URL";
import isIp = require('is-ip');

type LocalEventEmitter = EventEmitter<{
    'error': [Error],
    'connect': [any],
    'connectAbort': [number,string],
    'disconnect': [number,string],
    'authTokenChange': [object | null,object | null,boolean],
    'nextReconnectChange': [number | null],
}>;

type ChEventEmitter = EventEmitter<any>;

export const enum SocketConnectionState {
    Open,
    Connecting,
    Closed
}

export const enum ChannelState {
    Pending,
    Subscribed
}

export const enum UnsubscribeReason {
    Client,
    KickOut,
    BadConnection
}

/**
 * Who closed a connection, it decides about the reconnect.
 */
const enum CloseOrigin {
    /**
     * The client itself (timeouts and errors).
     */
    Client,
    /**
     * The server or the network (the close event of the WebSocket).
     */
    Remote,
    /**
     * A call of disconnect.
     */
    User
}

export type ReceiverListener = (data: any, type: DataType) => void | Promise<void>;
export type ProcedureListener = (data: any,end: (data?: any, processComplexTypes?: boolean) => void,
                                 reject: (err?: any) => void, type: DataType) => void | Promise<void>

type Receivers =
    { readonly [key in InternalServerTransmits]: ReceiverListener } &
    {[key: string]: ReceiverListener | undefined}

type Procedures = {[key: string]: ProcedureListener | undefined}

export default class Socket {

    private readonly options: Required<SocketOptions>;
    private readonly transportOptions: TransportOptions;

    private readonly autoReconnectOptions: Required<AutoReconnectOptions> = {
        active: true,
        initialDelay: 5000,
        multiplier: 1.5,
        randomness: 5000,
        maxDelay: 60000,
        delays: null,
        afterNormalClose: false,
        resumeRandomness: 500
    }

    private readonly _stringifiedHandshakeAttachment?: string;
    private readonly _url: string;

    private _socket?: WebSocket;
    private _state: SocketConnectionState = SocketConnectionState.Closed;

    private _channelMap: Record<string,ChannelState> = {};
    private readonly _chEmitter: ChEventEmitter = new EventEmitter();

    /**
     * @description
     * The current max allowed payload size of the server.
     * It will be updated on a connection
     * with the server-side information
     */
    readonly currentMaxPayloadSize: number = 4194304;
    private _currentPingTimeout: number = 200000;
    private _pingTimeoutTicker: NodeJS.Timeout;
    private _pingDeadline: number = 0;
    private _connectTimeoutTicker: NodeJS.Timeout;
    private _connectDeadline: number = Number.POSITIVE_INFINITY;
    private _reconnectTimeoutTicker: NodeJS.Timeout;
    private _announcedNextReconnectAt: number | null = null;
    private _announcingNextReconnect: boolean = false;
    private _watchingResume: boolean = false;
    private _connectDeferred: Deferred<any>;

    private readonly _tokenStoreEngine: TokenStoreEngine;

    private _handshakeAuthToken: {signed: string,plain: object} | null;
    public readonly signedAuthToken: string | null = null;
    public readonly authToken: any | null = null;
    public readonly authenticated: boolean = false;
    private setAuth<PT extends null | object>(authToken: PT, signedAuthToken: PT extends null ? null : string, self: boolean) {
        const oldAuthToken = this.authToken;
        (this as Writable<Socket>).authToken = authToken;
        (this as Writable<Socket>).signedAuthToken = signedAuthToken;
        (this as Writable<Socket>).authenticated = authToken != null;
        if(oldAuthToken !== authToken) {
            this._emit('authTokenChange',authToken,oldAuthToken,self);
            this._processPendingSubscriptions();
        }
    };

    public readonly reconnectAttempts: number = 0;
    /**
     * @description
     * When the client tries to reconnect (a Date.now() timestamp), while a reconnect is planned.
     * It is null while the client is connected or connecting, after disconnect, after a permanent
     * disconnect and with autoReconnect inactive. The event nextReconnectChange tells each change.
     */
    public readonly nextReconnectAt: number | null = null;

    public readonly procedures: Procedures = {};
    /**
     * @description
     * Will be called whenever no corresponding Procedure was found.
     * Can be overridden.
     */
    public onUnknownInvoke: InvokeListener = () => {};

    public readonly receivers: Receivers = {
        [InternalServerTransmits.ConnectionReady]: EMPTY_HANDLER,
        [InternalServerTransmits.SetAuthToken]: (signedAuthToken: string) => {
            const authToken = extractAuthToken(signedAuthToken);
            if (authToken) {
                this.setAuth(authToken, signedAuthToken, false);
                // noinspection JSIgnoredPromiseFromCall
                this._tokenStoreEngine.saveToken(signedAuthToken);
            }
            else {
                //Strange: payload from a server accepted token could not be extracted.
                if(this._state === SocketConnectionState.Open) {
                    // noinspection JSIgnoredPromiseFromCall
                    this.transmit(InternalServerReceivers.Deauthenticate);
                }
            }
        },
        [InternalServerTransmits.RemoveAuthToken]: () => {
            this.setAuth(null,null,false);
            // noinspection JSIgnoredPromiseFromCall
            this._tokenStoreEngine.removeToken();
        },
        [InternalServerTransmits.KickOut]: ([channel,data]: [string,any]) => {
            if(this._channelMap[channel] === ChannelState.Subscribed) {
                this._channelMap[channel] = ChannelState.Pending;
                this._chEmitter.emit('unsubscribe/' + channel, UnsubscribeReason.KickOut, data);
                this._chEmitter.emit('unsubscribe', channel, UnsubscribeReason.KickOut, data);
            }
        },
        [InternalServerTransmits.Publish]: ([channel,data]: [string,any],type: DataType) => {
            if(this.hasSubscribed(channel)) {
                this._chEmitter.emit('publish/' + channel, data, type !== DataType.JSON);
                this._chEmitter.emit('publish', channel, data, type !== DataType.JSON);
            }
        }
    };
    /**
     * @description
     * Will be called whenever no corresponding Receiver was found.
     * Can be overridden.
     */
    public onUnknownTransmit: TransmitListener = () => {};

    //events
    private readonly _localEmitter: LocalEventEmitter = new EventEmitter();
    public readonly once: LocalEventEmitter['once'] = this._localEmitter.once.bind(this._localEmitter);
    public readonly on: LocalEventEmitter['on'] = this._localEmitter.on.bind(this._localEmitter);
    public readonly off: LocalEventEmitter['off'] = this._localEmitter.off.bind(this._localEmitter);
    private readonly _emit: LocalEventEmitter['emit'] = this._localEmitter.emit.bind(this._localEmitter);

    private readonly _transport: Transport;
    private readonly _onMessageHandler;

    /**
     * Creates a new Socket with an URL string.
     * With the second parameter, you can specify the socket's options
     * and overwrite parsed information from the URL.
     * @param url
     * @param options
     */
    constructor(url: string, options?: SocketOptions)
    /**
     * Creates a new Socket with specific options.
     * @param options
     */
    constructor(options?: SocketOptions)
    constructor(v1?: SocketOptions | string, v2?: SocketOptions) {

        const options = typeof v1 === 'string' ?
            Object.assign(Socket.parseOptionsFromUrl(v1),v2 || {}) : v1 || {};

        this.options = {
            hostname: DEFAULT_HOSTNAME,
            port: getDefaultPort(options.secure ?? DEFAULT_SECURE),
            secure: DEFAULT_SECURE,
            path: '/',
            responseTimeout: 7000,
            connectTimeout: 20000,
            invokeSendTimeout: 3000,
            transmitSendTimeout: null,
            pingTimeoutMultiplier: 2,
            autoReconnect: {},
            autoResubscribe: true,
            handshakeAttachment: undefined,
            wsOptions: {},
            tokenStore: null,
            lowSendBackpressureMark: 209715,
            maxPackageBufferSize: Number.POSITIVE_INFINITY,
            binaryContentPacketTimeout: 10000,
            streamsPerPackageLimit: 20,
            chunksCanContainStreams: false
        };
        //explicitly undefined options must not override the defaults
        for(const key in options) if(options[key] !== undefined) this.options[key] = options[key];
        this.options.path = preprocessPath(this.options.path);

        const autoReconnect = options.autoReconnect || {};
        for(const key in autoReconnect)
            if(autoReconnect[key] !== undefined) this.autoReconnectOptions[key] = autoReconnect[key];

        this._url = this._createUrl();
        this._stringifiedHandshakeAttachment = this.options.handshakeAttachment != null ?
            JSON.stringify(this.options.handshakeAttachment) : undefined;

        this._tokenStoreEngine = new TokenStoreEngine(options.tokenStore);

        this.transportOptions = Transport.buildOptions(this.options);

        this._transport = new Transport({
            onTransmit: this._onTransmit.bind(this),
            onInvoke: this._onInvoke.bind(this),
            onListenerError: (err) => this._emit('error',err),
            onInvalidMessage: () => this._destroyConnection(4400,'Bad message'),
            hasLowSendBackpressure: this.hasLowSendBackpressure.bind(this)
        },this.transportOptions,false);
        this._transport.onPing = () => {
            this._renewPingTimeout();
            this._transport.sendPong();
        };

        this.flushBuffer = this._transport.buffer.flushBuffer.bind(this._transport.buffer);
        this.getBufferSize = this._transport.buffer.getBufferSize.bind(this._transport.buffer);
        this.sendPackage = this._transport.sendPackage.bind(this._transport);

        this._onMessageHandler = event => this._transport.emitMessage(event.data);
    }

    private _updateTransportOptions(maxPayloadSize: number) {
        if(maxPayloadSize <= 0) return;
        this.transportOptions.limitBatchBinarySize =
            Math.max(Math.ceil(0.7 * maxPayloadSize),200);
        this.transportOptions.limitBatchStringLength =
            Math.max(Math.ceil(0.7 * (maxPayloadSize / 4)),2000);
    }

    /**
     * Parses the information from an URL to the socket options.
     * @param url
     */
    public static parseOptionsFromUrl(url: string): SocketOptions {
        if(!/^([a-zA-Z]*:\/\/)/.test(url)) url = "ws://" + url;
        const parsedUrl = new URL(url);

        const options: SocketOptions = {};

        if(parsedUrl.port) {
            const parsedPort = parseInt(parsedUrl.port);
            if(!isNaN(parsedPort)) options.port = parsedPort;
        }
        if(parsedUrl.hostname) options.hostname = parsedUrl.hostname;
        options.secure = parsedUrl.protocol === 'wss:';
        if(parsedUrl.pathname) options.path = parsedUrl.pathname;

        return options;
    }

    public readonly flushBuffer: Transport['buffer']['flushBuffer'];
    public readonly getBufferSize: Transport['buffer']['getBufferSize'];
    public readonly sendPackage: Transport['sendPackage'];

    private _onInvoke(procedure: string,data: any,end: (data?: any) => void,reject: (err?: any) => void, type: DataType) {
        if(this.procedures[procedure]) return this.procedures[procedure]!(data,end,reject,type);
        this.onUnknownInvoke(procedure,data,end,reject,type);
    }

    private _onTransmit(receiver: string,data: any,type: DataType) {
        if(this.receivers[receiver]) return this.receivers[receiver]!(data,type);
        this.onUnknownTransmit(receiver,data,type);
    }

    async connect(timeout?: number): Promise<any> {
        if(this._state === SocketConnectionState.Closed) {
            this._state = SocketConnectionState.Connecting;

            const connectDeferred = new Deferred<void>();
            this._connectDeferred = connectDeferred;
            this._connectDeadline = Number.POSITIVE_INFINITY;

            this._cancelReconnect();
            this._watchResume(true);
            this._announceNextReconnect();

            try {
                const authToken = await this._loadHandshakeAuthToken();
                if(connectDeferred.fulfilled) return connectDeferred.promise;

                this._handshakeAuthToken = authToken;

                timeout = timeout || this.options.connectTimeout;
                this._connectTimeoutTicker = setTimeout(this._boundConnectTimeoutReached,timeout);
                this._connectDeadline = Date.now() + timeout;

                const socket = createWebSocket(this._createHandshakeUrl(),
                    Socket._createHandshakeProtocolHeader(authToken?.signed),this.options.wsOptions);
                this._socket = socket;

                socket.binaryType = 'arraybuffer';
                socket.onmessage = this._onMessageHandler;
                socket.onclose = this._boundOnSocketClose;
                socket.onerror = this._boundOnSocketError;
                socket.onopen = this._boundOnSocketOpen;
                socket.ondrain = this._boundOnSocketDrain;
                this._transport.send = (data: string | Buffer | ArrayBuffer) => {
                    try { socket.send(data); }
                    catch (err: any) { this._destroyConnection(1006, stringifyError(err)); }
                }
            }
            catch (err) {this._destroyConnection(1000, stringifyError(err));}
        }
        return this._connectDeferred.promise;
    }

    private async _loadHandshakeAuthToken(): Promise<{signed: string, plain: any} | null> {
        if(this.signedAuthToken != null) return {signed: this.signedAuthToken!,plain: this.authToken};
        const storedSignedAuthToken = await this._tokenStoreEngine.loadToken();
        if(storedSignedAuthToken != null) {
            const extractedAuthToken = extractAuthToken(storedSignedAuthToken);
            if(extractedAuthToken == null) {
                // Strange signed auth token in store (we could not extract payload from it)
                // noinspection ES6MissingAwait
                this._tokenStoreEngine.removeToken();
                return null;
            }
            else return {signed: storedSignedAuthToken,plain: extractedAuthToken};
        }
        else return null;
    }

    /**
     * @description
     * Closes the connection and stops reconnecting.
     * The client does not reconnect until connect is called again.
     * @param code
     * @param reason
     */
    disconnect(code: number = 1000, reason?: string) {
        if (this._state !== SocketConnectionState.Closed)
            this._destroyConnection(code, reason, CloseOrigin.User);
        else {
            this._stopReconnecting();
            this._announceNextReconnect();
        }
    }

    async reconnect(connectTimeout?: number) {
        this.disconnect();
        return this.connect(connectTimeout);
    }

    private _tryConnect() {
        this.connect().catch(EMPTY_HANDLER);
    }

    private _destroyConnection(code: number, reason?: string, origin: CloseOrigin = CloseOrigin.Client) {
        reason = reason || socketProtocolErrorStatuses[code] || 'Unknown reason';

        const socket = this._socket;

        if(socket) {
            socket.onopen = EMPTY_HANDLER;
            socket.onclose = EMPTY_HANDLER;
            socket.onmessage = EMPTY_HANDLER;
            socket.onerror = EMPTY_HANDLER;
            socket.ondrain = EMPTY_HANDLER;
        }

        clearTimeout(this._connectTimeoutTicker);
        clearTimeout(this._pingTimeoutTicker);

        //only 1000 and 3000-4999 are valid close codes for the WebSocket API
        if(socket && socket.readyState < 2)
            socket.close((code === 1000 || (code >= 3000 && code <= 4999)) ? code : 1000,reason);

        const state = this._state;
        this._state = SocketConnectionState.Closed;
        //planned before the events: a listener sees it and disconnect cancels it
        this._planReconnect(code,origin);

        //a listener that throws does not stop the rest
        try {
            switch (state) {
                case SocketConnectionState.Open:
                    this._onDisconnect(code,reason!);
                    break;
                case SocketConnectionState.Connecting:
                    this._onConnectAbort(code,reason!);
                    break;
                case SocketConnectionState.Closed:
                    this._transport.emitBadConnection(BadConnectionType.ConnectAbort);
                    break;
            }
        }
        finally {
            try {this._suspendSubscriptions();}
            finally {this._announceNextReconnect();}
        }
    }

    /**
     * Plans the reconnect after a closed connection or stops reconnecting.
     * @param code
     * @param origin
     */
    private _planReconnect(code: number, origin: CloseOrigin) {
        const options = this.autoReconnectOptions;
        // No reconnect after disconnect, with an inactive auto reconnect, after codes 4500 and above
        // (permanent disconnects) and after a normal close (1000), unless the server closed
        // the connection and the option afterNormalClose is active.
        if(origin === CloseOrigin.User || !options.active || code >= 4500 ||
            (code === 1000 && (origin !== CloseOrigin.Remote || !options.afterNormalClose)))
            this._stopReconnecting();
        // 4000: Server ping timeout
        // 4001: Client pong timeout
        // 1005: close without status
        // If there is a ping or pong timeout or socket
        // closes without status, don't wait before trying to reconnect.
        // These could happen if the client wakes up after a period of inactivity and in this case we
        // want to re-establish the connection as soon as possible.
        else if (code === 4000 || code === 4001 || code === 1005) this._tryReconnect(0);
        // 1006 (Abnormal Closure): socket hung up
        else this._tryReconnect();
    }

    private _renewPingTimeout() {
        clearTimeout(this._pingTimeoutTicker);
        this._pingTimeoutTicker = setTimeout(this._boundPingTimeoutReached,this._currentPingTimeout);
        this._pingDeadline = Date.now() + this._currentPingTimeout;
    }

    /**
     * @description
     * Drops the open connection when its ping timeout has passed by the wall clock:
     * no ping for pingTimeoutMultiplier times the server's ping interval.
     * Timers can stand still while a device sleeps, the wall clock goes on.
     * It is part of reconnectNow.
     * @return If the connection was dropped.
     */
    checkPingTimeout(): boolean {
        if(this._state !== SocketConnectionState.Open || Date.now() <= this._pingDeadline) return false;
        this._onPingTimeoutReached();
        return true;
    }

    /**
     * @description
     * Brings a planned reconnect forward to now (with resume, to a random time soon).
     * First, it drops a connection whose ping timeout (open) or connect timeout (connecting)
     * has passed by the wall clock. Timers can stand still while a device sleeps, the wall clock goes on.
     * Such a connection reconnects the same way (with autoReconnect active).
     * In browsers, the client calls it by itself when the page becomes visible,
     * the network comes back (online) or the page is shown again (pageshow).
     * Elsewhere, call it with resume true when the app comes back to the foreground,
     * the device wakes up or the network comes back,
     * e.g., on the resume event of Electron's powerMonitor or with React Native's AppState.
     * Nothing else happens while the connection is fine or no reconnect is planned
     * (after disconnect, after a permanent disconnect and with autoReconnect inactive).
     * @param resume
     * True when an event of the environment calls it. Many clients can get such an event at the same moment,
     * so the attempt comes after a random delay of up to autoReconnect.resumeRandomness.
     * Without it (e.g., a button of the user), the attempt comes at once.
     */
    reconnectNow(resume: boolean = false): void {
        let dropped = false;
        if(this._state === SocketConnectionState.Open) dropped = this.checkPingTimeout();
        else if(this._state === SocketConnectionState.Connecting &&
            Date.now() > this._connectDeadline) this._onConnectTimeoutReached();
        const at = this.nextReconnectAt;
        if(at === null) return;
        const randomness = resume ? this.autoReconnectOptions.resumeRandomness : 0;
        if(randomness > 0) {
            //a plan within the randomness stays (a wake up brings several events at once),
            //not the one at once after the dropped connection
            //and not one that the wall clock passed (its timer stood still while the device slept)
            const now = Date.now();
            if(dropped || at < now || at > now + randomness) {
                this._setReconnectTimeout(Math.round(randomness * Math.random()));
                this._announceNextReconnect();
            }
        }
        else this._tryConnect();
    }

    private _boundOnResume = () => {
        if(globalThis.document?.visibilityState !== 'hidden') this.reconnectNow(true);
    }

    /**
     * Listens to the events of a browser for reconnectNow,
     * from connect until the client stops reconnecting.
     * It does nothing in environments without them.
     * @param watch
     */
    private _watchResume(watch: boolean) {
        const document = globalThis.document, window = globalThis.window;
        if(this._watchingResume === watch || typeof document?.addEventListener !== 'function') return;
        this._watchingResume = watch;
        const method = watch ? 'addEventListener' : 'removeEventListener';
        document[method]('visibilitychange',this._boundOnResume);
        if(typeof window?.addEventListener === 'function') {
            window[method]('online',this._boundOnResume);
            window[method]('pageshow',this._boundOnResume);
        }
    }

    private _boundPingTimeoutReached: Socket['_onPingTimeoutReached'] = this._onPingTimeoutReached.bind(this);
    private _onPingTimeoutReached() {
        this._destroyConnection(4000);
    }

    private _boundConnectTimeoutReached: Socket['_onConnectTimeoutReached'] = this._onConnectTimeoutReached.bind(this);
    private _onConnectTimeoutReached() {
        this._destroyConnection(4007);
    }

    private _boundOnSocketOpen: Socket['_onSocketOpen'] = this._onSocketOpen.bind(this);
    private _onSocketOpen() {
        const socket = this._socket!;
        (this.receivers as Writable<Receivers>)[InternalServerTransmits.ConnectionReady] = (
            [pingInterval,maxPayloadSize,authTokenState,readyData]) => {

            if(socket.readyState !== 1) return;

            this._currentPingTimeout = Math.min(pingInterval * this.options.pingTimeoutMultiplier,MAX_TIMEOUT);
            (this as Writable<Socket>).currentMaxPayloadSize = maxPayloadSize;
            this._updateTransportOptions(maxPayloadSize);
            this._processOpenAuthTokenState(authTokenState);

            this._state = SocketConnectionState.Open;
            (this as Writable<Socket>).reconnectAttempts = 0;
            (this.receivers as Writable<Receivers>)[InternalServerTransmits.ConnectionReady] = EMPTY_HANDLER;
            clearTimeout(this._connectTimeoutTicker);
            this._renewPingTimeout();
            this._transport.emitConnection();

            this._connectDeferred.resolve(readyData);
            this._emit('connect',readyData);

            this._processPendingSubscriptions();
        };
    }

    private _processOpenAuthTokenState(authTokenState: number) {
        if(authTokenState === 0) {
            //accepted token
            const authToken = this._handshakeAuthToken;
            if(authToken != null) this.setAuth(authToken.plain,authToken.signed,false);
            else this.setAuth(null,null,false);
        }
        else if(authTokenState > 0 || authTokenState === -1) {
            this.setAuth(null,null,false);
            if(authTokenState === 2) this._tokenStoreEngine.removeToken();
        }
    }

    private _boundOnSocketClose: Socket['_onSocketClose'] = this._onSocketClose.bind(this);
    private _onSocketClose(event) {
        this._destroyConnection(event.code == null ? 1005 : event.code, event.reason, CloseOrigin.Remote);
    }

    private _boundOnSocketError: Socket['_onSocketError'] = this._onSocketError.bind(this);
    private _onSocketError() {
        if (this._state === SocketConnectionState.Connecting)
            this._destroyConnection(1006);
    }

    private _boundOnSocketDrain: Socket['_onSocketDrain'] = this._onSocketDrain.bind(this);
    private _onSocketDrain(backpressure: number) {
        if(backpressure <= this.options.lowSendBackpressureMark)
            this._transport.emitSendBackpressureDrain();
    }

    get bufferedSendAmount(): number {
        return this._socket?.bufferedAmount || 0;
    }

    hasLowSendBackpressure(): boolean {
        return this._socket != null && this._socket.bufferedAmount <= this.options.lowSendBackpressureMark;
    }

    private _onConnectAbort(code: number, reason: string) {
        this._transport.emitBadConnection(BadConnectionType.ConnectAbort);

        const err = new ConnectAbortError(this._url,code,reason);
        this._connectDeferred.reject(err);
        this._emit('connectAbort',code,reason);
    }

    private _onDisconnect(code: number, reason: string) {
        this._transport.emitBadConnection(BadConnectionType.Disconnect);

        this._emit('disconnect',code,reason);
    }

    private _tryReconnect(initialDelay?: number) {
        const exponent = (this as Writable<Socket>).reconnectAttempts++;
        const options = this.autoReconnectOptions, delays = options.delays;

        let timeout = (initialDelay != null && exponent === 0) ? initialDelay :
            (delays != null && delays.length > 0) ? delays[Math.min(exponent,delays.length - 1)] :
            Math.round(Math.round(options.initialDelay + options.randomness * Math.random()) *
                Math.pow(options.multiplier, this.reconnectAttempts));

        if (options.maxDelay != null && timeout > options.maxDelay) {
            timeout = options.maxDelay;
        }

        this._setReconnectTimeout(timeout);
    }

    private _setReconnectTimeout(timeout: number) {
        clearTimeout(this._reconnectTimeoutTicker);
        this._reconnectTimeoutTicker = setTimeout(() => this._tryConnect(), timeout);
        (this as Writable<Socket>).nextReconnectAt = Date.now() + timeout;
    }

    private _cancelReconnect() {
        clearTimeout(this._reconnectTimeoutTicker);
        (this as Writable<Socket>).nextReconnectAt = null;
    }

    private _stopReconnecting() {
        this._cancelReconnect();
        (this as Writable<Socket>).reconnectAttempts = 0;
        this._watchResume(false);
    }

    /**
     * Emits nextReconnectChange when the next reconnect differs from the last one told.
     * The changes are told at the end of a step,
     * so that no listener sees a plan that the same step replaced.
     * A change by a listener (e.g., reconnectNow) is told after the current one to every listener,
     * so the last value each one gets is the current one.
     */
    private _announceNextReconnect() {
        if(this._announcingNextReconnect) return;
        this._announcingNextReconnect = true;
        try {
            while(this.nextReconnectAt !== this._announcedNextReconnectAt) {
                const at = this.nextReconnectAt;
                this._announcedNextReconnectAt = at;
                this._emit('nextReconnectChange',at);
            }
        }
        finally {this._announcingNextReconnect = false;}
    }

    authenticate
        <C extends boolean | undefined = undefined>
        (signedAuthToken: string, options: BatchOption & SendTimeoutOption & CancelableOption<C> = {}):
        C extends true ? CancelablePromise<void> : Promise<void>
    {
        const authToken = extractAuthToken(signedAuthToken);
        if(authToken == null) throw new AuthTokenError("Invalid signed auth-token: payload could not be extracted.");

        const sendPromise = this.invoke(InternalServerProcedures.Authenticate,signedAuthToken,options);
        const resPromise = sendPromise.then(() => {
            this.setAuth(authToken, signedAuthToken,true);
            // noinspection ES6MissingAwait
            this._tokenStoreEngine.saveToken(signedAuthToken);
        });
        return (options.cancelable ? toCancelablePromise(resPromise,
                reason => (sendPromise as CancelablePromise<any>).cancel(reason)) : resPromise) as any;
    }

    async deauthenticate() {
        if(this._state === SocketConnectionState.Open)
            await this.transmit(InternalServerReceivers.Deauthenticate);
        this.setAuth(null,null,true);
        // noinspection ES6MissingAwait
        this._tokenStoreEngine.removeToken();
    }

    isConnected(): boolean {
        return this._state === SocketConnectionState.Open;
    }

    isConnecting(): boolean {
        return this._state === SocketConnectionState.Connecting;
    }

    isClosed(): boolean {
        return this._state === SocketConnectionState.Closed;
    }

    private _createUrl() {
        let port = '';
        if(this.options.port && ((this.options.secure && this.options.port !== 443) ||
            (!this.options.secure && this.options.port !== 80))) port = ':' + this.options.port;
        const hostname = isIp.v6(this.options.hostname) ? `[${this.options.hostname}]` : this.options.hostname;
        return `${this.options.secure ? 'wss' : 'ws'}://${hostname}${port}${this.options.path}`;
    }

    private _createHandshakeUrl(): string {
        return this._stringifiedHandshakeAttachment ?
            this._url + '?' + encodeURIComponent(this._stringifiedHandshakeAttachment) :
            this._url;
    }

    private static _createHandshakeProtocolHeader(authToken?: string | null) {
        //Putting the jwt in the protocol header as the second arg
        // to not overload the URL query params length.
        return authToken ? ['ziron',encodeURIComponent(authToken)] : 'ziron';
    }

    transmit<C extends boolean | undefined = undefined>
        (receiver: string, data?: any, options: BatchOption & SendTimeoutOption &
            CancelableOption<C> & ComplexTypesOption = {})
        : C extends true ? CancelablePromise<void> : Promise<void>
    {
        if(options.sendTimeout === undefined)
            options.sendTimeout = this.options.transmitSendTimeout;

        const preparedPackage = this._transport.prepareTransmit(receiver,data,options);

        if(this._state !== SocketConnectionState.Open) this._tryConnect();

        if(options.cancelable || options.sendTimeout != null) {
            const sendP = this._transport.sendPackageWithPromise(preparedPackage,options.batch);
            const cp = toCancelablePromise(sendP, () => this._transport.tryCancelPackage(preparedPackage));
            if(options.sendTimeout != null) {
                const timeout = setTimeout(() => {
                    cp.cancel(new TimeoutError('Transmit send timeout reached.','SendTimeout'))
                },options.sendTimeout);
                sendP.finally(() => clearTimeout(timeout))
            }
            return cp as any;
        }
        else return this._transport.sendPackageWithPromise(preparedPackage,options.batch) as any;
    }

    invoke<RDT extends true | false | undefined, C extends boolean | undefined = undefined>
    (procedure: string, data?: any, options: BatchOption & SendTimeoutOption & CancelableOption<C> &
        ResponseTimeoutOption & ComplexTypesOption & ReturnDataTypeOption<RDT> = {})
        : C extends true ? CancelablePromise<RDT extends true ? [any,DataType] : any> : Promise<RDT extends true ? [any,DataType] : any>
    {
        if(options.sendTimeout === undefined)
            options.sendTimeout = this.options.invokeSendTimeout;

        const preparedPackage = this._transport.prepareInvoke(procedure,data,options);

        if(this._state !== SocketConnectionState.Open) this._tryConnect();

        if(options.sendTimeout != null) {
            const sendP = this._transport.sendPackageWithPromise(preparedPackage,options.batch);
            const cp = toCancelablePromise(preparedPackage.promise, () => this._transport.tryCancelPackage(preparedPackage));
            const timeout = setTimeout(() => {
                cp.cancel(new TimeoutError('Invoke send timeout reached.','SendTimeout'))
            },options.sendTimeout);
            sendP.finally(() => clearTimeout(timeout))
            return cp as any;
        }
        else {
            this._transport.sendPackage(preparedPackage,options.batch);
            return options.cancelable ? toCancelablePromise(preparedPackage.promise, () => this._transport.tryCancelPackage(preparedPackage)) as any :
                preparedPackage.promise as any;
        }
    }

    async subscribe(channel: string, options: BatchOption & SendTimeoutOption = {}) {
        if(this._channelMap[channel] !== ChannelState.Subscribed) {
            await this.invoke(InternalServerProcedures.Subscribe,channel,options);
            this._channelMap[channel] = ChannelState.Subscribed;
            this._chEmitter.emit('subscribe/' + channel);
            this._chEmitter.emit('subscribe', channel);
        }
    }

    private async _trySubscribe(channel: string, batch?: BatchOptionsValue) {
        try {await this.subscribe(channel,{batch});}
        catch(_){}
    }

    /**
     * Unsubscribe from all current channels.
     * @param options
     */
    unsubscribe(options?: BatchOption & SendTimeoutOption)
    /**
     * Unsubscribe from a specific channel.
     * @param channel
     * @param options
     */
    unsubscribe(channel: string, options?: BatchOption & SendTimeoutOption)
    async unsubscribe(p1?: string | BatchOption & SendTimeoutOption,
                      p2?: BatchOption & SendTimeoutOption) {
        if(typeof p1 === 'string') return this._unsubscribe(p1,p2);
        else {
            p1 = p1 || {};
            return Promise.all(Object.keys(this._channelMap)
                .map((channel => this._unsubscribe(channel,p1 as BatchOption & SendTimeoutOption))));
        }
    }

    private async _unsubscribe(channel: string, options: BatchOption & SendTimeoutOption = {}){
        const state = this._channelMap[channel];
        if(state != null) {
            if(this._state === SocketConnectionState.Open)
                await this.transmit(InternalServerReceivers.Unsubscribe,channel,options);
            delete this._channelMap[channel];
            if(state === ChannelState.Subscribed) {
                this._chEmitter.emit('unsubscribe/' + channel, UnsubscribeReason.Client);
                this._chEmitter.emit('unsubscribe', channel, UnsubscribeReason.Client);
            }
        }
    }

    hasSubscribed(channel: string,includePending: boolean = false): boolean {
        return includePending ? this._channelMap[channel] !== undefined :
            this._channelMap[channel] === ChannelState.Subscribed;
    }

    getSubscriptions(includePending: boolean = false): string[] {
        return includePending ? Object.keys(this._channelMap) : Object.keys(this._channelMap)
            .filter((channel) => this._channelMap[channel] === ChannelState.Subscribed);
    }

    /**
     * @description
     * Publishes data in a channel.
     * Data that is a JSONString (prepared JSON) goes in as it is,
     * the message is the same as from the value.
     * @param channel
     * @param data
     * @param options
     */
    publish<C extends boolean | undefined = undefined, ACK extends boolean | undefined = undefined>
        (channel: string, data?: any, options: BatchOption & SendTimeoutOption & CancelableOption<C> &
            {ack?: boolean} & ComplexTypesOption = {}):
        C extends true ? CancelablePromise<void> : Promise<void>
    {
        const pair = data instanceof JSONString ?
            new JSONString('[' + JSON.stringify(channel) + ',' + data.toString() + ']') : [channel,data];
        if(options.ack) return this.invoke(InternalServerProcedures.Publish,pair,options);
        else return this.transmit(InternalServerReceivers.Publish,pair,options);
    }

    private _processPendingSubscriptions() {
        const channels = Object.keys(this._channelMap);
        for(let i = 0, len = channels.length; i < len; i++) {
            if(this._channelMap[channels[i]] !== ChannelState.Subscribed) {
                // noinspection JSIgnoredPromiseFromCall
                this._trySubscribe(channels[i],true);
            }
        }
        this.flushBuffer();
    }

    private _suspendSubscriptions() {
        const channels = Object.keys(this._channelMap);
        for(let i = 0, len = channels.length, channel: string; i < len; i++) {
            channel = channels[i];
            if(this._channelMap[channel] === ChannelState.Subscribed) {
                this._chEmitter.emit('unsubscribe/' + channel, UnsubscribeReason.BadConnection);
                this._chEmitter.emit('unsubscribe', channel, UnsubscribeReason.BadConnection);
                this._channelMap[channel] = ChannelState.Pending;
            }
        }
    }

    //channel events
    onPublish(abstractListener: (channel: string,data: any,complexDataType: boolean) => any): void
    onPublish(channel: string, listener: (data: any,complexDataType: boolean) => any): void
    onPublish(p1: any, p2?: any) {
        typeof p1 === 'string' ? this._chEmitter.on('publish/' + p1, p2) :
            this._chEmitter.on('publish', p1);
    }

    oncePublish(timeout?: number): Promise<[string,any,boolean]>
    oncePublish(abstractListener: (channel: string,data: any,complexDataType: boolean) => any): void
    oncePublish(channel: string, timeout?: number): Promise<[any,boolean]>
    oncePublish(channel: string, listener: (data: any,complexDataType: boolean) => any): void
    oncePublish(p1?: any,p2?: any): any {
        return typeof p1 === 'string' ? this._chEmitter.once('publish/' + p1, p2) :
            this._chEmitter.once('publish', p1);
    }

    /**
     * Notice that when you don't provide a channel name,
     * only abstract listeners are affected.
     */
    offPublish(abstractListener?: (channel: string,data: any,complexDataType: boolean) => any): void
    /**
     * Notice that when you don't provide a channel name,
     * only abstract listeners are affected.
     */
    offPublish(channel: string, listener?: (data: any,complexDataType: boolean) => any): void
    offPublish(p1?: any,p2?: any) {
        typeof p1 === 'string' ? this._chEmitter.off('publish/' + p1, p2) :
            this._chEmitter.off('publish', p1);
    }

    onSubscribe(abstractListener: (channel: string) => any): void
    onSubscribe(channel: string, listener: () => any): void
    onSubscribe(p1: any, p2?: any) {
        typeof p1 === 'string' ? this._chEmitter.on('subscribe/' + p1, p2) :
            this._chEmitter.on('subscribe', p1);
    }

    onceSubscribe(timeout?: number): Promise<[string]>
    onceSubscribe(abstractListener: (channel: string) => any): void
    onceSubscribe(channel: string, timeout?: number): Promise<[]>
    onceSubscribe(channel: string, listener: () => any): void
    onceSubscribe(p1?: any, p2?: any): any {
        return typeof p1 === 'string' ? this._chEmitter.once('subscribe/' + p1, p2) :
            this._chEmitter.once('subscribe', p1);
    }

    /**
     * Notice that when you don't provide a channel name,
     * only abstract listeners are affected.
     */
    offSubscribe(abstractListener?: (channel: string) => any): void
    /**
     * Notice that when you don't provide a channel name,
     * only abstract listeners are affected.
     */
    offSubscribe(channel: string, listener?: () => any): void
    offSubscribe(p1?: any,p2?: any) {
        typeof p1 === 'string' ? this._chEmitter.off('subscribe/' + p1, p2) :
            this._chEmitter.off('subscribe', p1);
    }

    onUnsubscribe(abstractListener: (channel: string,reason: UnsubscribeReason,data?: any) => any): void
    onUnsubscribe(channel: string, listener: (reason: UnsubscribeReason,data?: any) => any): void
    onUnsubscribe(p1: any, p2?: any) {
        typeof p1 === 'string' ? this._chEmitter.on('unsubscribe/' + p1, p2) :
            this._chEmitter.on('unsubscribe', p1);
    }

    onceUnsubscribe(timeout?: number): Promise<[string,UnsubscribeReason,any]>
    onceUnsubscribe(abstractListener: (channel: string,reason: UnsubscribeReason,data?: any) => any): void
    onceUnsubscribe(channel: string, timeout?: number): Promise<[UnsubscribeReason,any]>
    onceUnsubscribe(channel: string, listener: (reason: UnsubscribeReason,data?: any) => any): void
    onceUnsubscribe(p1?: any, p2?: any): any {
        return typeof p1 === 'string' ? this._chEmitter.once('unsubscribe/' + p1, p2) :
            this._chEmitter.once('unsubscribe', p1);
    }

    /**
     * Notice that when you don't provide a channel name,
     * only abstract listeners are affected.
     */
    offUnsubscribe(abstractListener?: (channel: string,reason: UnsubscribeReason,data?: any) => any): void
    /**
     * Notice that when you don't provide a channel name,
     * only abstract listeners are affected.
     */
    offUnsubscribe(channel: string, listener?: (reason: UnsubscribeReason,data?: any) => any): void
    offUnsubscribe(p1?: any,p2?: any) {
        typeof p1 === 'string' ? this._chEmitter.off('unsubscribe/' + p1, p2) :
            this._chEmitter.off('unsubscribe', p1);
    }

    removeAllChannelListener() {
        this._chEmitter.off();
    }
}