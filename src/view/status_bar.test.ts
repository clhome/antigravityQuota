import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { StatusBarController, readAntigravityVersion } from './status_bar';
import { ExtensionConfig } from '../shared/config_service';
import { QuotaSnapshot } from '../shared/types';

function makeConfig(): ExtensionConfig {
    return {
        refreshInterval: 300,
        refreshIntervalMs: 300_000,
        logLevel: 'info',
        notificationEnabled: true,
        statusBarFormat: 'standard',
        warningThreshold: 30,
        criticalThreshold: 10,
        dataMasked: false,
        language: 'zh-cn',
    };
}

function makeSnapshot(): QuotaSnapshot {
    const resetTime = new Date('2999-01-01T00:00:00Z');
    return {
        timestamp: new Date(),
        isConnected: true,
        models: [],
        groups: [
            {
                groupId: 'gemini',
                displayName: 'Gemini Models',
                buckets: [
                    {
                        bucketId: 'gemini-weekly',
                        displayName: 'Weekly Limit Remaining',
                        window: 'weekly',
                        remainingFraction: 0.96,
                        remainingPercentage: 96,
                        resetTime,
                        timeUntilReset: 3600_000,
                        timeUntilResetFormatted: '6d 22h 27m',
                        resetTimeDisplay: '2999/01/01 00:00',
                        resetTimeValid: true,
                    },
                ],
                lowestBucket: {
                    bucketId: 'gemini-weekly',
                    displayName: 'Weekly Limit Remaining',
                    window: 'weekly',
                    remainingFraction: 0.96,
                    remainingPercentage: 96,
                    resetTime,
                    timeUntilReset: 3600_000,
                    timeUntilResetFormatted: '6d 22h 27m',
                    resetTimeDisplay: '2999/01/01 00:00',
                    resetTimeValid: true,
                },
                models: [],
            },
        ],
    };
}

describe('readAntigravityVersion', () => {
    it('reads ideVersion from product.json inside appRoot', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-product-'));
        try {
            fs.writeFileSync(
                path.join(tmpDir, 'product.json'),
                JSON.stringify({ nameShort: 'Antigravity IDE', ideVersion: '2.6.0', version: '1.107.0' }),
                'utf8',
            );
            expect(readAntigravityVersion(tmpDir)).toBe('2.6.0');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('returns undefined when product.json is missing or lacks ideVersion', () => {
        expect(readAntigravityVersion('')).toBeUndefined();
        expect(readAntigravityVersion(undefined)).toBeUndefined();

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-product-empty-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'product.json'), JSON.stringify({ version: '1.107.0' }), 'utf8');
            expect(readAntigravityVersion(tmpDir)).toBeUndefined();
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('StatusBarController tooltip header', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    it('renders right-aligned Antigravity version in the tooltip header when available', () => {
        const createdItems: Array<{ tooltip: unknown }> = [];
        (vscode.window.createStatusBarItem as jest.Mock).mockImplementation(() => {
            const item = {
                text: '',
                tooltip: undefined as unknown,
                command: '',
                backgroundColor: undefined as unknown,
                show: jest.fn(),
                hide: jest.fn(),
                dispose: jest.fn(),
            };
            createdItems.push(item);
            return item;
        });

        const controller = new StatusBarController('2.6.0');
        controller.update(makeSnapshot(), makeConfig());

        const tooltipText = String(createdItems[0].tooltip);
        expect(tooltipText).toContain('<table width="100%"><tr><td align="left"><strong>🚀 Gemini Models</strong></td><td align="right">Antigravity v2.6.0</td></tr></table>');
    });

    it('falls back to plain title when version is unavailable', () => {
        const createdItems: Array<{ tooltip: unknown }> = [];
        (vscode.window.createStatusBarItem as jest.Mock).mockImplementation(() => {
            const item = {
                text: '',
                tooltip: undefined as unknown,
                command: '',
                backgroundColor: undefined as unknown,
                show: jest.fn(),
                hide: jest.fn(),
                dispose: jest.fn(),
            };
            createdItems.push(item);
            return item;
        });

        const controller = new StatusBarController('');
        controller.update(makeSnapshot(), makeConfig());

        const tooltipText = String(createdItems[0].tooltip);
        expect(tooltipText).toContain('**🚀 Gemini Models**');
        expect(tooltipText).not.toContain('Antigravity v');
    });
});
