import {
  getPinnedCommands,
  WorkspaceConfigurationStore,
} from '@nx-console/vscode-configuration';
import { ExtensionContext, window } from 'vscode';
import { selectTarget } from './select-run-information';

jest.mock('@nx-console/vscode-nx-workspace', () => ({}));
jest.mock('@nx-console/vscode-verify', () => ({}));
jest.mock('@nx-console/vscode-utils', () => ({}));
jest.mock('./select-flags', () => ({}));
jest.mock(
  'vscode',
  () => ({
    window: { createQuickPick: jest.fn(), showInformationMessage: jest.fn() },
    EventEmitter: class {
      event = jest.fn();
      fire = jest.fn();
    },
    QuickPickItemKind: { Separator: -1, Default: 0 },
    ThemeIcon: class {
      constructor(readonly id: string) {}
    },
  }),
  { virtual: true },
);

const TARGETS = ['build', 'e2e', 'lint', 'test'];

function openPicker(targets = TARGETS) {
  let accept: () => void;
  let hide: () => void;
  let triggerButton: (event: { item: any }) => void;
  const listen = () => ({ dispose: jest.fn() });
  const quickPick = {
    items: [] as any[],
    activeItems: [] as any[],
    selectedItems: [] as any[],
    onDidAccept: (l: typeof accept) => ((accept = l), listen()),
    onDidHide: (l: typeof hide) => ((hide = l), listen()),
    onDidTriggerItemButton: (l: typeof triggerButton) => (
      (triggerButton = l), listen()
    ),
    show: jest.fn(),
    hide: () => hide(),
    dispose: jest.fn(),
  };
  jest.mocked(window.createQuickPick).mockReturnValueOnce(quickPick as any);
  const result = selectTarget(targets);
  const find = (label: string) =>
    quickPick.items.find((item) => item.label === label && item.buttons);
  return {
    quickPick,
    result,
    labels: () => quickPick.items.map(({ label }) => label),
    clickPin: (label: string) => triggerButton({ item: find(label) }),
    choose: (label: string) => {
      quickPick.selectedItems = [find(label)];
      accept();
    },
    hide: () => hide(),
  };
}

describe('selectTarget', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    const state = new Map<string, unknown>();
    WorkspaceConfigurationStore.fromContext({
      workspaceState: {
        get: (key: string, defaultValue: unknown) =>
          state.get(key) ?? defaultValue,
        update: (key: string, value: unknown) => state.set(key, value),
      },
    } as unknown as ExtensionContext);
  });

  it('lists the targets without sections when nothing is pinned', async () => {
    const picker = openPicker();
    expect(picker.labels()).toEqual(TARGETS);
    picker.choose('lint');
    expect(await picker.result).toBe('lint');
    expect(picker.quickPick.dispose).toHaveBeenCalledTimes(1);
  });

  it('moves a target to the top while the picker stays open', async () => {
    const picker = openPicker();
    picker.clickPin('test');
    expect(picker.labels()).toEqual([
      'pinned',
      'test',
      'targets',
      'build',
      'e2e',
      'lint',
    ]);
    expect(picker.quickPick.activeItems.map(({ label }) => label)).toEqual([
      'test',
    ]);
    expect(picker.quickPick.dispose).not.toHaveBeenCalled();
    picker.choose('test');
    expect(await picker.result).toBe('test');
  });

  it('keeps pins for the next picker until they are removed', () => {
    openPicker().clickPin('lint');
    const picker = openPicker();
    expect(picker.labels().slice(0, 2)).toEqual(['pinned', 'lint']);
    picker.clickPin('lint');
    expect(picker.labels()).toEqual(TARGETS);
  });

  it('only shows pins that are among the available targets', () => {
    openPicker().clickPin('lint');
    expect(openPicker(['build', 'test']).labels()).toEqual(['build', 'test']);
  });

  it('does not pin more than five commands', () => {
    const picker = openPicker(['a', 'b', 'c', 'd', 'e', 'f']);
    ['a', 'b', 'c', 'd', 'e', 'f'].forEach(picker.clickPin);
    expect(getPinnedCommands().map(({ name }) => name)).toEqual([
      'a',
      'b',
      'c',
      'd',
      'e',
    ]);
    expect(window.showInformationMessage).toHaveBeenCalledTimes(1);
  });

  it('returns undefined when the picker is dismissed', async () => {
    const picker = openPicker();
    picker.hide();
    expect(await picker.result).toBeUndefined();
  });
});
