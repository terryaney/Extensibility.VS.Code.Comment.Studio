import * as vscode from 'vscode';
import { DecorationManager } from './rendering/decorationManager';
import { CommentCodeLensProvider } from './rendering/commentCodeLensProvider';
import { getCachedCommentBlocks } from './parsing/commentParser';
import { CommentHoverProvider } from './rendering/commentHoverProvider';

import { PrefixHighlighter }from './rendering/prefixHighlighter';
import { getConfiguration, onConfigurationChanged } from './configuration';
import { reflowAllComments, reflowCurrentComment } from './reflow/reflowCommands';
import { ReflowCodeActionProvider } from './reflow/reflowCodeAction';
import { SmartPasteHandler } from './reflow/smartPaste';
import { AutoReflowHandler, setAutoReflowEdit, clearAutoReflowDirty } from './reflow/autoReflow';
import { watchEditorConfig } from './services/editorconfigService';
import { CommentFoldingProvider, foldAllDocComments } from './rendering/commentFoldingProvider';
import { AnchorDecorationManager } from './anchors/anchorDecorationManager';
import { AnchorTreeProvider } from './anchors/anchorTreeProvider';
import { AnchorCache } from './anchors/anchorCache';
import { scanWorkspace, scanDocument, scanFileUri } from './anchors/workspaceScanner';
import { exportAnchorsToFile } from './anchors/anchorExporter';
import { BUILTIN_ANCHOR_TYPES } from './anchors/anchorService';
import { IssueLinkProvider } from './navigation/issueLinkProvider';
import { LinkAnchorLinkProvider, LinkAnchorHoverProvider, LinkDefinitionProvider, navigateToLinkTarget } from './navigation/linkNavigator';
import { LinkCompletionProvider } from './navigation/linkCompletionProvider';
import { LinkValidator } from './navigation/linkValidator';
import { clearGitCache } from './navigation/gitService';
import { registerCommentRemoverCommands } from './commands/commentRemover';
import { registerAnchorNavigationCommands } from './commands/anchorNavigation';
import { AnchorsGridProvider } from './anchors/anchorsGridProvider';
import { discoverWorkspaceProjects, enrichAnchorsWithMetadata } from './anchors/anchorMetadata';
import {
  AnchorFilterContext,
  AnchorScopeId,
  AnchorScopeOption,
  AnchorViewState,
  buildAnchorScopeOptions,
  createDefaultAnchorViewState,
  ensureValidScopeId,
  filterAnchors,
  formatAnchorCopyRow,
  getAvailableAnchorTypes,
  getScopeLabel,
  normalizeAnchorViewState,
  resolveScopeRootPath,
} from './anchors/anchorViewState';
import { disposeDebugChannel } from './diagnostics/debugLog';
import { getSupportedLanguageIds } from './parsing/languageConfig';
import { XmlDocCommentBlock } from './types';

let decorationManager: DecorationManager | undefined;
let codeLensProvider: CommentCodeLensProvider | undefined;
let commentHoverProvider: CommentHoverProvider | undefined;
let anchorDecorationManager: AnchorDecorationManager | undefined;
let prefixHighlighter: PrefixHighlighter | undefined;
let smartPasteHandler: SmartPasteHandler | undefined;
let autoReflowHandler: AutoReflowHandler | undefined;
let linkValidator: LinkValidator | undefined;
let katOutput: vscode.OutputChannel | undefined;

function katLog(message: string): void {
  katOutput?.appendLine(message);
}

/**
 * Languages that have a doc-comment style in `languageConfig.ts`. Only these can
 * get CodeLens, the documentation popup, folding, and reflow — the rest of the
 * pipeline needs a comment style to parse against. `languageConfig.ts` is the
 * single source of truth; do not duplicate this list.
 */
const DOC_COMMENT_LANGUAGES = getSupportedLanguageIds();

/**
 * Comment-text features (`LINK:` navigation, issue links) are pure regex over
 * comment lines and need no language support, so they are offered everywhere —
 * matching inline anchor colorization and prefix highlighting, which already
 * decorate every open editor.
 */
const ALL_FILES: vscode.DocumentSelector = { scheme: 'file' };

export function activate(context: vscode.ExtensionContext): void {
  katOutput = vscode.window.createOutputChannel('KAT Comment Studio');
  context.subscriptions.push(katOutput);
  const config = getConfiguration();
  const DECORATION_UPDATE_DELAY = 500;
  const anchorViewStateStorageKey = 'kat-comment-studio.anchorViewState';
  decorationManager = new DecorationManager(config);

  // Register CodeLens provider for XML doc comments
  codeLensProvider = new CommentCodeLensProvider();
  decorationManager.setCodeLensProvider(codeLensProvider);

  const isRenderingOn = config.xmlCommentRendering;
  codeLensProvider.setEnabled(isRenderingOn);
  codeLensProvider.setCodeLensMaxLength(config.codeLensSummaryTruncation);

  context.subscriptions.push(
    vscode.languages.registerCodeLensProvider(DOC_COMMENT_LANGUAGES, codeLensProvider),
  );

  // Register comment hover provider (CodeLens-triggered rich tooltips)
  commentHoverProvider = new CommentHoverProvider();
  commentHoverProvider.setEnabled(isRenderingOn);
  context.subscriptions.push(
    vscode.languages.registerHoverProvider(DOC_COMMENT_LANGUAGES, commentHoverProvider),
  );

  // Register navigation providers (conditionally based on settings)
  if (config.enableIssueLinks) {
    context.subscriptions.push(
      vscode.languages.registerDocumentLinkProvider(ALL_FILES, new IssueLinkProvider()),
    );
  }
  context.subscriptions.push(
    vscode.languages.registerDocumentLinkProvider(ALL_FILES, new LinkAnchorLinkProvider()),
    vscode.languages.registerHoverProvider(ALL_FILES, new LinkAnchorHoverProvider()),
    vscode.languages.registerDefinitionProvider(ALL_FILES, new LinkDefinitionProvider()),
  );

  // Register folding provider for doc comment blocks
  context.subscriptions.push(
    vscode.languages.registerFoldingRangeProvider(DOC_COMMENT_LANGUAGES, new CommentFoldingProvider()),
  );

  // Anchor inline decorations (colorize TODO, HACK, etc.)
  anchorDecorationManager = new AnchorDecorationManager(config);
  context.subscriptions.push(anchorDecorationManager);

  // Prefix highlighting (Better Comments style)
  prefixHighlighter = new PrefixHighlighter(config);
  context.subscriptions.push(prefixHighlighter);

  // Smart paste and auto-reflow
  smartPasteHandler = new SmartPasteHandler();
  context.subscriptions.push(smartPasteHandler);
  autoReflowHandler = new AutoReflowHandler();
  context.subscriptions.push(autoReflowHandler);

  // LINK: validation (diagnostics)
  linkValidator = new LinkValidator(config);
  context.subscriptions.push(linkValidator);

  // Register commands
  context.subscriptions.push(
    vscode.commands.registerCommand('kat-comment-studio.toggleRendering', () => {
      decorationManager?.toggleRendering();
    }),
    vscode.commands.registerCommand('kat-comment-studio.reflowComment', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const cursorLine = editor.selection.active.line;
      const edits = reflowCurrentComment(editor.document, cursorLine);
      if (edits.length > 0) {
        // Set the flag so the change listener treats this as our own programmatic
        // edit — preventing auto-reflow from marking the block dirty and firing a
        // second pass, which would break single-step undo.
        setAutoReflowEdit(true);
        try {
          await editor.edit(
            editBuilder => { for (const e of edits) editBuilder.replace(e.range, e.newText); },
            { undoStopBefore: true, undoStopAfter: true },
          );
        } finally {
          setAutoReflowEdit(false);
        }
        // Clear pre-existing dirty state so auto-reflow doesn't fire on the
        // next cursor-leave — the block was just manually reflowed.
        clearAutoReflowDirty(editor.document.uri.toString());
      } else {
        void vscode.window.showInformationMessage('Cursor is not inside an XML doc comment block.');
      }
    }),
    vscode.commands.registerCommand('kat-comment-studio.reflowAllComments', () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const edits = reflowAllComments(editor.document);
      if (edits.length > 0) {
        const edit = new vscode.WorkspaceEdit();
        for (const e of edits) {
          edit.replace(editor.document.uri, e.range, e.newText);
        }
        void vscode.workspace.applyEdit(edit);
      }
    }),
    vscode.commands.registerCommand('kat-comment-studio.showCommentTooltip', async (uri?: vscode.Uri, startLine?: number) => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;

      let targetUri = uri;
      let targetStartLine = startLine;

      // No-args path: auto-detect the associated comment block from cursor position
      if (targetUri === undefined || targetStartLine === undefined) {
        const lines = editor.document.getText().split(/\r?\n/);
        const blocks = getCachedCommentBlocks(
          editor.document.uri.toString(),
          editor.document.version,
          lines,
          editor.document.languageId,
        );
        if (!blocks || blocks.length === 0) return;

        const cursorLine = editor.selection.active.line;

        // Use shared helper: finds block associated with cursor (inside comment, attributes,
        // signature, or anywhere in method body through the closing brace).
        const associated = findAssociatedBlock(blocks, lines, cursorLine);

        if (!associated) return;

        targetUri = editor.document.uri;
        targetStartLine = associated.startLine;
      }

      if (editor.document.uri.toString() !== targetUri.toString()) return;

      // When triggered from a CodeLens for a different item than where cursor sits,
      // move cursor to the first /// line of the target block. This positions the
      // hover widget near the clicked CodeLens. suppressNextAutoExpand() must be
      // called BEFORE the cursor move — onSelectionChanged fires synchronously and
      // would otherwise queue an expand timer for the comment block. C# LS has no
      // hover for /// lines, so only our provider fires (no double render).
      // If cursor is already associated with the target block, skip the move.
      if (targetUri !== undefined && targetStartLine !== undefined) {
        const linesForAssoc = editor.document.getText().split(/\r?\n/);
        const blocksForAssoc = getCachedCommentBlocks(
          editor.document.uri.toString(),
          editor.document.version,
          linesForAssoc,
          editor.document.languageId,
        );
        const targetBlock = blocksForAssoc?.find(b => b.startLine === targetStartLine);

        if (targetBlock) {
          // Always move cursor to the first /// line before showing the hover. This:
          // 1. Positions the hover widget near the clicked CodeLens (not at current cursor)
          // 2. Prevents C# LS double-render (no hover for /// comment lines)
          // suppressNextAutoExpand MUST be called before the cursor move —
          // onSelectionChanged fires synchronously and would otherwise queue an expand timer.
          decorationManager?.suppressNextAutoExpand();
          editor.selection = new vscode.Selection(targetBlock.startLine, 0, targetBlock.startLine, 0);
        }
      }

      if (commentHoverProvider) {
        commentHoverProvider.setPendingHover(targetUri, targetStartLine);
        await vscode.commands.executeCommand('editor.action.showHover');
      }
    }),
  );

  // Register comment remover commands
  registerCommentRemoverCommands(context);

  // Register anchor navigation commands
  registerAnchorNavigationCommands(context);

  // Register LINK: navigation command (wires DocumentLinks to navigateToLinkTarget)
  context.subscriptions.push(
    vscode.commands.registerCommand('kat-comment-studio.navigateLink', (target, baseFilePath) => {
      void navigateToLinkTarget(target, baseFilePath);
    }),
  );

  // Set context for keybinding
  vscode.commands.executeCommand('setContext', 'kat-comment-studio.renderingActive', config.xmlCommentRendering);

  // Listen for configuration changes
  context.subscriptions.push(
    onConfigurationChanged(() => {
      const newConfig = getConfiguration();
      decorationManager?.updateConfiguration(newConfig);
      anchorDecorationManager?.updateConfiguration(newConfig);
      prefixHighlighter?.updateConfiguration(newConfig);
      linkValidator?.updateConfiguration(newConfig);

	  for (const editor of vscode.window.visibleTextEditors) {
		// Re-apply anchor decorations after config rebuild (fixes colorization loss on toggle)
        anchorDecorationManager?.updateDecorations(editor);
		// Re-apply prefix-based decorations after config rebuild (fixes colorization loss on toggle)
		prefixHighlighter?.updateDecorations(editor);
      }

      const renderingOn = newConfig.xmlCommentRendering;
      codeLensProvider?.setEnabled(renderingOn);
      codeLensProvider?.setCodeLensMaxLength(newConfig.codeLensSummaryTruncation);
      commentHoverProvider?.setEnabled(renderingOn);

      vscode.commands.executeCommand('setContext', 'kat-comment-studio.renderingActive', newConfig.xmlCommentRendering);
      updateRenderingStatusBar(renderingOn);

      refreshAnchorPresentation('configChanged');

      // Re-evaluate interceptF1Active when config changes
      updateCursorInCommentContext(vscode.window.activeTextEditor);
    })
  );

  // Listen for editor events
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(editor => {
      if (editor) {
        decorationManager?.updateDecorations(editor);
        anchorDecorationManager?.updateDecorations(editor);
        prefixHighlighter?.updateDecorations(editor);

        // Collapse by default on file open
        const currentConfig = getConfiguration();
        if (currentConfig.collapseXmlWhenRenderingOff && !currentConfig.xmlCommentRendering) {
          foldAllDocComments(editor, false);
        }
      }

      updateCursorInCommentContext(editor);

      if (!editor || editor.document.uri.scheme !== 'file') return;
      clearTimeout(anchorOpenCloseDebounceTimer);
      anchorOpenCloseDebounceTimer = setTimeout(() => refreshAnchorPresentation('onDidChangeActiveTextEditor'), 300);
    }),
    vscode.window.onDidChangeVisibleTextEditors(editors => {
      for (const editor of editors) {
        decorationManager?.updateDecorations(editor);
        anchorDecorationManager?.updateDecorations(editor);
        prefixHighlighter?.updateDecorations(editor);
      }

      if (!editors.some(e => e.document.uri.scheme === 'file')) return;
      clearTimeout(anchorOpenCloseDebounceTimer);
      anchorOpenCloseDebounceTimer = setTimeout(() => refreshAnchorPresentation('onDidChangeVisibleTextEditors'), 300);
    }),
    vscode.workspace.onDidChangeTextDocument(event => {
      const editor = vscode.window.activeTextEditor;
      if (editor && event.document === editor.document) {
        decorationManager?.onDocumentChanged(editor, event);
        updateCursorInCommentContext(editor);
        
        clearTimeout(anchorDecUpdateTimer);
        anchorDecUpdateTimer = setTimeout(() => {
          const currentEditor = vscode.window.activeTextEditor;
          if (currentEditor) anchorDecorationManager?.updateDecorations(currentEditor);
        }, DECORATION_UPDATE_DELAY);
        
        clearTimeout(prefixDecUpdateTimer);
        prefixDecUpdateTimer = setTimeout(() => {
          const currentEditor = vscode.window.activeTextEditor;
          if (currentEditor) prefixHighlighter?.updateDecorations(currentEditor);
        }, DECORATION_UPDATE_DELAY);
      }

      // Debounced anchor rescan — updates pane while typing, not just on save
      if (event.document.uri.scheme === 'file') {
        clearTimeout(anchorRescanTimer);
        anchorRescanTimer = setTimeout(() => {
          const currentConfig = getConfiguration();
          const customTags = currentConfig.customTags.length ? currentConfig.customTags.map(t => t.trim().toUpperCase()).filter(t => t) : undefined;
          const tagPrefixes = currentConfig.tagPrefixes ? currentConfig.tagPrefixes.split(',').map(p => p.trim()).filter(p => p) : undefined;
          const anchors = scanDocument(event.document, customTags, tagPrefixes);
          anchorCache.update(event.document.uri.fsPath, anchors);
          refreshAnchorPresentation('onDidChangeTextDocument-rescan');
        }, 500);
      }
    })
  );

  // Track cursor position for menu enablement of "Reflow Current Comment" and "Show Comment Tooltip"
  function updateCursorInCommentContext(editor: vscode.TextEditor | undefined): void {
    if (!editor) {
      void vscode.commands.executeCommand('setContext', 'kat-comment-studio.cursorInXmlComment', false);
      void vscode.commands.executeCommand('setContext', 'kat-comment-studio.cursorHasAssociatedComment', false);
      void vscode.commands.executeCommand('setContext', 'kat-comment-studio.interceptF1Active', false);
      return;
    }
    const lines = editor.document.getText().split(/\r?\n/);
    const blocks = getCachedCommentBlocks(
      editor.document.uri.toString(),
      editor.document.version,
      lines,
      editor.document.languageId,
    );
    if (!blocks) {
      void vscode.commands.executeCommand('setContext', 'kat-comment-studio.cursorInXmlComment', false);
      void vscode.commands.executeCommand('setContext', 'kat-comment-studio.cursorHasAssociatedComment', false);
      void vscode.commands.executeCommand('setContext', 'kat-comment-studio.interceptF1Active', false);
      return;
    }

    const cursorLine = editor.selection.active.line;
    const inComment = blocks.some(b => cursorLine >= b.startLine && cursorLine <= b.endLine);

    // cursorHasAssociatedComment: true when cursor is inside the comment block OR anywhere
    // within the method body it documents (attributes, signature, body through closing brace).
    const hasAssociated = findAssociatedBlock(blocks, lines, cursorLine) !== undefined;

    const currentConfig = getConfiguration();
    const interceptF1Active = hasAssociated && currentConfig.interceptF1ForComments && currentConfig.xmlCommentRendering;

    void vscode.commands.executeCommand('setContext', 'kat-comment-studio.cursorInXmlComment', inComment);
    void vscode.commands.executeCommand('setContext', 'kat-comment-studio.cursorHasAssociatedComment', hasAssociated);
    void vscode.commands.executeCommand('setContext', 'kat-comment-studio.interceptF1Active', interceptF1Active);
  }

  context.subscriptions.push(
    vscode.window.onDidChangeTextEditorSelection(event => {
      updateCursorInCommentContext(event.textEditor);
    }),
  );

  // Initialize context for current editor
  updateCursorInCommentContext(vscode.window.activeTextEditor);

  // Register reflow code action provider
  context.subscriptions.push(
    vscode.languages.registerCodeActionsProvider(DOC_COMMENT_LANGUAGES, new ReflowCodeActionProvider(), {
      providedCodeActionKinds: ReflowCodeActionProvider.providedCodeActionKinds,
    }),
  );

  // Watch for .editorconfig changes
  context.subscriptions.push(watchEditorConfig());

  // Initial decoration for active editor
  if (vscode.window.activeTextEditor) {
    decorationManager.updateDecorations(vscode.window.activeTextEditor);
    anchorDecorationManager.updateDecorations(vscode.window.activeTextEditor);
    prefixHighlighter.updateDecorations(vscode.window.activeTextEditor);
  }

  // --- Code Anchors ---
  const anchorCache = new AnchorCache();
  let anchorRescanTimer: ReturnType<typeof setTimeout> | undefined;
  let anchorDecUpdateTimer: ReturnType<typeof setTimeout> | undefined;
  let prefixDecUpdateTimer: ReturnType<typeof setTimeout> | undefined;
  let anchorSearchDebounceTimer: ReturnType<typeof setTimeout> | undefined;
  let anchorOpenCloseDebounceTimer: ReturnType<typeof setTimeout> | undefined;
  let anchorSearchLatestQuery = '';  // always reflects the most recent keystroke
  let anchorViewState = normalizeAnchorViewState({
    ...context.workspaceState.get<Partial<AnchorViewState>>(anchorViewStateStorageKey),
    searchQuery: '',  // never restore search from a previous session
  });
  let currentIgnoredFolders = config.foldersToIgnore.split(',').map(folder => folder.trim()).filter(folder => folder);
  let discoveredProjects: Awaited<ReturnType<typeof discoverWorkspaceProjects>> = [];

  // Register LINK: completion provider (needs anchor cache)
  context.subscriptions.push(
    vscode.languages.registerCompletionItemProvider(ALL_FILES, new LinkCompletionProvider(anchorCache), ':', '#', '/'),
  );

  const anchorTreeProvider = new AnchorTreeProvider();
  const treeView = vscode.window.createTreeView('kat-comment-studio.anchorsView', {
    treeDataProvider: anchorTreeProvider,
    showCollapseAll: true,
  });
  context.subscriptions.push(treeView);

  // If the sidebar was already visible when VS Code restored the session, treat anchors
  // as already acknowledged immediately — no badge or yellow highlight this session.
  let anchorStatusBarHighlighted = !treeView.visible;

  // StatusBarItem for anchor count — always visible regardless of panel tab state.
  // Uses warning yellow text until the user focuses the Code Anchors pane,
  // matching the Problems badge yellow color.
  // High priority keeps both KAT items grouped together away from other extensions.
  const anchorStatusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, -100);
  anchorStatusBarItem.command = 'kat-comment-studio.anchorsGrid.focus';
  anchorStatusBarItem.name = 'Code Anchor Count';
  const anchorHighlightColor = new vscode.ThemeColor('katCommentStudio.anchorCountForeground');
  context.subscriptions.push(anchorStatusBarItem);

  // StatusBarItem for toggling XML comment rendering on/off
  const renderingStatusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, -101);
  renderingStatusBarItem.command = 'kat-comment-studio.toggleRendering';
  renderingStatusBarItem.name = 'Comment Rendering Toggle';
  function updateRenderingStatusBar(renderingOn: boolean): void {
    renderingStatusBarItem.text = renderingOn ? '$(comment) ON' : '$(comment-draft) OFF';
    renderingStatusBarItem.tooltip = renderingOn
      ? 'KAT Comment Studio - XML comment rendering is ON (click to turn off)'
      : 'KAT Comment Studio - XML comment rendering is OFF (click to turn on)';
  }
  updateRenderingStatusBar(isRenderingOn);
  renderingStatusBarItem.show();
  context.subscriptions.push(renderingStatusBarItem);

  // Register anchors grid (bottom panel)
  const anchorsGridProvider = new AnchorsGridProvider(
    context.extensionUri,
    // navigateTo
    (filePath, lineNumber) => {
      void vscode.window.showTextDocument(vscode.Uri.file(filePath), {
        selection: new vscode.Range(lineNumber, 0, lineNumber, 0),
      });
    },
    // requestScan
    () => { void vscode.commands.executeCommand('kat-comment-studio.scanAnchors'); },
    // requestRefresh
    () => { void vscode.commands.executeCommand('kat-comment-studio.refreshAnchors'); },
    // requestExport
    () => { void vscode.commands.executeCommand('kat-comment-studio.exportAnchors'); },
    // scope change
    (scopeId) => {
      updateAnchorViewState({ scopeId });
    },
    // type filter change
    (includedTypes) => {
      updateAnchorViewState({ includedTypes });
    },
    // search query change — full refresh debounced 300ms
    (searchQuery) => {
      anchorSearchLatestQuery = searchQuery;
      katLog(`[KAT-BADGE] onSearchQueryChange called with: '${searchQuery}', resetting 300ms timer`);
      clearTimeout(anchorSearchDebounceTimer);
      anchorSearchDebounceTimer = setTimeout(() => {
        katLog(`[KAT-BADGE] debounce FIRED with searchQuery='${anchorSearchLatestQuery}'`);
        updateAnchorViewState({ searchQuery: anchorSearchLatestQuery });
      }, 300);
    },
    // grid preference persistence
    (state) => {
      updateAnchorViewState(state, false);
    },
    // copy row
    (anchor) => {
      const displayPath = vscode.workspace.asRelativePath(anchor.filePath, false) || anchor.filePath;
      void vscode.env.clipboard.writeText(formatAnchorCopyRow(anchor, displayPath));
    },
    // copy cell
    (text) => {
      void vscode.env.clipboard.writeText(text);
    },
    // log
    katLog,
    // onViewResolved — clear the warning highlight once the user has focused the pane
    () => { markAnchorsAcknowledged(); },
  );
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(AnchorsGridProvider.viewType, anchorsGridProvider),
  );

  context.subscriptions.push(
    treeView.onDidChangeVisibility(e => {
      if (e.visible) markAnchorsAcknowledged();
    }),
  );

  function getCurrentAnchorFilterContext(): AnchorFilterContext {
    return {
      activeFilePath: vscode.window.activeTextEditor?.document.uri.scheme === 'file'
        ? vscode.window.activeTextEditor.document.uri.fsPath
        : undefined,
      openDocumentPaths: [...new Set(
        vscode.workspace.textDocuments
          .filter(document => document.uri.scheme === 'file')
          .map(document => document.uri.fsPath),
      )],
      workspaceFolders: (vscode.workspace.workspaceFolders ?? []).map(folder => ({
        name: folder.name,
        path: folder.uri.fsPath,
      })),
    };
  }

  function getAnchorScopeOptions(): AnchorScopeOption[] {
    return buildAnchorScopeOptions(anchorCache.getAll(), getCurrentAnchorFilterContext());
  }

  function persistAnchorViewState(): Thenable<void> {
    return context.workspaceState.update(anchorViewStateStorageKey, anchorViewState);
  }

  function updateAnchorViewState(state: Partial<AnchorViewState>, refreshPresentation = true): void {
    anchorViewState = normalizeAnchorViewState({
      ...anchorViewState,
      ...state,
    });

    void persistAnchorViewState();

    if (refreshPresentation) {
      katLog(`[KAT-BADGE] updateAnchorViewState triggering refresh, searchQuery='${anchorViewState.searchQuery}'`);
      refreshAnchorPresentation('updateAnchorViewState');
    }
  }

  function isHighlightActive(): boolean {
    return anchorStatusBarHighlighted && getConfiguration().showAnchorCountBadges;
  }

  function markAnchorsAcknowledged(): void {
    if (!anchorStatusBarHighlighted) return;
    anchorStatusBarHighlighted = false;
    anchorStatusBarItem.color = undefined;
    treeView.badge = undefined;
  }

  function refreshAnchorPresentation(caller = 'unknown'): void {
    katLog(`[KAT-BADGE] refreshAnchorPresentation called by: ${caller}, anchorViewState.searchQuery='${anchorViewState.searchQuery}'`);
    const allAnchors = anchorCache.getAll();
    const filterContext = getCurrentAnchorFilterContext();
    const scopeOptions = buildAnchorScopeOptions(allAnchors, filterContext);
    const scopeId = ensureValidScopeId(anchorViewState.scopeId, scopeOptions);

    if (scopeId !== anchorViewState.scopeId) {
      anchorViewState = {
        ...anchorViewState,
        scopeId,
      };
      void persistAnchorViewState();
    }

    const effectiveState = {
      ...anchorViewState,
      scopeId,
    };
    const scopeOnlyAnchors = filterAnchors(allAnchors, {
      scopeId,
      includedTypes: undefined,
      searchQuery: '',
    }, filterContext);
    const filteredAnchors = filterAnchors(allAnchors, effectiveState, filterContext);
    // Badge uses anchorSearchLatestQuery (always current) — not the debounced effectiveState.searchQuery
    const badgeState = { ...effectiveState, searchQuery: anchorSearchLatestQuery };
    const badgeAnchors = anchorSearchLatestQuery !== effectiveState.searchQuery
      ? filterAnchors(allAnchors, badgeState, filterContext)
      : filteredAnchors;
    katLog(`[KAT-BADGE] refreshAnchorPresentation result: filteredCount=${filteredAnchors.length}, badgeCount=${badgeAnchors.length}, totalCount=${allAnchors.length}, searchQuery='${effectiveState.searchQuery}', latestQuery='${anchorSearchLatestQuery}'`);
    const scopeLabel = getScopeLabel(scopeId, scopeOptions);

    anchorTreeProvider.setAnchorsAndViewState(allAnchors, effectiveState, filterContext);

    treeView.title = 'KAT Comment Studio';
    treeView.description = filteredAnchors.length === allAnchors.length
      ? `${filteredAnchors.length}`
      : `${filteredAnchors.length}/${allAnchors.length}`;
    treeView.badge = (isHighlightActive() && filteredAnchors.length > 0)
      ? {
          value: filteredAnchors.length,
          tooltip: `${filteredAnchors.length} code anchor${filteredAnchors.length === 1 ? '' : 's'}`,
        }
      : undefined;

    // StatusBarItem — always visible, even before the panel webview is resolved.
    // Yellow text (matching Problems badge) until the user has focused the Code Anchors pane.
    anchorStatusBarItem.text = `$(symbol-keyword) ${badgeAnchors.length} Anchors`;
    anchorStatusBarItem.tooltip = badgeAnchors.length === allAnchors.length
      ? `KAT Comment Studio - View ${badgeAnchors.length} Code Anchor${badgeAnchors.length === 1 ? '' : 's'}`
      : `KAT Comment Studio - View ${badgeAnchors.length} of ${allAnchors.length} Code Anchors (filtered)`;
    anchorStatusBarItem.color = (isHighlightActive() && badgeAnchors.length > 0) ? anchorHighlightColor : undefined;
    anchorStatusBarItem.show();

    anchorsGridProvider.updateModel({
      anchors: scopeOnlyAnchors,
      availableTypes: getAvailableAnchorTypes(scopeOnlyAnchors),
      filteredCount: filteredAnchors.length,
      totalCount: allAnchors.length,
      scopeLabel,
      scopeOptions,
      state: effectiveState,
      scopeRootPath: resolveScopeRootPath(scopeId, filterContext, allAnchors),
    });
  }

  // Resolve scan options from settings
  const scanOptions = {
    fileExtensions: config.fileExtensionsToScan.split(',').map(e => e.trim()).filter(e => e),
    ignoredFolders: config.foldersToIgnore.split(',').map(f => f.trim()).filter(f => f),
    customTags: config.customTags.length ? config.customTags.map(t => t.trim().toUpperCase()).filter(t => t) : undefined,
    customTagPrefixes: config.tagPrefixes ? config.tagPrefixes.split(',').map(p => p.trim()).filter(p => p) : undefined,
  };

  anchorCache.load(context);
  refreshAnchorPresentation('activation');

  // Auto-scan on activation (non-blocking, respects scanOnLoad setting)
  if (config.scanOnLoad) {
    void vscode.window.withProgress(
      { location: { viewId: AnchorsGridProvider.viewType } },
      async () => {
        try {
          const [results, projects] = await Promise.all([
            scanWorkspace(scanOptions),
            discoverWorkspaceProjects(scanOptions.ignoredFolders),
          ]);
          currentIgnoredFolders = scanOptions.ignoredFolders;
          discoveredProjects = projects;
          const enrichedAnchors = await enrichAnchorsWithMetadata(results, projects);
          anchorCache.replaceAll(enrichedAnchors);
          refreshAnchorPresentation('autoScanComplete');
          await anchorCache.save(context);
        } catch (err) {
          console.error('[KAT] Auto-scan error:', err);
        }
      },
    );
  }

  // Scan workspace command
  context.subscriptions.push(
    vscode.commands.registerCommand('kat-comment-studio.scanAnchors', async () => {
      const currentConfig = getConfiguration();
      const opts = {
        fileExtensions: currentConfig.fileExtensionsToScan.split(',').map(e => e.trim()).filter(e => e),
        ignoredFolders: currentConfig.foldersToIgnore.split(',').map(f => f.trim()).filter(f => f),
        customTags: currentConfig.customTags.length ? currentConfig.customTags.map(t => t.trim().toUpperCase()).filter(t => t) : undefined,
        customTagPrefixes: currentConfig.tagPrefixes ? currentConfig.tagPrefixes.split(',').map(p => p.trim()).filter(p => p) : undefined,
      };
      currentIgnoredFolders = opts.ignoredFolders;
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Scanning for code anchors...', cancellable: true },
        async (progress, token) => {
          const [results, projects] = await Promise.all([
            scanWorkspace(opts, token, progress),
            discoverWorkspaceProjects(opts.ignoredFolders),
          ]);
          discoveredProjects = projects;
          const enrichedAnchors = await enrichAnchorsWithMetadata(results, projects);
          anchorCache.replaceAll(enrichedAnchors);
          refreshAnchorPresentation('scanAnchorsCommand');(`Found ${enrichedAnchors.length} code anchors.`);
        },
      );
    }),
  );

  // Export anchors command
  context.subscriptions.push(
    vscode.commands.registerCommand('kat-comment-studio.exportAnchors', async () => {
      const allAnchors = anchorCache.getAll();
      if (allAnchors.length === 0) {
        vscode.window.showWarningMessage('No anchors to export. Run "Scan Code Anchors" first.');
        return;
      }
      const filtered = filterAnchors(allAnchors, anchorViewState, getCurrentAnchorFilterContext());
      if (filtered.length === 0) {
        vscode.window.showWarningMessage('No anchors match the current filters.');
        return;
      }
      await exportAnchorsToFile(filtered);
    }),
  );

  // Refresh anchors command
  context.subscriptions.push(
    vscode.commands.registerCommand('kat-comment-studio.refreshAnchors', () => {
      void vscode.commands.executeCommand('kat-comment-studio.scanAnchors');
    }),
  );



  // Documentation command
  context.subscriptions.push(
    vscode.commands.registerCommand('kat-comment-studio.openDocumentation', () => {
      void vscode.env.openExternal(
        vscode.Uri.parse('https://terryaney.github.io/Extensibility.VS.Code.Comment.Studio/'),
      );
    }),
  );

  // Scope change command
  context.subscriptions.push(
    vscode.commands.registerCommand('kat-comment-studio.setAnchorScope', async () => {
      const scopeOptions = getAnchorScopeOptions();
      const pick = await vscode.window.showQuickPick(
        scopeOptions.map(option => ({
          label: option.label,
          value: option.id,
          description: option.id === anchorViewState.scopeId ? 'Current' : option.description,
          detail: option.enabled ? undefined : 'Unavailable in the current editor/workspace state',
        })),
        { placeHolder: 'Select anchor scope' },
      );
      if (pick) {
        const option = scopeOptions.find(candidate => candidate.id === pick.value);
        if (!option?.enabled) {
          void vscode.window.showInformationMessage('That scope is unavailable until the required editor/workspace context exists.');
          return;
        }

        updateAnchorViewState({ scopeId: pick.value as AnchorScopeId });
      }
    }),
  );

  // Type filter command (include custom tags)
  context.subscriptions.push(
    vscode.commands.registerCommand('kat-comment-studio.filterAnchorTypes', async () => {
      const filterContext = getCurrentAnchorFilterContext();
      const scopeAnchors = filterAnchors(anchorCache.getAll(), {
        scopeId: ensureValidScopeId(anchorViewState.scopeId, buildAnchorScopeOptions(anchorCache.getAll(), filterContext)),
        includedTypes: undefined,
        searchQuery: '',
      }, filterContext);
      const availableTypes = getAvailableAnchorTypes(scopeAnchors);
      if (availableTypes.length === 0) {
        void vscode.window.showInformationMessage('No anchor types are available in the current scope.');
        return;
      }

      const currentIncludedTypes = anchorViewState.includedTypes;
      const picks: { label: string; value: string; picked: boolean }[] = availableTypes.map(type => ({
        label: BUILTIN_ANCHOR_TYPES.get(type)?.displayName ?? type,
        value: type,
        picked: !currentIncludedTypes || currentIncludedTypes.includes(type),
      }));

      const selected = await vscode.window.showQuickPick(
        picks,
        { placeHolder: 'Select anchor types to show', canPickMany: true },
      );
      if (selected) {
        const includedTypes = selected.length === picks.length
          ? undefined
          : selected.map(pickItem => pickItem.value);
        updateAnchorViewState({ includedTypes });
      }
    }),
  );

  // Update cache on document save
  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument(doc => {
      if (doc.uri.scheme !== 'file') return;
      clearTimeout(anchorOpenCloseDebounceTimer);
      anchorOpenCloseDebounceTimer = setTimeout(() => refreshAnchorPresentation('onDidOpenTextDocument'), 300);
    }),
    vscode.workspace.onDidCloseTextDocument(doc => {
      if (doc.uri.scheme !== 'file') return;
      clearTimeout(anchorOpenCloseDebounceTimer);
      anchorOpenCloseDebounceTimer = setTimeout(() => refreshAnchorPresentation('onDidCloseTextDocument'), 300);
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      refreshAnchorPresentation('onDidChangeWorkspaceFolders');
    }),
    vscode.workspace.onDidSaveTextDocument(async document => {
      if (document.uri.scheme !== 'file') {
        return;
      }

      const currentConfig = getConfiguration();
      currentIgnoredFolders = currentConfig.foldersToIgnore.split(',').map(folder => folder.trim()).filter(folder => folder);

      if (document.uri.fsPath.toLowerCase().endsWith('.csproj')) {
        discoveredProjects = await discoverWorkspaceProjects(currentIgnoredFolders);
        const enrichedAnchors = await enrichAnchorsWithMetadata(anchorCache.getAll(), discoveredProjects);
        anchorCache.replaceAll(enrichedAnchors);
        refreshAnchorPresentation('onDidSaveTextDocument-csproj');
        await anchorCache.save(context);
        return;
      }

      const customTags= currentConfig.customTags.length ? currentConfig.customTags.map(t => t.trim().toUpperCase()).filter(t => t) : undefined;
      const tagPrefixes = currentConfig.tagPrefixes ? currentConfig.tagPrefixes.split(',').map(p => p.trim()).filter(p => p) : undefined;
      const anchors = scanDocument(document, customTags, tagPrefixes);
      if (discoveredProjects.length === 0) {
        discoveredProjects = await discoverWorkspaceProjects(currentIgnoredFolders);
      }
      const enrichedAnchors = await enrichAnchorsWithMetadata(anchors, discoveredProjects);
      anchorCache.update(document.uri.fsPath, enrichedAnchors);
      refreshAnchorPresentation('onDidSaveTextDocument');
      await anchorCache.save(context);
    }),
  );

  // FileSystemWatcher — catches on-disk changes to closed files (e.g., SCM "Revert Changes").
  // Open files are handled by onDidChangeTextDocument; this covers the gap for closed ones.
  // Glob is scoped to the configured extensions at activation time; the handler re-checks config at runtime.
  const watchedExtensions = config.fileExtensionsToScan.split(',').map(e => e.trim()).filter(e => e);
  const fileWatcher = vscode.workspace.createFileSystemWatcher(`**/*.{${watchedExtensions.join(',')}}`);
  const fileWatcherTimers = new Map<string, ReturnType<typeof setTimeout>>();

  context.subscriptions.push(
    fileWatcher,
    fileWatcher.onDidChange(async (uri) => {
      if (uri.scheme !== 'file') return;

      // Skip files that are open — onDidChangeTextDocument already handles them.
      const isOpen = vscode.workspace.textDocuments.some(doc => doc.uri.fsPath === uri.fsPath);
      if (isOpen) return;

      const currentConfig = getConfiguration();
      const allowedExtensions = currentConfig.fileExtensionsToScan.split(',').map(e => e.trim().toLowerCase()).filter(e => e);
      const ext = uri.fsPath.split('.').pop()?.toLowerCase() ?? '';
      if (!allowedExtensions.includes(ext)) return;

      const normalizedPath = uri.fsPath.replace(/\\/g, '/');
      const ignoredFolders = currentConfig.foldersToIgnore.split(',').map(f => f.trim()).filter(f => f);
      if (ignoredFolders.some(folder => normalizedPath.includes(`/${folder}/`))) return;

      const existing = fileWatcherTimers.get(uri.fsPath);
      if (existing) clearTimeout(existing);

      fileWatcherTimers.set(uri.fsPath, setTimeout(async () => {
        fileWatcherTimers.delete(uri.fsPath);
        try {
          const customTags = currentConfig.customTags.length ? currentConfig.customTags.map(t => t.trim().toUpperCase()).filter(t => t) : undefined;
          const tagPrefixes = currentConfig.tagPrefixes ? currentConfig.tagPrefixes.split(',').map(p => p.trim()).filter(p => p) : undefined;
          const anchors = await scanFileUri(uri, customTags, tagPrefixes);
          if (discoveredProjects.length === 0) {
            discoveredProjects = await discoverWorkspaceProjects(currentIgnoredFolders);
          }
          const enrichedAnchors = await enrichAnchorsWithMetadata(anchors, discoveredProjects);
          anchorCache.update(uri.fsPath, enrichedAnchors);
          refreshAnchorPresentation('fileWatcher-onDidChange');
          await anchorCache.save(context);
        } catch {
          // File may have become inaccessible (deleted, permission change, etc.)
        }
      }, 200));
    }),
  );
}

export function deactivate(): void {
  clearGitCache();
  decorationManager?.dispose();
  decorationManager = undefined;
  codeLensProvider?.dispose();
  codeLensProvider = undefined;
  anchorDecorationManager?.dispose();
  anchorDecorationManager = undefined;
  prefixHighlighter?.dispose();
  prefixHighlighter = undefined;
  smartPasteHandler?.dispose();
  smartPasteHandler = undefined;
  autoReflowHandler?.dispose();
  autoReflowHandler = undefined;
  linkValidator?.dispose();
  linkValidator = undefined;
  disposeDebugChannel();
}

/**
 * Given a declaration line (first non-blank, non-attribute line after a comment block),
 * scans forward to find the matching closing brace of the method/property/class body.
 * Returns the line number of the closing brace, or undefined if no brace body is found
 * (abstract members, interface members, VB/F# syntax).
 *
 * Note: counts raw `{`/`}` characters. String/comment literals with braces are
 * typically balanced so this works in practice, but complex interpolated strings
 * with unbalanced braces could give a wrong result.
 */
export function findMethodBodyEnd(lines: string[], declarationLine: number): number | undefined {
  let depth = 0;
  let foundOpen = false;

  for (let i = declarationLine; i < lines.length; i++) {
    const text = lines[i];
    for (const ch of text) {
      if (ch === '{') { depth++; foundOpen = true; }
      else if (ch === '}') {
        depth--;
        if (foundOpen && depth === 0) return i;
      }
    }
    // No opening brace within a reasonable window — expression-bodied or abstract
    if (!foundOpen && i > declarationLine + 10) return undefined;
    // Semicolon-terminated (interface/abstract member) with no open brace yet
    if (!foundOpen && lines[i].trim().endsWith(';')) return undefined;
  }

  return undefined;
}

/**
 * Finds the comment block associated with the given cursor line.
 * A block is associated when the cursor is:
 *   1. Inside the comment block itself
 *   2. On an attribute line between the comment and declaration
 *   3. On the declaration line
 *   4. Anywhere within the method/property body (from declaration to closing brace)
 */
export function findAssociatedBlock(
  blocks: XmlDocCommentBlock[],
  lines: string[],
  cursorLine: number,
): XmlDocCommentBlock | undefined {
  // Iterate in reverse so nested members win over enclosing class/namespace comments.
  // The innermost (last-declared) matching block is the most specific one.
  for (let idx = blocks.length - 1; idx >= 0; idx--) {
    const b = blocks[idx];
    // Inside the comment itself
    if (cursorLine >= b.startLine && cursorLine <= b.endLine) return b;

    // Find the declaration line (skip blanks + attribute lines)
    let declLine = b.endLine + 1;
    while (declLine < lines.length) {
      const text = lines[declLine].trim();
      if (text === '') { declLine++; continue; }
      if (text.startsWith('[') && text.includes(']')) { declLine++; continue; }
      break;
    }
    if (declLine >= lines.length) continue;

    // Cursor on an attribute line or declaration line
    if (cursorLine >= b.endLine + 1 && cursorLine <= declLine) return b;

    // Cursor inside method body
    const bodyEnd = findMethodBodyEnd(lines, declLine);
    if (bodyEnd !== undefined && cursorLine > declLine && cursorLine <= bodyEnd) return b;
  }
  return undefined;
}
