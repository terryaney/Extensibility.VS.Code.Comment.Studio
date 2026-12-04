const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(predicate, message) {
  const deadline = Date.now() + 10000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, message);
    await pause(20);
  }
}

async function checkNavigation(extension, folder, shouldFold) {
  await fs.mkdir(folder);
  const sourceLines = Array(38).fill('');
  sourceLines.push('class Upload { void Run() { UploadFileAsync(); } }');
  const targetLines = Array(280).fill('');
  targetLines.splice(0, 5,
    '/// <summary>',
    '/// An upload endpoint.',
    '/// </summary>',
    'class BaseFileEndpoint',
    '{',
  );
  targetLines.splice(225, 7,
    '    /// <summary>',
    '    /// Uploads a file.',
    '    /// The navigation target must stay visible after this comment folds.',
    '    /// </summary>',
    '    /// <returns>The uploaded file.</returns>',
    '    void UploadFileAsync() {}',
    '}',
  );
  const sourceUri = vscode.Uri.file(path.join(folder, 'Upload.cs'));
  const targetUri = vscode.Uri.file(path.join(folder, 'BaseFileEndpoint.cs'));
  await fs.writeFile(sourceUri.fsPath, sourceLines.join('\n'));
  await fs.writeFile(targetUri.fsPath, targetLines.join('\n'));
  const sourcePosition = new vscode.Position(38, sourceLines[38].indexOf('UploadFileAsync'));
  const targetPosition = new vscode.Position(230, targetLines[230].indexOf('UploadFileAsync'));
  const { CommentFoldingProvider } = require(path.join(extension.extensionPath, 'out', 'rendering', 'commentFoldingProvider.js'));
  const foldingProvider = new CommentFoldingProvider();
  let releaseFolding;
  const foldingGate = new Promise(resolve => { releaseFolding = resolve; });
  let foldingRequested = false;
  let reachedTarget = false;
  const unexpectedSelections = [];
  const unexpectedViewports = [];
  const registrations = [
    vscode.languages.registerDefinitionProvider({ language: 'csharp', scheme: 'file' }, {
      provideDefinition(document, position) {
        if (document.uri.toString() === sourceUri.toString() && position.line === sourcePosition.line) {
          return new vscode.Location(targetUri, targetPosition);
        }
      },
    }),
    vscode.languages.registerFoldingRangeProvider({ language: 'csharp', scheme: 'file' }, {
      async provideFoldingRanges(document) {
        if (document.uri.toString() !== targetUri.toString()) return [];
        foldingRequested = true;
        // Hold the real folding command in flight until F12 has applied its selection.
        await foldingGate;
        return foldingProvider.provideFoldingRanges(document);
      },
    }),
    vscode.window.onDidChangeTextEditorSelection(event => {
      if (event.textEditor.document.uri.toString() !== targetUri.toString()) return;
      const line = event.selections[0].active.line;
      if (reachedTarget && line !== targetPosition.line) unexpectedSelections.push(line + 1);
      if (line === targetPosition.line) reachedTarget = true;
    }),
    vscode.window.onDidChangeTextEditorVisibleRanges(event => {
      if (!reachedTarget || event.textEditor.document.uri.toString() !== targetUri.toString()) return;
      if (!event.visibleRanges.some(range => range.contains(targetPosition))) {
        unexpectedViewports.push(event.visibleRanges.map(range => range.start.line + 1));
      }
    }),
  ];

  try {
    await vscode.window.showTextDocument(sourceUri, {
      preview: false,
      selection: new vscode.Range(sourcePosition, sourcePosition),
    });
    await vscode.commands.executeCommand('editor.action.revealDefinition');
    await waitFor(() => reachedTarget && foldingRequested, 'F12 did not reach the target with folding pending');
    const editor = vscode.window.activeTextEditor;
    assert.equal(editor.document.uri.toString(), targetUri.toString());
    assert.equal(editor.selection.active.line, 230);

    releaseFolding();
    await pause(2500);

    assert.deepEqual(unexpectedSelections, [], 'Folding overwrote the F12 selection');
    assert.deepEqual(unexpectedViewports, [], 'Folding scrolled away from the F12 target');
    assert.equal(vscode.window.activeTextEditor, editor);
    assert.equal(editor.selection.active.line, 230);
    assert.ok(editor.visibleRanges.some(range => range.contains(targetPosition)), 'F12 target scrolled out of view');
    assert.ok(editor.visibleRanges.some(range => range.contains(new vscode.Position(225, 4))), 'Comment start must be on-screen to check its fold');
    const commentInteriorVisible = editor.visibleRanges.some(range => range.contains(new vscode.Position(226, 4)));
    assert.equal(commentInteriorVisible, !shouldFold, 'Unexpected comment folding state');
    console.log(`PASS ${path.basename(folder)}: Upload.cs:39 -> BaseFileEndpoint.cs:231, folded=${shouldFold}`);
  } finally {
    releaseFolding();
    registrations.forEach(registration => registration.dispose());
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  }
}

exports.run = async () => {
  const extension = vscode.extensions.getExtension('conduent-kat-team.kat-comment-studio');
  assert.ok(extension, 'KAT Comment Studio must be loaded as the development extension');
  await extension.activate();
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'kat-comment-navigation-'));
  const config = vscode.workspace.getConfiguration('kat-comment-studio');
  const savedRendering = config.inspect('xmlCommentRendering').globalValue;
  const savedCollapse = config.inspect('collapseXmlWhenRenderingOff').globalValue;
  try {
    await config.update('xmlCommentRendering', true, vscode.ConfigurationTarget.Global);
    await config.update('collapseXmlWhenRenderingOff', false, vscode.ConfigurationTarget.Global);
    await checkNavigation(extension, path.join(folder, 'rendering-on'), true);
    await config.update('xmlCommentRendering', false, vscode.ConfigurationTarget.Global);
    await config.update('collapseXmlWhenRenderingOff', true, vscode.ConfigurationTarget.Global);
    await checkNavigation(extension, path.join(folder, 'rendering-off-collapse-on'), true);
    await config.update('collapseXmlWhenRenderingOff', false, vscode.ConfigurationTarget.Global);
    await checkNavigation(extension, path.join(folder, 'rendering-off-collapse-off'), false);
  } finally {
    await config.update('xmlCommentRendering', savedRendering, vscode.ConfigurationTarget.Global);
    await config.update('collapseXmlWhenRenderingOff', savedCollapse, vscode.ConfigurationTarget.Global);
    await fs.rm(folder, { recursive: true, force: true });
  }
};
