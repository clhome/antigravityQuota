import * as vscode from 'vscode';
import { tryOpenAntigravityModelsSettings } from './extension';
import { ANTIGRAVITY_HOST_COMMANDS } from './shared/constants';

describe('tryOpenAntigravityModelsSettings', () => {
    const getCommandsMock = vscode.commands.getCommands as jest.Mock;
    const executeCommandMock = vscode.commands.executeCommand as jest.Mock;

    beforeEach(() => {
        jest.clearAllMocks();
    });

    it('opens Antigravity Settings -> Models when host command is registered', async () => {
        getCommandsMock.mockResolvedValueOnce([
            'workbench.action.openSettings',
            ANTIGRAVITY_HOST_COMMANDS.OPEN_SETTINGS,
        ]);
        executeCommandMock.mockResolvedValueOnce(undefined);

        const opened = await tryOpenAntigravityModelsSettings();

        expect(opened).toBe(true);
        expect(getCommandsMock).toHaveBeenCalledWith(true);
        expect(executeCommandMock).toHaveBeenCalledWith(
            ANTIGRAVITY_HOST_COMMANDS.OPEN_SETTINGS,
            ANTIGRAVITY_HOST_COMMANDS.MODELS_SCREEN,
        );
    });

    it('returns false without executing when host command is unavailable', async () => {
        getCommandsMock.mockResolvedValueOnce(['workbench.action.openSettings']);

        const opened = await tryOpenAntigravityModelsSettings();

        expect(opened).toBe(false);
        expect(executeCommandMock).not.toHaveBeenCalled();
    });

    it('returns false gracefully when host command throws', async () => {
        getCommandsMock.mockResolvedValueOnce([ANTIGRAVITY_HOST_COMMANDS.OPEN_SETTINGS]);
        executeCommandMock.mockRejectedValueOnce(new Error('host error'));

        const opened = await tryOpenAntigravityModelsSettings();

        expect(opened).toBe(false);
    });
});

