import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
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

describe('ProcessHunter daemon discovery', () => {
    let tempDir: string | undefined;
    let servers: http.Server[] = [];

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agq-daemon-test-'));
        servers = [];
    });

    afterEach(async () => {
        for (const srv of servers) {
            await closeServer(srv);
        }
        servers = [];
        if (tempDir) {
            fs.rmSync(tempDir, { recursive: true, force: true });
            tempDir = undefined;
        }
    });

    it('discovers and verifies a live hub from hub_<port>.json', async () => {
        const validToken = 'daemon-csrf-token-abc-123';
        const { server, port } = await startMockServer((req, res) => {
            if (req.url === API_ENDPOINTS.GET_USER_STATUS && req.headers['x-codeium-csrf-token'] === validToken) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end('{"userStatus":{}}');
                return;
            }
            res.writeHead(401);
            res.end('{"code":"unauthenticated"}');
        });
        servers.push(server);

        const discoveryFile = path.join(tempDir!, `hub_${port}.json`);
        fs.writeFileSync(discoveryFile, JSON.stringify({
            pid: process.pid,
            httpPort: port,
            httpsPort: port + 1,
            lsVersion: '2.39.0',
            csrfToken: validToken,
        }), 'utf8');

        const hunter = new ProcessHunter();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const result = await (hunter as any).scanByDaemonDiscovery(tempDir);

        expect(result).toEqual({
            extensionPort: port,
            connectPort: port,
            csrfToken: validToken,
            protocol: 'http',
        });
        expect(hunter.getLastDiagnostics().scan_method).toBe('daemon_discovery');
        expect(hunter.getLastDiagnostics().verification_success).toBe(true);
    });

    it('ignores dead PIDs, malformed files, and non-hub files while picking newest live hub', async () => {
        const oldToken = 'old-hub-token-111';
        const newToken = 'new-hub-token-222';

        const oldMock = await startMockServer((req, res) => {
            if (req.url === API_ENDPOINTS.GET_USER_STATUS && req.headers['x-codeium-csrf-token'] === oldToken) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end('{"userStatus":{}}');
                return;
            }
            res.writeHead(401);
            res.end();
        });
        const newMock = await startMockServer((req, res) => {
            if (req.url === API_ENDPOINTS.GET_USER_STATUS && req.headers['x-codeium-csrf-token'] === newToken) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end('{"userStatus":{}}');
                return;
            }
            res.writeHead(401);
            res.end();
        });
        servers.push(oldMock.server, newMock.server);

        // 非目标文件名、损坏 JSON、非法 token、不存在的 PID
        fs.writeFileSync(path.join(tempDir!, 'other.json'), '{"pid":1}', 'utf8');
        fs.writeFileSync(path.join(tempDir!, 'hub_11111.json'), '{broken json', 'utf8');
        fs.writeFileSync(path.join(tempDir!, 'hub_22222.json'), JSON.stringify({
            pid: process.pid,
            httpPort: 22222,
            csrfToken: 'bad token; inject',
        }), 'utf8');
        fs.writeFileSync(path.join(tempDir!, 'hub_33333.json'), JSON.stringify({
            pid: 99999999,
            httpPort: 33333,
            csrfToken: 'dead-pid-token',
        }), 'utf8');

        const oldFile = path.join(tempDir!, `hub_${oldMock.port}.json`);
        const newFile = path.join(tempDir!, `hub_${newMock.port}.json`);

        fs.writeFileSync(oldFile, JSON.stringify({
            pid: process.pid,
            httpPort: oldMock.port,
            csrfToken: oldToken,
        }), 'utf8');
        fs.writeFileSync(newFile, JSON.stringify({
            pid: process.pid,
            httpPort: newMock.port,
            csrfToken: newToken,
        }), 'utf8');

        const earlier = new Date(Date.now() - 60_000);
        const later = new Date();
        fs.utimesSync(oldFile, earlier, earlier);
        fs.utimesSync(newFile, later, later);

        const hunter = new ProcessHunter();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const result = await (hunter as any).scanByDaemonDiscovery(tempDir);

        expect(result).toEqual({
            extensionPort: newMock.port,
            connectPort: newMock.port,
            csrfToken: newToken,
            protocol: 'http',
        });
    });

    it('returns null gracefully when daemon directory does not exist', async () => {
        const hunter = new ProcessHunter();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const result = await (hunter as any).scanByDaemonDiscovery(path.join(tempDir!, 'non-existent'));
        expect(result).toBeNull();
    });
});

