/**
 * antigravityQuota - 进程探测
 *
 * 只做一件事：在**本机**找到 Antigravity 的 language server，
 * 并返回 {connectPort, csrfToken}。
 *
 * 加固点：
 *  - 所有网络探测固定指向 127.0.0.1，端口经数值校验；
 *  - CSRF token 经格式校验后才参与请求；
 *  - 命令输出与 HTTP 响应均有大小上限；
 *  - 探测请求完成后主动销毁 socket。
 */

import { exec } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as os from 'os';
import * as path from 'path';
import * as process from 'process';
import { WindowsStrategy, UnixStrategy } from './strategies';
import { logger } from '../shared/log_service';
import { API_ENDPOINTS, PLATFORM_PROCESS_CANDIDATES, REQUEST_METADATA, TIMING } from '../shared/constants';
import { isValidCsrfToken, isValidPort } from '../shared/env_guard';
import { EnvironmentScanResult, PlatformStrategy, ProcessInfo, ScanDiagnostics } from '../shared/types';

const execAsync = promisify(exec);
const LOCAL_HOST = '127.0.0.1';
const MAX_COMMAND_OUTPUT = TIMING.MAX_COMMAND_OUTPUT_BYTES;
const HUB_DISCOVERY_FILENAME_RE = /^hub_\d+\.json$/;
const MAX_HUB_DISCOVERY_FILE_BYTES = 64 * 1024;

interface HubDiscoveryPayload {
    pid?: unknown;
    httpPort?: unknown;
    httpsPort?: unknown;
    csrfToken?: unknown;
}

/**
 * 进程探测类：负责扫描系统进程，找到 Antigravity Language Server
 */
export class ProcessHunter {
    private strategy: PlatformStrategy;
    private targetProcess: string;
    private targetProcesses: readonly string[];
    private lastDiagnostics: ScanDiagnostics = {
        scan_method: 'unknown',
        target_process: '',
        attempts: 0,
        found_candidates: 0,
    };

    constructor() {
        logger.debug(`Initializing ProcessHunter (platform=${process.platform}, arch=${process.arch})`);

        if (process.platform === 'win32') {
            this.strategy = new WindowsStrategy();
            this.targetProcesses = PLATFORM_PROCESS_CANDIDATES.win32;
            this.targetProcess = this.targetProcesses[0];
        } else if (process.platform === 'darwin') {
            this.strategy = new UnixStrategy('darwin');
            this.targetProcesses = PLATFORM_PROCESS_CANDIDATES.darwin;
            this.targetProcess = this.targetProcesses[0];
        } else {
            this.strategy = new UnixStrategy('linux');
            this.targetProcesses = PLATFORM_PROCESS_CANDIDATES.linux;
            this.targetProcess = this.targetProcesses[0];
        }

        logger.debug(`Target processes: ${this.targetProcesses.join(', ')}`);
    }

    /**
     * 扫描环境，查找 Antigravity 进程
     * @param maxAttempts 最大尝试次数（默认 3 次）
     */
    async scanEnvironment(maxAttempts: number = 3): Promise<EnvironmentScanResult | null> {
        const attempts = Math.max(1, Math.min(5, Math.floor(maxAttempts) || 1));
        logger.info(`Scanning environment, max attempts: ${attempts}`);

        // 优先从新版 agy --hub 生成的本地发现文件 (~/.gemini/antigravity/daemon/hub_*.json) 定位服务
        // 新版 agy.exe 不再将 --csrf_token 暴露在命令行参数中，此方式跨平台且无需启动 PowerShell/ps
        const resultByDaemon = await this.scanByDaemonDiscovery();
        if (resultByDaemon) {
            return resultByDaemon;
        }

        const resultByName = await this.scanByProcessName(attempts);
        if (resultByName) {
            return resultByName;
        }

        logger.info('Process name search failed, trying keyword search (csrf_token)...');
        const resultByKeyword = await this.scanByKeyword();
        if (resultByKeyword) {
            return resultByKeyword;
        }

        await this.runDiagnostics();
        return null;
    }

    /**
     * 优先方案：只读扫描本地 ~/.gemini/antigravity/daemon/hub_*.json 发现文件。
     * 新版 agy --hub 将 { pid, httpPort, httpsPort, csrfToken } 写入该目录而非命令行参数。
     */
    private async scanByDaemonDiscovery(daemonDir?: string): Promise<EnvironmentScanResult | null> {
        const targetDir = daemonDir ?? path.join(os.homedir(), '.gemini', 'antigravity', 'daemon');
        this.lastDiagnostics = {
            scan_method: 'daemon_discovery',
            target_process: this.targetProcesses.join(', '),
            attempts: 1,
            found_candidates: 0,
        };

        let entries: string[];
        try {
            entries = fs.readdirSync(targetDir).filter(name => HUB_DISCOVERY_FILENAME_RE.test(name));
        } catch {
            logger.debug('[DaemonDiscovery] Daemon directory unavailable, falling back to process scan');
            return null;
        }

        if (entries.length === 0) {
            logger.debug('[DaemonDiscovery] No hub_*.json discovery files found');
            return null;
        }

        // 按修改时间倒序排列，优先探测最新启动的 Hub 实例
        const filesWithMtime: Array<{ filePath: string; mtimeMs: number }> = [];
        for (const name of entries) {
            const filePath = path.join(targetDir, name);
            try {
                const stat = fs.statSync(filePath);
                if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_HUB_DISCOVERY_FILE_BYTES) {
                    continue;
                }
                filesWithMtime.push({ filePath, mtimeMs: stat.mtimeMs });
            } catch {
                // 忽略不可读或刚被清理的文件
            }
        }

        filesWithMtime.sort((a, b) => b.mtimeMs - a.mtimeMs);

        const candidates: Array<{ pid: number; ports: number[]; csrfToken: string }> = [];
        for (const { filePath } of filesWithMtime) {
            try {
                const raw = fs.readFileSync(filePath, 'utf8');
                const parsed = JSON.parse(raw) as HubDiscoveryPayload;
                const pid = typeof parsed?.pid === 'number' ? parsed.pid : Number(parsed?.pid);
                if (!Number.isInteger(pid) || pid <= 0 || !this.isProcessAlive(pid)) {
                    continue;
                }

                if (!isValidCsrfToken(parsed?.csrfToken)) {
                    continue;
                }

                const ports: number[] = [];
                if (isValidPort(parsed?.httpPort)) {
                    ports.push(parsed.httpPort);
                }
                if (isValidPort(parsed?.httpsPort) && !ports.includes(parsed.httpsPort)) {
                    ports.push(parsed.httpsPort);
                }
                if (ports.length === 0) {
                    continue;
                }

                candidates.push({ pid, ports, csrfToken: parsed.csrfToken });
            } catch {
                // 忽略损坏或格式不符的文件
            }
        }

        this.lastDiagnostics.found_candidates = candidates.length;
        if (candidates.length === 0) {
            logger.debug('[DaemonDiscovery] No live Antigravity hub candidates found');
            return null;
        }

        logger.info(`[DaemonDiscovery] Found ${candidates.length} live hub candidate(s)`);
        for (const candidate of candidates) {
            logger.info(`[DaemonDiscovery] Checking hub PID=${candidate.pid}, ports=${candidate.ports.join(',')}`);
            this.lastDiagnostics.ports = candidate.ports;
            const verified = await this.verifyConnection(candidate.ports, candidate.csrfToken);
            this.lastDiagnostics.verified_port = verified?.port ?? null;
            this.lastDiagnostics.verification_success = Boolean(verified);

            if (verified) {
                logger.info(`Connection verified on port ${verified.port} (${verified.protocol.toUpperCase()}) via daemon discovery`);
                return {
                    extensionPort: candidate.ports[0],
                    connectPort: verified.port,
                    csrfToken: candidate.csrfToken,
                    protocol: verified.protocol,
                };
            }
        }

        logger.warn('[DaemonDiscovery] All live hub candidates failed verification, falling back to process scan');
        return null;
    }

    /** 检查本地 PID 是否仍在运行（跨平台，不向目标进程发送实际信号） */
    private isProcessAlive(pid: number): boolean {
        try {
            process.kill(pid, 0);
            return true;
        } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            return code === 'EPERM';
        }
    }

    getLastDiagnostics(): ScanDiagnostics {
        return { ...this.lastDiagnostics };
    }

    private async scanByProcessName(maxAttempts: number): Promise<EnvironmentScanResult | null> {
        let powershellTimeoutRetried = false;
        this.lastDiagnostics = {
            scan_method: 'process_name',
            target_process: this.targetProcesses.join(', '),
            attempts: maxAttempts,
            found_candidates: 0,
        };

        for (let i = 0; i < maxAttempts; i++) {
            logger.debug(`Attempt ${i + 1}/${maxAttempts} (by process name)...`);

            for (const targetName of this.targetProcesses) {
                this.targetProcess = targetName;
                try {
                    const cmd = this.strategy.getProcessListCommand(targetName);
                    const { stdout, stderr } = await execAsync(cmd, {
                        timeout: TIMING.PROCESS_CMD_TIMEOUT_MS,
                        maxBuffer: MAX_COMMAND_OUTPUT,
                    });

                    if (stderr && stderr.trim()) {
                        logger.warn(`Command stderr: ${stderr.substring(0, 500)}`);
                    }

                    if (!stdout || !stdout.trim()) {
                        continue;
                    }

                    const candidates = this.strategy.parseProcessInfo(stdout);
                    if (candidates.length > 0) {
                        logger.info(`Found ${candidates.length} candidate process(es) for ${targetName}`);
                        this.lastDiagnostics.found_candidates = candidates.length;

                        for (const info of candidates) {
                            logger.info(`Checking process PID=${info.pid}, extPort=${info.extensionPort}`);
                            const result = await this.verifyAndConnect(info);
                            if (result) {
                                return result;
                            }
                        }
                        logger.warn(`All candidates for ${targetName} failed verification in this attempt`);
                    }
                } catch (e) {
                    const error = e instanceof Error ? e : new Error(String(e));
                    const errorMsg = error.message.toLowerCase();
                    logger.error(`Attempt ${i + 1} (${targetName}) failed: ${error.message}`);

                    if (process.platform === 'win32' && this.strategy instanceof WindowsStrategy) {
                        if (errorMsg.includes('cannot be loaded because running scripts is disabled') ||
                            errorMsg.includes('executionpolicy') ||
                            errorMsg.includes('禁止运行脚本')) {
                            logger.error('PowerShell execution policy may be blocking scripts. Try: Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned');
                        }
                        if (errorMsg.includes('rpc server') || errorMsg.includes('wmi') || errorMsg.includes('invalid class')) {
                            logger.error('WMI service may not be running. Try: net start winmgmt');
                        }
                        if (!powershellTimeoutRetried &&
                            (errorMsg.includes('timeout') || errorMsg.includes('timed out') || errorMsg.includes('超时'))) {
                            logger.warn('PowerShell command timed out (likely cold start), retrying after warm-up...');
                            powershellTimeoutRetried = true;
                            i--;
                            await this.delay(3000);
                            break;
                        }
                    }
                }
            }

            if (i < maxAttempts - 1) {
                await this.delay(100);
            }
        }

        return null;
    }

    /** 备用方案：按关键字扫描（查找包含 csrf_token 的进程），仅 Windows */
    private async scanByKeyword(): Promise<EnvironmentScanResult | null> {
        if (process.platform !== 'win32' || !(this.strategy instanceof WindowsStrategy)) {
            return null;
        }

        this.lastDiagnostics = {
            scan_method: 'keyword',
            target_process: this.targetProcess,
            attempts: 1,
            found_candidates: 0,
        };

        try {
            const cmd = (this.strategy as WindowsStrategy).getProcessByKeywordCommand();
            const { stdout, stderr } = await execAsync(cmd, {
                timeout: TIMING.PROCESS_CMD_TIMEOUT_MS,
                maxBuffer: MAX_COMMAND_OUTPUT,
            });

            if (stderr) {
                logger.warn(`StdErr: ${stderr}`);
            }

            const candidates = this.strategy.parseProcessInfo(stdout);
            if (candidates.length > 0) {
                logger.info(`Found ${candidates.length} keyword candidate(s)`);
                this.lastDiagnostics.found_candidates = candidates.length;

                for (const info of candidates) {
                    logger.info(`Checking keyword candidate: PID=${info.pid}`);
                    const result = await this.verifyAndConnect(info);
                    if (result) {
                        return result;
                    }
                }
            }
        } catch (e) {
            const error = e instanceof Error ? e : new Error(String(e));
            logger.error(`Keyword search failed: ${error.message}`);
        }

        return null;
    }

    private async verifyAndConnect(info: ProcessInfo): Promise<EnvironmentScanResult | null> {
        if (!isValidCsrfToken(info.csrfToken)) {
            logger.warn(`Rejecting candidate PID=${info.pid}: malformed csrf token`);
            return null;
        }

        // 若命令行中已显式携带合法端口，优先直接验证（秒级响应，避免 PowerShell 冷启动与状态查询报错）
        if (isValidPort(info.extensionPort)) {
            const directVerified = await this.verifyConnection([info.extensionPort], info.csrfToken);
            if (directVerified) {
                this.lastDiagnostics.ports = [info.extensionPort];
                this.lastDiagnostics.verified_port = directVerified.port;
                this.lastDiagnostics.verification_success = true;
                logger.info(`Connection verified on port ${directVerified.port} (${directVerified.protocol.toUpperCase()})`);
                return {
                    extensionPort: info.extensionPort,
                    connectPort: directVerified.port,
                    csrfToken: info.csrfToken,
                    protocol: directVerified.protocol,
                };
            }
        }

        const ports = await this.identifyPorts(info.pid);
        logger.debug(`Listening ports: ${ports.join(', ')}`);

        // 将命令行解析出的端口与操作系统监听端口合并去重
        const candidatePorts = Array.from(new Set(
            info.extensionPort > 0 ? [info.extensionPort, ...ports] : ports,
        )).filter(isValidPort);

        this.lastDiagnostics.ports = candidatePorts;

        if (candidatePorts.length > 0) {
            const verified = await this.verifyConnection(candidatePorts, info.csrfToken);
            this.lastDiagnostics.verified_port = verified?.port ?? null;
            this.lastDiagnostics.verification_success = Boolean(verified);

            if (verified) {
                logger.info(`Connection verified on port ${verified.port} (${verified.protocol.toUpperCase()})`);
                return {
                    extensionPort: info.extensionPort,
                    connectPort: verified.port,
                    csrfToken: info.csrfToken,
                    protocol: verified.protocol,
                };
            }
        }

        return null;
    }

    private async runDiagnostics(): Promise<void> {
        logger.warn('All scan attempts failed, running diagnostics...');
        logger.info(`Target process names: ${this.targetProcesses.join(', ')}`);
        logger.info(`Platform: ${process.platform}, Arch: ${process.arch}`);

        if (process.platform === 'win32') {
            logger.info('Windows troubleshooting tips:');
            logger.info('  1. Ensure Antigravity is running');
            logger.info('  2. Check agy.exe or language_server_windows_x64.exe in Task Manager');
            logger.info('  3. Restart Antigravity');
        }

        try {
            const diagCmd = this.strategy.getDiagnosticCommand();
            const { stdout, stderr } = await execAsync(diagCmd, {
                timeout: 10000,
                maxBuffer: MAX_COMMAND_OUTPUT,
            });

            // 脱敏：隐藏 csrf_token，防止日志泄露
            const sanitize = (text: string): string =>
                text.replace(/(--csrf_token[=\s]+)([a-zA-Z0-9_-]+)/gi, '$1***REDACTED***');

            if (stdout && stdout.trim()) {
                logger.info(`Related processes found:\n${sanitize(stdout).substring(0, 2000)}`);
            } else {
                logger.warn('No related processes found (language_server/agy/antigravity)');
            }

            if (stderr && stderr.trim()) {
                logger.warn(`Diagnostic stderr: ${sanitize(stderr).substring(0, 500)}`);
            }
        } catch (e) {
            const error = e instanceof Error ? e : new Error(String(e));
            logger.error(`Diagnostic command failed: ${error.message}`);
        }
    }

    private async identifyPorts(pid: number): Promise<number[]> {
        try {
            if (this.strategy instanceof UnixStrategy) {
                await this.strategy.ensurePortCommandAvailable();
            }

            const cmd = this.strategy.getPortListCommand(pid);
            const { stdout } = await execAsync(cmd, {
                timeout: TIMING.PROCESS_CMD_TIMEOUT_MS,
                maxBuffer: MAX_COMMAND_OUTPUT,
            });
            return this.strategy.parseListeningPorts(stdout).filter(isValidPort);
        } catch (e) {
            const error = e instanceof Error ? e : new Error(String(e));
            logger.error(`Port identification failed: ${error.message}`);
            return [];
        }
    }

    private async verifyConnection(ports: number[], token: string): Promise<{ port: number; protocol: 'http' | 'https' } | null> {
        for (const port of ports) {
            const protocol = await this.pingPort(port, token);
            if (protocol) {
                return { port, protocol };
            }
        }
        return null;
    }

    /** 探测端口是否为可用的 Antigravity 服务（仅回环地址，自适应 HTTP 与 HTTPS） */
    private async pingPort(port: number, token: string): Promise<'http' | 'https' | null> {
        if (!isValidPort(port) || !isValidCsrfToken(token)) {
            return null;
        }

        // 优先探测 HTTP（新版 agy 原生支持，零开销快速响应）
        const isHttp = await this.probeProtocol(port, token, false);
        if (isHttp) {
            return 'http';
        }

        // 回落探测 HTTPS（兼容旧版自签名服务）
        const isHttps = await this.probeProtocol(port, token, true);
        if (isHttps) {
            return 'https';
        }

        return null;
    }

    private async probeProtocol(port: number, token: string, useHttps: boolean): Promise<boolean> {
        // 优先探测实际取数端点 GetUserStatus（新版 agy 已移除 GetUnleashData 并返回 404）
        const status = await this.probeEndpoint(
            port,
            token,
            useHttps,
            API_ENDPOINTS.GET_USER_STATUS,
            REQUEST_METADATA,
        );
        if (status === 200) {
            return true;
        }
        // 仅在 404 时回落到旧版探活端点 GetUnleashData；连接错误或 401/403 直接失败
        if (status === 404) {
            const legacyStatus = await this.probeEndpoint(
                port,
                token,
                useHttps,
                API_ENDPOINTS.GET_UNLEASH_DATA,
                { wrapper_data: {} },
            );
            return legacyStatus === 200;
        }
        return false;
    }

    private probeEndpoint(
        port: number,
        token: string,
        useHttps: boolean,
        endpoint: string,
        payload: object,
    ): Promise<number | null> {
        return new Promise(resolve => {
            const client = useHttps ? https : http;
            const body = JSON.stringify(payload);
            const options: https.RequestOptions = {
                hostname: LOCAL_HOST,
                port,
                path: endpoint,
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(body),
                    'X-Codeium-Csrf-Token': token,
                    'Connect-Protocol-Version': '1',
                },
                rejectUnauthorized: false,
                timeout: TIMING.PROCESS_CMD_TIMEOUT_MS,
                agent: false, // 绕过代理，直接连接 loopback
            };

            const req = client.request(options, res => {
                const statusCode = res.statusCode ?? null;
                res.resume(); // 丢弃响应体，释放 socket
                resolve(statusCode);
            });
            req.on('error', () => resolve(null));
            req.on('timeout', () => {
                req.destroy();
                resolve(null);
            });
            try {
                req.write(body);
                req.end();
            } catch {
                resolve(null);
            }
        });
    }

    getErrorMessages(): { processNotFound: string; commandNotAvailable: string; requirements: string[] } {
        return this.strategy.getErrorMessages();
    }

    private delay(ms: number): Promise<void> {
        return new Promise(resolve => setTimeout(resolve, ms));
    }
}
