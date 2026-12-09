import { describe, it } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import expect from 'expect';

import {
    Blob,
    mockHTTPRuntime,
    ReadableStream,
    XMLHttpRequest
} from './XMLHttpRequest';

import { defaultHTTPRuntime, HTTPToolkit, parseBody } from '../source';

const mockFetch: typeof globalThis.fetch = async (input, init) => {
    if (init?.body instanceof ReadableStream) await Array.fromAsync(init.body);

    const data = String(input).endsWith('/1') ? { id: 1 } : { title: 'KoAJAX' };
    const text = JSON.stringify(data);

    return new Response(text, {
        status: 200,
        headers: {
            'Content-Type': 'application/json',
            'Content-Length': new TextEncoder().encode(text).byteLength + ''
        }
    });
};
const { requestFetch, requestXHR } = new HTTPToolkit({
    ...mockHTTPRuntime,
    fetch: mockFetch
});

describe('HTTP Request', () => {
    it('should return a Promise & an Observable with fetch()', async () => {
        const { download, response } = requestFetch<{ id: number }>({
            path: 'https://jsonplaceholder.typicode.com/posts/1',
            responseType: 'json'
        });
        expect(Symbol.asyncIterator in download).toBeTruthy();

        const { loaded, total } = (await Array.fromAsync(download)).at(-1) || {
            loaded: 0,
            total: 0
        };
        expect(loaded).toBeGreaterThanOrEqual(total);

        const { body } = await response;

        expect(body).toMatchObject({ id: 1 });
    });

    it('should return a Promise & 2 Observable with fetch() & Readable Stream', async () => {
        const blob = new Blob([JSON.stringify({ title: 'KoAJAX' })], {
            type: 'application/json'
        });
        const { upload, download, response } = requestFetch<{ title: string }>({
            method: 'POST',
            path: 'https://jsonplaceholder.typicode.com/posts',
            headers: {
                'Content-Type': blob.type,
                'Content-Length': blob.size + ''
            },
            body: ReadableStream.from(blob.stream()),
            responseType: 'json'
        });
        expect(Symbol.asyncIterator in upload!).toBeTruthy();
        expect(Symbol.asyncIterator in download).toBeTruthy();

        const { loaded, total } = (await Array.fromAsync(upload!)).at(-1) || {
            loaded: 0,
            total: 0
        };
        expect(loaded).toBeGreaterThanOrEqual(total);

        const { body } = await response;

        expect(body).toMatchObject({ title: 'KoAJAX' });
    });

    it('should return a Promise & 2 Observable with XHR', async () => {
        const { upload, download, response } = requestXHR({
            path: '/200',
            responseType: 'json'
        });

        expect(Symbol.asyncIterator in upload!).toBeTruthy();
        expect(Symbol.asyncIterator in download).toBeTruthy();

        expect(await response).toEqual({
            status: 200,
            statusText: 'OK',
            headers: { 'Content-Type': 'application/json' },
            body: { message: 'Hello, World!' }
        });
    });

    it('should parse a JSON string response without responseType', async () => {
        const { response } = requestXHR({ path: '/200' });

        expect(await response).toMatchObject({
            body: { message: 'Hello, World!' }
        });
    });

    it('should use parseJSON for `json` responseType', async () => {
        const { response } = requestXHR({ path: '/202', responseType: 'json' });

        expect((await response).body).toEqual({
            timestamp: new Date('2024-01-02')
        });
    });

    it('should parse HTML with the shared document parser', async () => {
        const document = await parseBody<Document>(
            '<main>KoAJAX</main>',
            'text/html'
        );
        expect(document).toBeInstanceOf(Document);
        expect(document.querySelector('main')?.textContent).toBe('KoAJAX');
    });

    it('should send a Readable Stream with XHR', async () => {
        const blob = new Blob([JSON.stringify({ name: 'KoAJAX' })], {
            type: 'application/json'
        });
        const body = ReadableStream.from(blob.stream());
        const { response } = requestXHR({
            method: 'POST',
            path: '/201',
            body,
            responseType: 'json'
        });
        expect(await response).toEqual({
            status: 201,
            statusText: 'Created',
            headers: { 'Content-Type': 'application/json' },
            body: { name: 'KoAJAX' }
        });
        expect(body.locked).toBe(false);
    });

    it('should map withCredentials to Fetch credentials', async () => {
        const credentials: (RequestCredentials | undefined)[] = [];
        const toolkit = new HTTPToolkit({
            ...mockHTTPRuntime,
            fetch: async (input, init) => {
                credentials.push(init?.credentials);
                return mockFetch(input, init);
            }
        });
        for (const withCredentials of [undefined, false, true]) {
            const { response } = toolkit.requestFetch({
                path: 'https://example.com/1',
                withCredentials
            });
            await response;
        }
        expect(credentials).toEqual(['same-origin', 'same-origin', 'include']);
    });

    it('should reject a pre-aborted XHR without sending', async () => {
        let sends = 0;
        class TrackingXHR extends XMLHttpRequest {
            send(body: Parameters<XMLHttpRequest['send']>[0]) {
                sends++;
                super.send(body);
            }
        }
        const toolkit = new HTTPToolkit({
            ...mockHTTPRuntime,
            XMLHttpRequest:
                TrackingXHR as unknown as typeof globalThis.XMLHttpRequest
        });
        const controller = new AbortController();
        const reason = new Error('cancelled before request');
        controller.abort(reason);

        const { response } = toolkit.requestXHR({
            path: '/200',
            signal: controller.signal
        });
        await expect(response).rejects.toBe(reason);
        expect(sends).toBe(0);
    });

    it('should reject with the abort reason while buffering without sending', async () => {
        let sends = 0;
        class TrackingXHR extends XMLHttpRequest {
            send(body: Parameters<XMLHttpRequest['send']>[0]) {
                sends++;
                super.send(body);
            }
        }
        const toolkit = new HTTPToolkit({
            ...mockHTTPRuntime,
            XMLHttpRequest:
                TrackingXHR as unknown as typeof globalThis.XMLHttpRequest
        });
        const controller = new AbortController();
        const reason = new Error('cancelled during buffering');
        let cancelled: unknown;
        const body = new ReadableStream<Uint8Array>({
            cancel(reason) {
                cancelled = reason;
            }
        });
        const { response } = toolkit.requestXHR({
            method: 'POST',
            path: '/201',
            body,
            signal: controller.signal
        });
        await setTimeout(0);
        controller.abort(reason);
        await expect(response).rejects.toBe(reason);

        await setTimeout(0);
        expect(sends).toBe(0);
        expect(cancelled).toBe(reason);
        expect(body.locked).toBe(false);
    });

    it('should reject with the abort reason after an XHR has started', async () => {
        const controller = new AbortController();
        const reason = new Error('cancelled in flight');
        const { response } = requestXHR({
            path: '/200',
            signal: controller.signal
        });
        await Promise.resolve();
        controller.abort(reason);

        await expect(response).rejects.toBe(reason);
    });

    it('should reject when aborted while parsing the XHR response', async () => {
        const toolkit = new HTTPToolkit(mockHTTPRuntime);
        let finish!: () => void;
        let started!: () => void;
        const parsing = new Promise<void>(resolve => (started = resolve));
        toolkit.parseBody = async <T>() => {
            started();
            await new Promise<void>(resolve => (finish = resolve));
            return {} as T;
        };
        const controller = new AbortController();
        const reason = new Error('cancelled during parsing');
        const { response } = toolkit.requestXHR({
            path: '/200',
            signal: controller.signal
        });
        await parsing;
        controller.abort(reason);
        await expect(response).rejects.toBe(reason);
        finish();
    });

    it('should reject when the XHR request body stream fails', async () => {
        const reason = new Error('body stream failed');
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.error(reason);
            }
        });
        const { response } = requestXHR({ method: 'POST', path: '/201', body });

        await expect(response).rejects.toBe(reason);
        expect(body.locked).toBe(false);
    });
});

describe('HEAD simulation fallback', () => {
    const createToolkit = (fetch: typeof globalThis.fetch) =>
        new HTTPToolkit({ ...mockHTTPRuntime, fetch });

    it('should return headers when HEAD succeeds', async () => {
        const mockHeaders = { 'Content-Type': 'text/html' };

        const toolkit = createToolkit((async () => ({
            ok: true,
            headers: new Headers(mockHeaders)
        })) as unknown as typeof globalThis.fetch);

        const result = await toolkit.requestHead({
            path: 'http://example.com/'
        });

        expect(result.headers).toEqual(mockHeaders);
        expect(result.body).toBeUndefined();
    });

    it('should preserve credential settings through HEAD fallback', async () => {
        const credentials: (RequestCredentials | undefined)[] = [];
        const toolkit = createToolkit(async (_input, init) => {
            credentials.push(init?.credentials);

            return credentials.length % 2 === 1
                ? new Response(null, { status: 405 })
                : new Response(new Uint8Array([1]), { status: 206 });
        });
        await toolkit.requestHead({ path: 'http://example.com/' });
        await toolkit.requestHead({
            path: 'http://example.com/',
            withCredentials: true
        });
        expect(credentials).toEqual([
            'same-origin',
            'same-origin',
            'include',
            'include'
        ]);
    });

    it('should not fall back to GET after HEAD cancellation', async () => {
        const controller = new AbortController();
        const reason = new Error('cancel HEAD');
        let calls = 0;
        const toolkit = createToolkit(async () => {
            calls++;
            controller.abort(reason);
            throw reason;
        });

        await expect(
            toolkit.requestHead({
                path: 'http://example.com/',
                signal: controller.signal
            })
        ).rejects.toBe(reason);
        expect(calls).toBe(1);
    });

    it('should fall back to Range GET when HEAD is not supported', async () => {
        const mockBody = new ArrayBuffer(4100),
            mockHeaders = {
                'Content-Type': 'application/octet-stream',
                'Content-Range': 'bytes 0-4099/102400'
            };
        let callCount = 0;

        const toolkit = createToolkit((async () => {
            callCount++;

            if (callCount === 1)
                return {
                    ok: false,
                    status: 405,
                    statusText: 'Method Not Allowed',
                    headers: new Headers()
                } as unknown as Response;

            return {
                ok: true,
                headers: new Headers(mockHeaders),
                arrayBuffer: async () => mockBody,
                body: null
            } as unknown as Response;
        }) as typeof globalThis.fetch);

        const result = await toolkit.requestHead({
            path: 'http://example.com/file.bin'
        });

        expect(result.headers).toEqual(mockHeaders);
        expect(result.body).toBe(mockBody);
    });

    it('should fall back to plain GET when Range GET is also unsupported', async () => {
        const mockHeaders = { 'Content-Type': 'application/octet-stream' };
        let callCount = 0;

        const toolkit = createToolkit((async () => {
            callCount++;

            if (callCount === 1) throw new Error('HEAD not supported');

            if (callCount === 2) throw new Error('Range Not Satisfiable');

            return {
                headers: new Headers(mockHeaders),
                body: new ReadableStream({
                    start: controller => controller.close()
                })
            } as unknown as Response;
        }) as typeof globalThis.fetch);

        const { headers } = await toolkit.requestHead({
            path: 'http://example.com/file.bin'
        });

        expect(headers).toEqual(mockHeaders);
    });

    it('should expose HEAD simulation via request()', async () => {
        const mockHeaders = { 'Content-Type': 'text/plain' };

        const toolkit = createToolkit((async () => ({
            ok: true,
            headers: new Headers(mockHeaders)
        })) as unknown as typeof globalThis.fetch);

        const { response } = toolkit.request({
            method: 'HEAD',
            path: 'http://example.com/'
        });
        const result = await response;

        expect(result.status).toBe(204);
        expect(result.headers).toEqual(mockHeaders);
    });
});

describe('HTTPToolkit', () => {
    it('should use injected fetch in requestFetch', async () => {
        let fetchCalled = false;

        const mockFetch = async () => {
            fetchCalled = true;

            return {
                status: 204,
                statusText: 'No Content',
                headers: new Headers(),
                body: new ReadableStream({
                    start: controller => controller.close()
                })
            } as unknown as globalThis.Response;
        };

        const toolkit = new HTTPToolkit({
            ...defaultHTTPRuntime,
            XMLHttpRequest: undefined,
            fetch: mockFetch as unknown as typeof globalThis.fetch
        });

        expect(toolkit.rawRequest).toBe(toolkit.requestFetch);

        const { response } = toolkit.requestFetch({
            path: 'http://example.com/test'
        });
        const result = await response;

        expect(fetchCalled).toBe(true);
        expect(result.status).toBe(204);
    });

    it('should use injected XMLHttpRequest in requestXHR', async () => {
        const { XMLHttpRequest } = await import('./XMLHttpRequest');

        const toolkit = new HTTPToolkit({
            ...defaultHTTPRuntime,
            XMLHttpRequest:
                XMLHttpRequest as unknown as typeof globalThis.XMLHttpRequest,
            fetch: globalThis.fetch
        });

        expect(toolkit.rawRequest).toBe(toolkit.requestXHR);

        const { response } = toolkit.requestXHR({
            path: '/200',
            responseType: 'json'
        });

        expect(await response).toEqual({
            status: 200,
            statusText: 'OK',
            headers: { 'Content-Type': 'application/json' },
            body: { message: 'Hello, World!' }
        });
    });
});
