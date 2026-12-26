import { window } from 'vscode';
import { WorkspaceConfigurationStore } from './workspace-configuration-store';

export type PinnedCommand = { type: 'target' | 'command'; name: string };

const MAX_PINNED_COMMANDS = 5;

export function getPinnedCommands(): PinnedCommand[] {
  return WorkspaceConfigurationStore.instance.get<PinnedCommand[]>(
    'pinnedCommands',
    [],
  );
}

export function isPinned(command: PinnedCommand): boolean {
  return getPinnedCommands().some((p) => isSameCommand(p, command));
}

export function pinCommand(command: PinnedCommand): void {
  if (isPinned(command)) {
    return;
  }
  const pinned = getPinnedCommands();
  if (pinned.length >= MAX_PINNED_COMMANDS) {
    window.showInformationMessage(
      `You can pin up to ${MAX_PINNED_COMMANDS} commands. Unpin one to make room.`,
    );
    return;
  }
  setPinnedCommands([...pinned, command]);
}

export function unpinCommand(command: PinnedCommand): void {
  setPinnedCommands(
    getPinnedCommands().filter((p) => !isSameCommand(p, command)),
  );
}

function setPinnedCommands(commands: PinnedCommand[]): void {
  WorkspaceConfigurationStore.instance.set('pinnedCommands', commands);
}

function isSameCommand(a: PinnedCommand, b: PinnedCommand): boolean {
  return a.type === b.type && a.name === b.name;
}
