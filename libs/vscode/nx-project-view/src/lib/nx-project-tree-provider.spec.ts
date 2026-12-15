import { WatcherRunningService } from '@nx-console/vscode-lsp-client';
import { ExtensionContext } from 'vscode';
import { NxProjectTreeProvider } from './nx-project-tree-provider';

jest.mock(
  'vscode',
  () => ({
    commands: { registerCommand: jest.fn() },
    EventEmitter: class {
      private listener: () => void;
      event = (listener: () => void) => {
        this.listener = listener;
      };
      fire() {
        this.listener();
      }
    },
  }),
  { virtual: true },
);
jest.mock('@nx-console/vscode-configuration', () => ({
  GlobalConfigurationStore: { instance: { onConfigurationChange: jest.fn() } },
}));
jest.mock('@nx-console/vscode-lsp-client', () => ({
  WatcherRunningService: { INSTANCE: { onStatusChange: jest.fn() } },
}));
jest.mock('@nx-console/vscode-nx-workspace', () => ({}));
jest.mock('@nx-console/vscode-tasks', () => ({}));
jest.mock('@nx-console/vscode-telemetry', () => ({}));
jest.mock('@nx-console/shared-nx-console-plugins', () => ({}));
jest.mock('./nx-tree-item', () => ({}));
jest.mock('./views/nx-project-list-view', () => ({ ListView: class {} }));
jest.mock('./views/nx-project-tree-view', () => ({ TreeView: class {} }));

it('refreshes only when the watcher warning changes', () => {
  const provider = new NxProjectTreeProvider({
    subscriptions: [],
  } as ExtensionContext);
  const refresh = jest.fn();
  provider.onDidChangeTreeData(refresh);
  const [[changeStatus]] = jest.mocked(
    WatcherRunningService.INSTANCE.onStatusChange,
  ).mock.calls;

  changeStatus('operational');
  expect(refresh).not.toHaveBeenCalled();

  changeStatus('notRunning');
  expect(refresh).toHaveBeenCalledTimes(1);
  changeStatus('daemonDisabled');
  expect(refresh).toHaveBeenCalledTimes(2);
  changeStatus('operational');
  expect(refresh).toHaveBeenCalledTimes(3);
});
