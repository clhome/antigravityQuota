import * as http from 'http';
import { AddressInfo } from 'net';
import { ProcessHunter } from './hunter';
import { API_ENDPOINTS } from '../shared/constants';

type RouteHandler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

function startMockServer(handler: RouteHandler): Promise<{ server: http.Server; port: number }> {
    return new Promise((resolve, reject) => {
        const server = http.createServer(handler);
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address() as AddressInfo;
            resolve({ server, port: addr.port });
        });
    });
}

function closeServer(server: http.Server | undefined): Promise<void> {
    if (!server) {
        return Promise.resolve();
    }
    return new Promise(resolve => {
        server.close(() => resolve());
    });
}

describe('ProcessHunter port verification', () => {
    let activeServer: http.Server | undefined;

    afterEach(async () => {
        await closeServer(activeServer);
        activeServer = undefined;
    });

    it('verifies HTTP port via GetUserStatus even when GetUnleashData returns 404', async () => {
        const validToken = 'test-csrf-token-123';
        const { server, port } = await startMockServer((req, res) => {
            if (req.url === API_ENDPOINTS.GET_UNLEASH_DATA) {
                res.writeHead(404);
                res.end('404 page not found');
                return;
            }
            if (req.url === API_ENDPOINTS.GET_USER_STATUS) {
                if (req.headers['x-codeium-csrf-token'] === validToken) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end('{"userStatus":{}}');
                } else {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end('{"code":"unauthenticated"}');
                }
                return;
            }
            res.writeHead(404);
            res.end();
        });
        activeServer = server;

        const hunter = new ProcessHunter();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const result = await (hunter as any).verifyAndConnect({
            pid: 12345,
            extensionPort: port,
            csrfToken: validToken,
        });

        expect(result).toEqual({
            extensionPort: port,
            connectPort: port,
            csrfToken: validToken,
            protocol: 'http',
        });
    });

    it('falls back to GetUnleashData when GetUserStatus returns 404', async () => {
        const validToken = 'legacy-csrf-token';
        const { server, port } = await startMockServer((req, res) => {
            if (req.url === API_ENDPOINTS.GET_USER_STATUS) {
                res.writeHead(404);
                res.end();
                return;
            }
            if (req.url === API_ENDPOINTS.GET_UNLEASH_DATA) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end('{}');
                return;
            }
            res.writeHead(404);
            res.end();
        });
        activeServer = server;

        const hunter = new ProcessHunter();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const protocol = await (hunter as any).pingPort(port, validToken);
        expect(protocol).toBe('http');
    });

    it('rejects port when GetUserStatus returns 401 for invalid CSRF token', async () => {
        const { server, port } = await startMockServer((req, res) => {
            if (req.url === API_ENDPOINTS.GET_USER_STATUS) {
                res.writeHead(401, { 'Content-Type': 'application/json' });
                res.end('{"code":"unauthenticated"}');
                return;
            }
            res.writeHead(404);
            res.end();
        });
        activeServer = server;

        const hunter = new ProcessHunter();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const protocol = await (hunter as any).pingPort(port, 'wrong-token');
        expect(protocol).toBeNull();
    });
});

