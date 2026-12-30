// agy-hyper File & Media Context Menu (Stage 2A: #24)
// - Single capture-phase `contextmenu` listener covering:
//   1. Chat `file://` links & mention pills (`#L12-L20` and `:line:col` aware)
//   2. Chat media images (`img` inside `user-input-step` / `agent-response`)
//   3. File tree `[role="treeitem"]` (shallow React Fiber `entry` `{ uri, fileType }`)
// - Singleton context menu (zero extra React roots):
//   Open, Open With submenu (`file.openWithList` with `:line:col`), Reveal in Explorer
//   (`electronNative.revealInFilePicker(uri)` priority -> `file.action`), Copy Path / Relative Path,
//   Copy File Object (`CF_HDROP`), and Attach File/Directory to composer (verified Mention!)

const CHAT_FILE_LINK_SEL = [
  '[data-testid="agent-response"] [data-uri^="file://"]',
  '[data-testid="agent-response"] a[href^="file://"]',
  '[data-testid="user-input-step"] [data-uri^="file://"]',
  '[data-testid="user-input-step"] a[href^="file://"]'
].join(', ');

export function parseFileUriWithLineCol(rawUri) {
  const str = String(rawUri || '').trim();
  if (!str.startsWith('file://')) return null;

  let line = null;
  let column = null;
  let baseUri = str;

  const hashIdx = baseUri.indexOf('#');
  if (hashIdx >= 0) {
    const frag = baseUri.slice(hashIdx + 1);
    baseUri = baseUri.slice(0, hashIdx);
    const m = frag.match(/^L?(\d+)(?:C(\d+)|:(\d+))?(?:-L?\d+)?$/i);
    if (m) {
      line = Number(m[1]);
      const col = m[2] || m[3];
      column = col ? Number(col) : null;
    }
  }

  const lastSlash = baseUri.lastIndexOf('/');
  if (lastSlash > 7) {
    const head = baseUri.slice(0, lastSlash + 1);
    const tail = baseUri.slice(lastSlash + 1);
    const cm = tail.match(/^([^:]+):(\d+)(?::(\d+))?$/);
    if (cm) {
      baseUri = `${head}${cm[1]}`;
      if (line === null) {
        line = Number(cm[2]);
        column = cm[3] ? Number(cm[3]) : null;
      }
    }
  }

  return {
    uri: baseUri,
    line: Number.isInteger(line) && line > 0 ? line : null,
    column: Number.isInteger(column) && column > 0 ? column : null
  };
}

export function computeRelativePath(fullPath, workspaceUris = []) {
  const cleanFull = String(fullPath || '').trim();
  if (!cleanFull) return '';
  const normFull = cleanFull.replace(/\\/g, '/');

  for (const rawWs of workspaceUris) {
    if (typeof rawWs !== 'string' || !rawWs.startsWith('file://')) continue;
    try {
      const u = new URL(rawWs);
      let wsPath = decodeURIComponent(u.pathname || '').replace(/^\/([A-Za-z]:)/, '$1').replace(/\/+$/, '');
      if (!wsPath) continue;
      const lowerFull = normFull.toLowerCase();
      const lowerWs = wsPath.toLowerCase();
      if (lowerFull === lowerWs) return '.';
      if (lowerFull.startsWith(`${lowerWs}/`)) {
        const rel = normFull.slice(wsPath.length + 1);
        return cleanFull.includes('\\') ? rel.replace(/\//g, '\\') : rel;
      }
    } catch {}
  }
  return cleanFull;
}

function findChatMediaImage(target) {
  if (!target?.closest) return null;
  const step = target.closest('[data-testid="user-input-step"], [data-testid="agent-response"]');
  if (!step || target.closest('[data-uri^="file://"], a[href^="file://"]')) return null;
  const img = target.closest('img') || target.closest('[data-testid="user-message-media-scroll"] button')?.querySelector?.('img') || null;
  if (!img) return null;
  const src = String(img.currentSrc || img.getAttribute?.('src') || img.src || '').trim();
  if (!src || src.includes('/symbols-icons/')) return null;
  return img;
}

function filePathsFromWorkspaceUris(uris = []) {
  const roots = [];
  for (const u of uris) {
    try {
      const parsed = new URL(u);
      const p = decodeURIComponent(parsed.pathname || '').replace(/^\/([A-Za-z]:)/, '$1');
      if (p) roots.push(p);
    } catch {}
  }
  return roots;
}

export function createFileContextMenu(kernel, {
  doc = globalThis.document,
  win = globalThis.window || globalThis
} = {}) {
  let disposed = false;
  let openWithAppsCache = null;

  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const sigOpt = ctrl ? { capture: true, signal: ctrl.signal } : true;

  async function ensureOpenWithApps() {
    if (openWithAppsCache) return openWithAppsCache;
    try {
      const res = await kernel.rpc('file.openWithList', {});
      if (Array.isArray(res?.apps)) {
        openWithAppsCache = res.apps;
        return openWithAppsCache;
      }
    } catch {}
    return [];
  }

  async function copyToClipboard(text) {
    const clip = win?.navigator?.clipboard;
    if (typeof clip?.writeText === 'function') {
      await clip.writeText(text);
      return;
    }
    const ta = doc.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
    doc.body?.appendChild(ta);
    ta.select?.();
    doc.execCommand?.('copy');
    ta.remove?.();
  }

  async function callFileAction(params) {
    const conversationId = kernel.host?.currentConversationId?.() || '';
    return await kernel.rpc('file.action', { ...params, ...(conversationId ? { conversationId } : {}) });
  }

  async function revealInExplorer(uri) {
    const en = kernel.host?.getElectronNative?.();
    const isSsh = kernel.host?.isRemoteSshWindow?.();
    const resolved = await callFileAction({ action: 'path', uri });
    if (!isSsh && typeof en?.revealInFilePicker === 'function' && resolved?.uri) {
      try {
        await en.revealInFilePicker(resolved.uri);
        return resolved;
      } catch {}
    }
    return await callFileAction({ action: 'reveal', uri });
  }

  async function attachTargetToComposer({ uri, isDirectory, sourceEl }) {
    const res = await callFileAction({ action: 'attach', uri });
    if (res?.mode === 'media' && res.base64 && typeof File === 'function') {
      const comp = kernel.host?.findComposer?.(sourceEl);
      if (typeof comp?.box?.attachFiles === 'function') {
        const bin = atob(res.base64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const f = new File([bytes], res.name || 'attachment', { type: res.mimeType || 'application/octet-stream' });
        await comp.box.attachFiles([f]);
        comp.editor?.focus?.();
        return;
      }
    }
    await kernel.host?.insertVerifiedMention?.({
      uri: res?.uri || uri,
      isDirectory: Boolean(res?.isDirectory ?? isDirectory),
      name: res?.name || '',
      sourceEl
    });
  }

  function showFileMenu({ x, y, rawUri, isDirectory = false, sourceEl }) {
    const parsed = parseFileUriWithLineCol(rawUri);
    if (!parsed) return;
    const { uri, line, column } = parsed;
    const wsUris = kernel.host?.workspaceUris?.() || [];
    const uiText = kernel.uiText;

    kernel.portal.open({
      owner: 'file-context-menu',
      x,
      y,
      width: 224,
      role: 'menu',
      ariaLabel: uiText('文件操作菜单', 'File Context Menu'),
      render({ doc: d, close }) {
        const menu = d.createElement('div');
        menu.setAttribute('data-testid', 'ah-file-context-menu');
        menu.style.cssText = 'display:flex;flex-direction:column;gap:2px';

        const mkItem = (label, testId, onClick) => {
          const b = d.createElement('button');
          b.type = 'button';
          b.setAttribute('role', 'menuitem');
          b.setAttribute('data-testid', testId);
          b.textContent = label;
          b.style.cssText = 'display:flex;align-items:center;justify-content:space-between;width:100%;padding:6px 10px;border:0;border-radius:6px;background:transparent;color:inherit;font:12.5px/1.35 var(--font-sans,sans-serif);text-align:left;cursor:pointer';
          b.addEventListener('mouseenter', () => { b.style.background = 'var(--secondary,#1e293b)'; });
          b.addEventListener('mouseleave', () => { b.style.background = 'transparent'; });
          b.addEventListener('click', onClick);
          return b;
        };
        const mkSep = () => {
          const s = d.createElement('div');
          s.style.cssText = 'height:1px;margin:3px 6px;background:var(--border,rgba(148,163,184,.22))';
          return s;
        };

        const runSafe = async (title, fn) => {
          close();
          try {
            await fn();
          } catch (err) {
            kernel.toast({ title, message: err?.message || String(err), tone: 'error' });
          }
        };

        // 1. Attach to Composer (verified Mention / media)
        menu.appendChild(mkItem(
          isDirectory ? uiText('引用目录到输入框 (@)', 'Attach Folder to Composer (@)') : uiText('引用到输入框 (@)', 'Attach to Composer (@)'),
          'ah-file-attach',
          () => runSafe(uiText('引用失败', 'Attach failed'), () => attachTargetToComposer({ uri, isDirectory, sourceEl }))
        ));

        // 2. Open default
        menu.appendChild(mkItem(
          line ? `${uiText('打开', 'Open')} (:${line})` : uiText('打开', 'Open'),
          'ah-file-open',
          () => runSafe(uiText('打开失败', 'Open failed'), () => callFileAction({ action: 'open', uri, line, column }))
        ));

        // 3. Open With expandable submenu
        const subBox = d.createElement('div');
        subBox.hidden = true;
        subBox.setAttribute('data-testid', 'ah-file-open-with-list');
        subBox.style.cssText = 'display:none;flex-direction:column;gap:1px;padding-left:10px;border-left:2px solid var(--border,#334155);margin:2px 0 2px 8px';

        const openWithTrigger = mkItem(
          `${uiText('打开方式', 'Open With')} ▸`,
          'ah-file-open-with',
          async e => {
            e.stopPropagation();
            const opening = subBox.style.display === 'none';
            subBox.style.display = opening ? 'flex' : 'none';
            subBox.hidden = !opening;
            if (!opening || subBox.childNodes.length > 0) return;
            const apps = await ensureOpenWithApps();
            if (!apps.length) {
              const empty = d.createElement('div');
              empty.style.cssText = 'padding:4px 8px;font-size:11.5px;color:var(--muted-foreground,#94a3b8)';
              empty.textContent = uiText('未探测到外部编辑器', 'No editors detected');
              subBox.appendChild(empty);
              return;
            }
            for (const app of apps) {
              subBox.appendChild(mkItem(
                app.label || app.id,
                `ah-file-open-with-${app.id}`,
                () => runSafe(
                  uiText('打开失败', 'Open With failed'),
                  () => app.id === 'explorer'
                    ? revealInExplorer(uri)
                    : callFileAction({ action: 'openWith', appId: app.id, uri, line, column })
                )
              ));
            }
          }
        );
        menu.appendChild(openWithTrigger);
        menu.appendChild(subBox);

        // 4. Reveal in Explorer
        menu.appendChild(mkItem(
          uiText('在资源管理器中显示', 'Reveal in File Explorer'),
          'ah-file-reveal',
          () => runSafe(uiText('定位文件失败', 'Reveal failed'), () => revealInExplorer(uri))
        ));

        menu.appendChild(mkSep());

        // 5. Copy Path & Copy Relative Path
        menu.appendChild(mkItem(
          uiText('复制绝对路径', 'Copy Path'),
          'ah-file-copy-path',
          () => runSafe(uiText('复制路径失败', 'Copy path failed'), async () => {
            const res = await callFileAction({ action: 'path', uri });
            const out = line ? `${res.path}:${line}${column ? `:${column}` : ''}` : res.path;
            await copyToClipboard(out);
            kernel.toast({ title: uiText('已复制路径', 'Path copied'), message: out, durationMs: 2200 });
          })
        ));

        menu.appendChild(mkItem(
          uiText('复制相对路径', 'Copy Relative Path'),
          'ah-file-copy-rel-path',
          () => runSafe(uiText('复制相对路径失败', 'Copy relative path failed'), async () => {
            const res = await callFileAction({ action: 'path', uri });
            const rel = computeRelativePath(res.path, wsUris);
            const out = line ? `${rel}:${line}${column ? `:${column}` : ''}` : rel;
            await copyToClipboard(out);
            kernel.toast({ title: uiText('已复制相对路径', 'Relative path copied'), message: out, durationMs: 2200 });
          })
        ));

        // 6. Copy File Object (CF_HDROP)
        menu.appendChild(mkItem(
          uiText('复制文件对象', 'Copy File Object'),
          'ah-file-copy-object',
          () => runSafe(uiText('复制文件失败', 'Copy file failed'), async () => {
            await callFileAction({ action: 'copy', uri });
            kernel.toast({ title: uiText('已复制文件到剪贴板', 'Copied file to clipboard'), durationMs: 2200 });
          })
        ));

        return menu;
      }
    });
  }

  function showMediaImageMenu({ x, y, imgEl }) {
    const uiText = kernel.uiText;
    const src = String(imgEl.currentSrc || imgEl.getAttribute?.('src') || imgEl.src || '').trim();
    if (!src) return;

    kernel.portal.open({
      owner: 'media-context-menu',
      x,
      y,
      width: 204,
      role: 'menu',
      ariaLabel: uiText('图片操作菜单', 'Image Context Menu'),
      render({ doc: d, close }) {
        const menu = d.createElement('div');
        menu.setAttribute('data-testid', 'ah-media-context-menu');
        menu.style.cssText = 'display:flex;flex-direction:column;gap:2px';

        const mkBtn = (label, onClick) => {
          const b = d.createElement('button');
          b.type = 'button';
          b.setAttribute('role', 'menuitem');
          b.textContent = label;
          b.style.cssText = 'width:100%;padding:6px 10px;border:0;border-radius:6px;background:transparent;color:inherit;font:12.5px var(--font-sans,sans-serif);text-align:left;cursor:pointer';
          b.addEventListener('mouseenter', () => { b.style.background = 'var(--secondary,#1e293b)'; });
          b.addEventListener('mouseleave', () => { b.style.background = 'transparent'; });
          b.addEventListener('click', onClick);
          return b;
        };

        menu.appendChild(mkBtn(uiText('引用图片到输入框', 'Attach Image to Composer'), async () => {
          close();
          try {
            const resp = await fetch(src);
            const blob = await resp.blob();
            const comp = kernel.host?.findComposer?.(imgEl);
            if (typeof comp?.box?.attachFiles === 'function' && typeof File === 'function') {
              const ext = (blob.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '');
              await comp.box.attachFiles([new File([blob], `image.${ext}`, { type: blob.type || 'image/png' })]);
              comp.editor?.focus?.();
            }
          } catch (err) {
            kernel.toast({ title: uiText('引用图片失败', 'Failed to attach image'), message: err?.message, tone: 'error' });
          }
        }));

        menu.appendChild(mkBtn(uiText('另存为图片', 'Save Image'), () => {
          close();
          const a = d.createElement('a');
          a.href = src;
          a.download = `image-${Date.now()}.png`;
          d.body?.appendChild(a);
          a.click();
          a.remove();
        }));

        return menu;
      }
    });
  }

  function onCaptureContextMenu(event) {
    if (disposed || kernel.settings.enabled === false || !kernel.settings.fileContextMenu) return;
    const target = event.target?.nodeType === 3 ? event.target.parentElement : event.target;
    if (!target || target.closest?.('[data-agy-hyper-root]')) return;

    // 1. Chat file:// links
    const fileLink = target.closest?.(CHAT_FILE_LINK_SEL);
    const linkUri = fileLink?.getAttribute?.('data-uri') || fileLink?.getAttribute?.('href') || '';
    if (linkUri.startsWith('file://')) {
      event.preventDefault();
      event.stopPropagation();
      showFileMenu({ x: event.clientX, y: event.clientY, rawUri: linkUri, isDirectory: false, sourceEl: fileLink });
      return;
    }

    // 2. Chat media images
    const img = findChatMediaImage(target);
    if (img) {
      event.preventDefault();
      event.stopPropagation();
      showMediaImageMenu({ x: event.clientX, y: event.clientY, imgEl: img });
      return;
    }

    // 3. File tree [role="treeitem"] via shallow React Fiber entry
    const treeEntry = kernel.host?.fileTreeEntry?.(target);
    if (treeEntry?.uri) {
      event.preventDefault();
      event.stopPropagation();
      showFileMenu({
        x: event.clientX,
        y: event.clientY,
        rawUri: treeEntry.uri,
        isDirectory: Boolean(treeEntry.isDirectory),
        sourceEl: target
      });
    }
  }

  doc?.addEventListener?.('contextmenu', onCaptureContextMenu, sigOpt);

  return {
    sync() {},
    dispose() {
      if (disposed) return;
      disposed = true;
      ctrl?.abort();
    }
  };
}
