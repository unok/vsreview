import * as vscode from 'vscode';
export function allTabUris(): vscode.Uri[] {
  return vscode.window.tabGroups.all.flatMap((group) =>
    group.tabs.flatMap((tab) =>
      tab.input instanceof vscode.TabInputTextDiff
        ? [tab.input.original, tab.input.modified]
        : tab.input instanceof vscode.TabInputText
          ? [tab.input.uri]
          : [],
    ),
  );
}

export function normalTabUris({
  excludeActivePreviewForDiff,
}: { excludeActivePreviewForDiff?: vscode.Uri } = {}): vscode.Uri[] {
  const { all, activeTabGroup } = vscode.window.tabGroups;
  const modifiedUri = excludeActivePreviewForDiff?.toString();
  const existingDiff =
    modifiedUri !== undefined &&
    all.some((group) =>
      group.tabs.some(
        ({ input }) => input instanceof vscode.TabInputTextDiff && input.modified.toString() === modifiedUri,
      ),
    );
  const activeGroup = modifiedUri !== undefined && !existingDiff ? activeTabGroup : undefined;
  return all.flatMap((group) =>
    group.tabs
      .filter((tab) => group !== activeGroup || !tab.isPreview)
      .flatMap((tab) => (tab.input instanceof vscode.TabInputText ? [tab.input.uri] : [])),
  );
}
