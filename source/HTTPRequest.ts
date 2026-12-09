import { ReadableStream, ReadableStreamLike } from 'web-streams-polyfill';
import { parseJSON } from 'web-utility';

import {
    DataRuntime,
    DataToolkit,
    defaultDataRuntime,
    ProgressData,
    ProgressEventTarget
} from './utility';

export enum BodyRequestMethods {
    POST = 'POST',
    PUT = 'PUT',
    PATCH = 'PATCH',
    DELETE = 'DELETE'
}

export interface RequestOptions {
    /** Include cross-origin credentials; same-origin credentials are permitted by default. */
    withCredentials?: boolean;
    timeout?: number;
    responseType?: XMLHttpRequestResponseType;
}

export interface Request<T = any> extends RequestOptions {
    method?: 'HEAD' | 'GET' | keyof typeof BodyRequestMethods;
    path: string | URL;
    headers?: HeadersInit;
    body?: BodyInit | HTMLFormElement | T;
    signal?: AbortSignal;
}

export interface Response<B = Request['body']> {
    status: number;
    statusText: string;
    headers: Record<string, string | object>;
    body?: B;
}

export class HTTPError<B = Request['body']> extends URIError {
    constructor(
        message: string,
        public request: Request,
        public response: Response<B>
    ) {
        super(message);
    }
}

export type LinkHeader = Record<
    string,
    { URI: string; rel: string; title?: string }
>;

export const headerParser: Record<string, (value: string) => object> = {
    Link: (value: string): LinkHeader =>
        Object.fromEntries(
            Array.from(
                value.matchAll(/<(\S+?)>; rel="(\w+)"(?:; title="(.*?)")?/g),
                ([_, URI, rel, title]) => [rel, { rel, URI, title }]
            )
        )
};

export interface RequestResult<B> {
    response: Promise<Response<B>>;
    upload?: AsyncGenerator<ProgressData>;
    download: AsyncGenerator<ProgressData>;
}

/**
 * Minimum byte count for magic-number–based file type detection,
 * consistent with the file-type library
 * {@link https://github.com/sindresorhus/file-type}.
 */
export const FILE_TYPE_MAGIC_NUMBER_SIZE = 4100;

export interface HeadResponse {
    headers: Response['headers'];
    /** First {@link FILE_TYPE_MAGIC_NUMBER_SIZE} bytes from the response body. */
    body?: ArrayBuffer;
}

export type HTTPRuntime = DataRuntime &
    Partial<
        Pick<
            typeof globalThis,
            | 'TextEncoder'
            | 'EventTarget'
            | 'XMLHttpRequest'
            | 'Headers'
            | 'fetch'
        >
    >;
export const defaultHTTPRuntime: HTTPRuntime = {
    ...defaultDataRuntime,
    TextEncoder: globalThis.TextEncoder,
    EventTarget: globalThis.EventTarget,
    XMLHttpRequest: globalThis.XMLHttpRequest,
    Headers: globalThis.Headers,
    fetch: globalThis.fetch
};

export class HTTPToolkit extends DataToolkit {
    constructor(public runtime: HTTPRuntime = defaultHTTPRuntime) {
        super(runtime);
    }

    normalizeHeaders = (headers: HeadersInit = {}): Record<string, string> => {
        const Headers = this.runtime.Headers || globalThis.Headers;

        return headers instanceof Headers
            ? Object.fromEntries(headers)
            : Array.isArray(headers)
              ? Object.fromEntries(headers)
              : { ...headers };
    };

    parseHeaders = (raw: string): Response['headers'] =>
        Object.fromEntries(
            Array.from(
                raw.trim().matchAll(/^([\w-]+):\s*(.*)/gm),
                ([_, key, value]) => {
                    key = key.replace(/(^[a-z]|-[a-z])/g, char =>
                        char.toUpperCase()
                    );
                    return [key, headerParser[key]?.(value) ?? value];
                }
            )
        );
    parseBody = async <T>(raw: string, contentType: string): Promise<T> => {
        if (contentType.includes('json')) return parseJSON(raw);

        if (contentType.match(/html|xml/))
            try {
                return (await this.parseDocument(raw, contentType)) as T;
            } catch {}

        if (contentType.includes('text')) return raw as T;

        const { TextEncoder } = this.runtime;

        if (!TextEncoder)
            throw new ReferenceError('TextEncoder is not available');

        return new TextEncoder().encode(raw).buffer as T;
    };

    parseXHRResponse = async <B>(
        request: XMLHttpRequest,
        signal?: AbortSignal
    ): Promise<Response<B>> => {
        const { status, statusText, responseType } = request;
        let body =
            responseType && responseType !== 'text'
                ? request.response
                : request.responseText || request.response;
        const headers = this.parseHeaders(request.getAllResponseHeaders());
        const contentType = request.getResponseHeader('Content-Type') || '';

        if (typeof body === 'string' && !contentType.includes('text'))
            body = await this.parseBody(body, contentType);

        signal?.throwIfAborted();

        return { status, statusText, headers, body };
    };

    requestXHR = <B>({
        method = 'GET',
        path,
        headers = {},
        body,
        signal,
        ...rest
    }: Request): RequestResult<B> => {
        const { XMLHttpRequest, Headers, Blob, ReadableStream } = this.runtime;

        if (!XMLHttpRequest || !Headers || !Blob || !ReadableStream)
            throw new ReferenceError('XHR runtime is missing required APIs');

        const request = new XMLHttpRequest();
        const header = new Headers(headers);
        let abort: (() => void) | undefined;
        let cancelBody: (() => void) | undefined;

        const response = new Promise<Response<B>>((resolve, reject) => {
            if (signal?.aborted) return reject(signal.reason);

            abort = () => {
                reject(signal?.reason);
                request.abort();
                cancelBody?.();
            };
            signal?.addEventListener('abort', abort);

            let completed = false;

            request.onreadystatechange = () => {
                if (completed || request.readyState !== 4 || !request.status)
                    return;
                completed = true;

                this.parseXHRResponse<B>(request, signal).then(resolve, reject);
            };
            request.onerror = request.ontimeout = reject;

            const [MIMEType] = header.get('Accept')?.split(',') || [
                rest.responseType === 'document'
                    ? 'application/xhtml+xml'
                    : rest.responseType === 'json'
                      ? 'application/json'
                      : ''
            ];
            if (MIMEType) request.overrideMimeType(MIMEType);

            request.open(method, path + '');

            for (const [key, value] of header)
                request.setRequestHeader(key, value);

            Object.assign(request, rest);
            if (rest.responseType === 'json') request.responseType = 'text';

            let bodyPromise = Promise.resolve(body);

            if (body instanceof ReadableStream) {
                const reader = body.getReader();
                cancelBody = () =>
                    void reader.cancel(signal?.reason).catch(reject);

                bodyPromise = Array.fromAsync({
                    [Symbol.asyncIterator]: () => ({
                        next: () => reader.read()
                    })
                })
                    .then(parts => new Blob(parts))
                    .finally(() => {
                        cancelBody = undefined;
                        reader.releaseLock();
                    });
            }
            bodyPromise
                .then(body => !signal?.aborted && request.send(body))
                .catch(reject);
        });

        const cleanup = () =>
            abort && signal?.removeEventListener('abort', abort);
        response.then(cleanup, cleanup);

        return {
            response,
            upload: this.streamFromProgress(request.upload),
            download: this.streamFromProgress(request)
        };
    };

    requestFetch = <B>({
        path,
        method,
        headers,
        withCredentials,
        body,
        signal,
        timeout,
        responseType
    }: Request): RequestResult<B> => {
        const { EventTarget, Headers, ReadableStream, fetch } = this.runtime;

        if (!EventTarget || !Headers || !ReadableStream || !fetch)
            throw new ReferenceError('Fetch runtime is missing required APIs');

        const signals: AbortSignal[] = [];
        if (signal) signals.push(signal);
        if (timeout) signals.push(AbortSignal.timeout(timeout));

        const requestHeaders = new Headers(headers);

        switch (responseType) {
            case 'text':
                requestHeaders.set('Accept', 'text/plain');
                break;
            case 'json':
                requestHeaders.set('Accept', 'application/json');
                break;
            case 'document':
                requestHeaders.set(
                    'Accept',
                    'text/html, application/xhtml+xml, application/xml'
                );
                break;
            case 'arraybuffer':
            case 'blob':
                requestHeaders.set('Accept', 'application/octet-stream');
        }
        const isStream = body instanceof ReadableStream;
        var upload: AsyncGenerator<ProgressData> | undefined;

        if (isStream) {
            const uploadProgress = new EventTarget();

            body = ReadableStream.from(
                this.emitStreamProgress(
                    body,
                    +(requestHeaders.get('Content-Length') ?? NaN),
                    uploadProgress
                )
            );
            upload = this.streamFromProgress(uploadProgress);
        }
        const downloadProgress = new EventTarget();

        const response = fetch(path + '', {
            method,
            headers: requestHeaders,
            credentials: withCredentials ? 'include' : 'same-origin',
            body,
            signal: signals[1] ? AbortSignal.any(signals) : signals[0],
            // @ts-expect-error https://developer.chrome.com/docs/capabilities/web-apis/fetch-streaming-requests
            duplex: isStream ? 'half' : undefined
        }).then(response =>
            this.parseResponse<B>(response, responseType, downloadProgress)
        );
        const download = this.streamFromProgress(downloadProgress);

        return { response, upload, download };
    };

    parseResponse = async <B>(
        { status, statusText, headers, body }: globalThis.Response,
        responseType: Request['responseType'],
        downloadProgress: ProgressEventTarget
    ): Promise<Response<B>> => {
        const { ReadableStream } = this.runtime;

        if (!ReadableStream)
            throw new ReferenceError(
                'ReadableStream is not available in runtime'
            );
        const contentType = headers.get('Content-Type') || '';
        const header = this.parseHeaders(
            [...headers].map(([key, value]) => `${key}: ${value}`).join('\n')
        );
        if (status === 204 || !body)
            return { status, statusText, headers: header, body: undefined };

        const stream = ReadableStream.from(
            this.emitStreamProgress(
                ReadableStream.from(body as ReadableStreamLike),
                +(headers.get('Content-Length') ?? NaN),
                downloadProgress
            )
        );
        const rBody = await this.parseFetchBody<B>(
            stream,
            contentType,
            responseType
        );
        return { status, statusText, headers: header, body: rBody };
    };

    parseFetchBody = async <B>(
        stream: ReadableStream<Uint8Array>,
        contentType: string,
        responseType: Request['responseType']
    ) => {
        const { Blob } = this.runtime;

        if (!Blob) throw new ReferenceError('Blob is not available in runtime');

        const blob = new Blob(await Array.fromAsync(stream), {
            type: contentType
        });

        if (responseType === 'blob') return blob as B;

        if (responseType === 'arraybuffer') return blob.arrayBuffer() as B;

        const text = await blob.text();

        if (responseType === 'text') return text as B;

        return this.parseBody<B>(text, contentType);
    };

    get rawRequest() {
        return typeof this.runtime.XMLHttpRequest === 'function'
            ? this.requestXHR
            : this.requestFetch;
    }

    /**
     * Sends a `HEAD` request, falling back to simulation when the server does
     * not support `HEAD`. Tries, in order:
     * 1. A standard `HEAD` request via `fetch()`.
     * 2. A `Range` GET to retrieve the first {@link FILE_TYPE_MAGIC_NUMBER_SIZE}
     *    bytes (magic-number file header).
     * 3. A plain `GET` that reads the first {@link FILE_TYPE_MAGIC_NUMBER_SIZE}
     *    bytes then cancels the body stream.
     */
    requestHead = async ({
        path,
        headers,
        withCredentials,
        timeout,
        signal
    }: Request): Promise<HeadResponse> => {
        const { Headers, fetch } = this.runtime;

        if (!Headers || !fetch)
            throw new ReferenceError('Fetch runtime is missing required APIs');

        const normalizedHeaders = new Headers(headers);

        const signals: AbortSignal[] = [];
        if (signal) signals.push(signal);
        if (timeout) signals.push(AbortSignal.timeout(timeout));

        const fetchOptions: RequestInit = {
            credentials: withCredentials ? 'include' : 'same-origin',
            signal: signals[1] ? AbortSignal.any(signals) : signals[0]
        };
        const toHeaders = (raw: Headers) =>
            parseHeaders([...raw].map(([k, v]) => `${k}: ${v}`).join('\n'));

        // Tier 1: fetch() HEAD
        try {
            const response = await fetch(path + '', {
                method: 'HEAD',
                ...fetchOptions,
                headers: normalizedHeaders
            });
            if (response.ok) return { headers: toHeaders(response.headers) };
        } catch {
            fetchOptions.signal?.throwIfAborted();
            // HEAD not supported; fall through to simulation tiers
        }

        // Tier 2: Range GET – read magic-number bytes only
        try {
            const response = await fetch(path + '', {
                ...fetchOptions,
                headers: {
                    ...normalizedHeaders,
                    Range: `bytes=0-${FILE_TYPE_MAGIC_NUMBER_SIZE - 1}`
                }
            });
            if (!response.ok)
                throw new Error(`${response.status} ${response.statusText}`);

            return {
                headers: toHeaders(response.headers),
                body: await response.arrayBuffer()
            };
        } catch {
            fetchOptions.signal?.throwIfAborted();
            // Server does not support Range requests; fall back to plain GET
        }

        // Tier 3: plain GET – read magic-number bytes then cancel the body stream
        const response = await fetch(path, {
            ...fetchOptions,
            headers: normalizedHeaders
        });
        const body = await this.readBytes(
            ReadableStream.from(response.body as ReadableStreamLike),
            FILE_TYPE_MAGIC_NUMBER_SIZE
        );
        return { headers: toHeaders(response.headers), body };
    };

    /**
     * Sends a {@link Request}, with automatic HEAD-simulation fallback for
     * servers that do not support the `HEAD` method.
     */
    request = <B>(option: Request): RequestResult<B> => {
        if (option.method !== 'HEAD') return this.rawRequest<B>(option);

        const response = this.requestHead(option).then(
            ({ headers, body }) =>
                ({
                    status: 204,
                    statusText: 'No Content',
                    headers,
                    body
                }) as Response<B>
        );
        return {
            response,
            download: (async function* (): AsyncGenerator<ProgressData> {})()
        };
    };
}

export const {
    requestXHR,
    requestFetch,
    normalizeHeaders,
    parseHeaders,
    parseResponse,
    parseBody,
    parseFetchBody,
    rawRequest,
    requestHead,
    request
} = new HTTPToolkit();
