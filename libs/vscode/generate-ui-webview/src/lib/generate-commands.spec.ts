import { commands, ExtensionContext } from 'vscode';
import { registerGenerateCommands } from './generate-commands';
import { openGenerateUi } from './init-generate-ui-webview';

jest.mock(
  'vscode',
  () => ({
    commands: { registerCommand: jest.fn() },
  }),
  { virtual: true },
);
jest.mock('@nx-console/vscode-nx-cli-quickpicks', () => ({}));
jest.mock('@nx-console/vscode-nx-workspace', () => ({}));
jest.mock('@nx-console/vscode-tasks', () => ({}));
jest.mock('@nx-console/vscode-telemetry', () => ({
  getTelemetry: () => ({ logUsage: jest.fn() }),
}));
jest.mock('./init-generate-ui-webview', () => ({ openGenerateUi: jest.fn() }));

it('opens Generate UI without a project when the tree selection is missing', async () => {
  await registerGenerateCommands({ subscriptions: [] } as ExtensionContext);
  const [, generate] = jest
    .mocked(commands.registerCommand)
    .mock.calls.find(([command]) => command === 'nx.generate.ui.projectView');

  generate(undefined);

  expect(openGenerateUi).toHaveBeenCalledWith(undefined, undefined);
});
