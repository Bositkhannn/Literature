(() => {
  'use strict';

  document.addEventListener('DOMContentLoaded', () => {
    // =========================================
    // STORAGE KEYS & STATE
    // =========================================
    const KEYS = {
      LIB: 'nocturne_ink_library_v2',
      THEME: 'nocturne_ink_theme_v2',
      FONT_SIZE: 'nocturne_ink_fontsize_v2',
      AI: 'nocturne_ink_ai_v2',
      FB: 'nocturne_ink_firebase_v2'
    };

    const $ = (id) => document.getElementById(id);

    let state = { activeId: null, stories: [] };
    let savedRange = null;
    let saveTimer = null;
    let toastTimer = null;

    // Firebase state
    let fbMode = null; // 'firestore' | 'rtdb'
    let fbFirestore = null;
    let fbRtdb = null;
    let fbSyncKey = '';
    let cloudTimer = null;

    const editor = $('editor');
    const titleInput = $('story-title');
    const notesInput = $('story-notes');

    // =========================================
    // HELPERS: TOAST, ESCAPE & CUSTOM DIALOG
    // =========================================
    function showToast(msg) {
      const el = $('toast');
      el.textContent = msg;
      el.classList.remove('hidden');
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
    }

    function escapeHtml(str) {
      return String(str).replace(/[&<>"']/g, (m) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
      }[m]));
    }

    function openDialog({ title, desc = '', showInput = false, defaultValue = '', okText = 'Подтвердить' }) {
      return new Promise((resolve) => {
        const bd = $('dialog-backdrop');
        const inp = $('dialog-input');
        const okBtn = $('dialog-ok');
        const cancelBtn = $('dialog-cancel');

        $('dialog-title').textContent = title;
        $('dialog-desc').textContent = desc;
        okBtn.textContent = okText;
        inp.classList.toggle('hidden', !showInput);
        inp.value = defaultValue;
        bd.classList.remove('hidden');
        if (showInput) setTimeout(() => inp.focus(), 30);

        const cleanup = (val) => {
          bd.classList.add('hidden');
          okBtn.onclick = null;
          cancelBtn.onclick = null;
          inp.onkeydown = null;
          resolve(val);
        };

        okBtn.onclick = () => cleanup(showInput ? inp.value.trim() : true);
        cancelBtn.onclick = () => cleanup(null);
        inp.onkeydown = (e) => {
          if (e.key === 'Enter') cleanup(inp.value.trim());
          else if (e.key === 'Escape') cleanup(null);
        };
      });
    }

    // =========================================
    // LIBRARY & OFFLINE-FIRST PERSISTENCE
    // =========================================
    function createDefaultStory() {
      return {
        id: 'story-' + Date.now(),
        title: 'Моя первая история',
        content: '<h2 id="ch-1">Глава 1. Тишина перед бурей</h2><p>Ночь опустилась на город мягко, словно тяжёлый бархатный занавес. Здесь можно писать свободно — лёжа, без спешки, не боясь потерять ни единого слова.</p>',
        notes: '',
        font: 'font-lora',
        snapshots: [],
        updatedAt: Date.now()
      };
    }

    function loadLocal() {
      try {
        const raw = localStorage.getItem(KEYS.LIB);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && Array.isArray(parsed.stories) && parsed.stories.length > 0) {
            state = parsed;
            if (!state.stories.some((s) => s.id === state.activeId)) {
              state.activeId = state.stories[0].id;
            }
            return;
          }
        }
      } catch (e) {
        console.warn('Local load error:', e);
      }
      const first = createDefaultStory();
      state = { activeId: first.id, stories: [first] };
      persistLocal();
    }

    function getActiveStory() {
      return state.stories.find((s) => s.id === state.activeId) || state.stories[0];
    }

    function persistLocal() {
      try {
        localStorage.setItem(KEYS.LIB, JSON.stringify(state));
      } catch (e) {
        showToast('Внимание: локальное хранилище переполнено');
      }
    }

    function updateStats() {
      const text = (editor.innerText || '').trim();
      const words = text ? text.split(/\s+/).filter(Boolean).length : 0;
      const chars = text.length;
      const mins = Math.max(1, Math.ceil(words / 180));
      $('story-stats').textContent = `${words} слов · ${chars} симв. · ~${mins} мин`;
    }

    function commitChange(immediate = false) {
      const s = getActiveStory();
      if (!s) return;
      s.title = titleInput.value;
      s.content = editor.innerHTML;
      s.notes = notesInput.value;
      s.updatedAt = Date.now();
      updateStats();
      buildTOC();

      const doSave = () => {
        persistLocal();
        const t = new Date(s.updatedAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
        $('story-saved-at').textContent = `Сохранено в ${t}`;
        syncToCloudDebounced();
      };

      clearTimeout(saveTimer);
      if (immediate) doSave();
      else saveTimer = setTimeout(doSave, 350);
    }

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') commitChange(true);
    });
    window.addEventListener('beforeunload', () => commitChange(true));

    function applyFont(fontClass) {
      const cls = fontClass || 'font-lora';
      editor.classList.remove('font-lora', 'font-inter', 'font-mono', 'font-classic');
      editor.classList.add(cls);
      $('font-select-desktop').value = cls;
      $('font-select-mobile').value = cls;
    }

    function loadActiveStoryUI() {
      const s = getActiveStory();
      if (!s) return;
      titleInput.value = s.title || '';
      editor.innerHTML = s.content || '<p><br></p>';
      notesInput.value = s.notes || '';
      applyFont(s.font || 'font-lora');
      const t = new Date(s.updatedAt || Date.now()).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
      $('story-saved-at').textContent = `Сохранено в ${t}`;
      updateStats();
      buildTOC();
      renderLibrary();
      renderSnapshots();
    }

    // =========================================
    // SELECTION PRESERVATION (MOBILE + DESKTOP)
    // =========================================
    function saveSelection() {
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0 && editor.contains(sel.anchorNode)) {
        savedRange = sel.getRangeAt(0).cloneRange();
      }
    }

    function restoreSelection() {
      editor.focus();
      if (savedRange) {
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(savedRange);
      }
    }

    document.addEventListener('selectionchange', saveSelection);
    editor.addEventListener('keyup', saveSelection);
    editor.addEventListener('mouseup', saveSelection);
    editor.addEventListener('touchend', saveSelection);

    // Prevent toolbar buttons from stealing focus & clearing selection
    document.querySelectorAll('.keep-sel').forEach((btn) => {
      btn.addEventListener('mousedown', (e) => e.preventDefault());
    });

    // =========================================
    // FORMATTING ENGINE
    // =========================================
    function execCmd(cmd) {
      restoreSelection();
      document.execCommand(cmd, false, null);
      saveSelection();
      commitChange();
    }

    function findAncestor(node, predicate) {
      let cur = node && node.nodeType === 3 ? node.parentNode : node;
      while (cur && cur !== editor) {
        if (predicate(cur)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }

    function unwrapElement(el) {
      const parent = el.parentNode;
      if (!parent) return;
      while (el.firstChild) parent.insertBefore(el.firstChild, el);
      parent.removeChild(el);
    }

    function toggleInlineWrap(tagName, className, clearOnly = false) {
      restoreSelection();
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return;

      const baseClass = className.split(' ')[0];
      const existing = findAncestor(
        sel.anchorNode,
        (el) => el.tagName === tagName.toUpperCase() && el.classList.contains(baseClass)
      );

      if (existing) {
        if (!clearOnly && tagName.toLowerCase() === 'mark' && existing.className !== className) {
          existing.className = className;
          commitChange();
          return;
        }
        unwrapElement(existing);
        commitChange();
        return;
      }
      if (clearOnly) return;

      if (sel.isCollapsed) {
        showToast('Сначала выделите фрагмент текста');
        return;
      }

      const range = sel.getRangeAt(0);
      const wrapper = document.createElement(tagName);
      wrapper.className = className;
      try {
        range.surroundContents(wrapper);
      } catch (e) {
        const frag = range.extractContents();
        wrapper.appendChild(frag);
        range.insertNode(wrapper);
      }

      sel.removeAllRanges();
      const newRange = document.createRange();
      newRange.selectNodeContents(wrapper);
      sel.addRange(newRange);
      saveSelection();
      commitChange();
    }

    function toggleHeadingH2() {
      restoreSelection();
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return;

      const existingH2 = findAncestor(sel.anchorNode, (el) => el.tagName === 'H2');
      if (existingH2) {
        document.execCommand('formatBlock', false, 'P');
      } else {
        document.execCommand('formatBlock', false, 'H2');
        const h2 = findAncestor(window.getSelection().anchorNode, (el) => el.tagName === 'H2');
        if (h2 && !h2.id) {
          h2.id = 'ch-' + Date.now() + '-' + Math.floor(Math.random() * 1000);
        }
      }
      saveSelection();
      commitChange();
    }

    function insertChapterDivider() {
      restoreSelection();
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return;

      const hr = document.createElement('hr');
      hr.className = 'chapter-divider';
      const p = document.createElement('p');
      p.innerHTML = '<br>';

      // Insert cleanly after the current top-level block inside editor
      let block = sel.anchorNode;
      while (block && block.parentNode !== editor) {
        block = block.parentNode;
      }

      if (block && block.parentNode === editor) {
        block.after(hr, p);
      } else {
        editor.appendChild(hr);
        editor.appendChild(p);
      }

      const newRange = document.createRange();
      newRange.setStart(p, 0);
      newRange.collapse(true);
      sel.removeAllRanges();
      sel.addRange(newRange);
      saveSelection();
      commitChange();
    }

    document.querySelectorAll('[data-cmd]').forEach((btn) => {
      btn.addEventListener('click', () => execCmd(btn.dataset.cmd));
    });

    document.querySelectorAll('[data-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const act = btn.dataset.action;
        if (act === 'shadow') toggleInlineWrap('span', 'ink-shadow');
        else if (act === 'heading') toggleHeadingH2();
        else if (act === 'divider') insertChapterDivider();
        else if (act === 'ai-translate') openAiModal();
      });
    });

    document.querySelectorAll('[data-hl]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cls = btn.dataset.hl;
        if (cls === 'clear') toggleInlineWrap('mark', 'ink-mark', true);
        else toggleInlineWrap('mark', `ink-mark ${cls}`);
        $('hl-menu').classList.add('hidden');
      });
    });

    $('btn-hl-toggle').addEventListener('click', (e) => {
      e.stopPropagation();
      $('hl-menu').classList.toggle('hidden');
    });

    // Font & Font Size
    let fontSize = parseInt(localStorage.getItem(KEYS.FONT_SIZE) || '18', 10);
    if (Number.isNaN(fontSize)) fontSize = 18;
    editor.style.fontSize = fontSize + 'px';

    function changeFontSize(delta) {
      fontSize = Math.min(28, Math.max(14, fontSize + delta));
      editor.style.fontSize = fontSize + 'px';
      localStorage.setItem(KEYS.FONT_SIZE, String(fontSize));
      showToast(`Размер шрифта: ${fontSize}px`);
    }

    $('btn-size-dec-d').onclick = () => changeFontSize(-1);
    $('btn-size-inc-d').onclick = () => changeFontSize(1);
    $('btn-size-dec-m').onclick = () => changeFontSize(-1);
    $('btn-size-inc-m').onclick = () => changeFontSize(1);

    ['font-select-desktop', 'font-select-mobile'].forEach((id) => {
      $(id).addEventListener('change', (e) => {
        const s = getActiveStory();
        s.font = e.target.value;
        applyFont(s.font);
        commitChange();
      });
    });

    editor.addEventListener('input', () => commitChange());
    titleInput.addEventListener('input', () => commitChange());
    notesInput.addEventListener('input', () => commitChange());

    // =========================================
    // TABLE OF CONTENTS & LIBRARY
    // =========================================
    function buildTOC() {
      const list = $('toc-list');
      list.innerHTML = '';
      const headings = editor.querySelectorAll('h2');
      if (headings.length === 0) {
        list.innerHTML = '<div class="helper-text">Добавьте заголовок (H2), чтобы появилось оглавление.</div>';
        return;
      }
      headings.forEach((h, idx) => {
        if (!h.id) h.id = 'ch-' + idx + '-' + Date.now();
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'toc-btn';
        btn.textContent = h.textContent.trim() || `Глава ${idx + 1}`;
        btn.onclick = () => {
          closeDrawers();
          h.scrollIntoView({ behavior: 'smooth', block: 'start' });
        };
        list.appendChild(btn);
      });
    }

    function renderLibrary() {
      const list = $('stories-list');
      list.innerHTML = '';
      state.stories.forEach((s) => {
        const active = s.id === state.activeId;
        const tmp = document.createElement('div');
        tmp.innerHTML = s.content || '';
        const txt = (tmp.innerText || '').trim();
        const words = txt ? txt.split(/\s+/).filter(Boolean).length : 0;

        const card = document.createElement('div');
        card.className = 'story-card' + (active ? ' active' : '');
        card.innerHTML = `
          <div class="story-card-top">
            <div class="story-card-title">${escapeHtml(s.title || 'Без названия')}</div>
            <div class="story-card-actions">
              <button type="button" data-ren="${escapeHtml(s.id)}" class="mini-action" title="Переименовать">✎</button>
              ${state.stories.length > 1 ? `<button type="button" data-del="${escapeHtml(s.id)}" class="mini-action del" title="Удалить">✕</button>` : ''}
            </div>
          </div>
          <div class="story-card-meta">${words} слов</div>
        `;

        card.onclick = async (e) => {
          if (e.target.dataset.ren) {
            e.stopPropagation();
            const newName = await openDialog({
              title: 'Переименовать историю',
              showInput: true,
              defaultValue: s.title,
              okText: 'Сохранить'
            });
            if (newName) {
              s.title = newName;
              s.updatedAt = Date.now();
              if (s.id === state.activeId) titleInput.value = newName;
              persistLocal();
              renderLibrary();
              syncToCloudDebounced();
            }
            return;
          }
          if (e.target.dataset.del) {
            e.stopPropagation();
            const ok = await openDialog({
              title: 'Удалить историю?',
              desc: `«${s.title || 'Без названия'}» будет удалена безвозвратно.`,
              okText: 'Удалить'
            });
            if (ok) {
              state.stories = state.stories.filter((x) => x.id !== s.id);
              if (state.activeId === s.id) state.activeId = state.stories[0].id;
              persistLocal();
              loadActiveStoryUI();
              syncToCloudDebounced();
              showToast('История удалена');
            }
            return;
          }
          commitChange(true);
          state.activeId = s.id;
          persistLocal();
          loadActiveStoryUI();
          closeDrawers();
        };
        list.appendChild(card);
      });
    }

    $('btn-new-story').onclick = () => {
      commitChange(true);
      const ns = {
        id: 'story-' + Date.now(),
        title: 'Новая история',
        content: '<h2 id="ch-1">Глава 1</h2><p><br></p>',
        notes: '',
        font: 'font-lora',
        snapshots: [],
        updatedAt: Date.now()
      };
      state.stories.unshift(ns);
      state.activeId = ns.id;
      persistLocal();
      loadActiveStoryUI();
      closeDrawers();
      showToast('Создана новая история');
    };

    // =========================================
    // SNAPSHOTS
    // =========================================
    function renderSnapshots() {
      const list = $('snapshots-list');
      list.innerHTML = '';
      const s = getActiveStory();
      const snaps = s.snapshots || [];
      if (snaps.length === 0) {
        list.innerHTML = '<div class="helper-text">Пока нет сохранённых снимков.</div>';
        return;
      }
      snaps.forEach((snap, idx) => {
        const d = new Date(snap.time);
        const card = document.createElement('div');
        card.className = 'snap-card';
        card.innerHTML = `
          <div>
            <div class="font-semibold">${d.toLocaleDateString('ru-RU')} ${d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}</div>
            <div class="story-card-meta">${snap.words} слов</div>
          </div>
          <div class="story-card-actions">
            <button type="button" class="btn btn-accent btn-xs" data-snap-restore="${idx}">Восст.</button>
            <button type="button" class="mini-action del" data-snap-del="${idx}" title="Удалить снимок">✕</button>
          </div>
        `;
        card.querySelector('[data-snap-restore]').onclick = async () => {
          const ok = await openDialog({
            title: 'Восстановить снимок?',
            desc: 'Текущий текст будет заменён версией из снимка.',
            okText: 'Восстановить'
          });
          if (ok) {
            editor.innerHTML = snap.content;
            commitChange(true);
            showToast('Снимок восстановлен');
          }
        };
        card.querySelector('[data-snap-del]').onclick = () => {
          s.snapshots.splice(idx, 1);
          persistLocal();
          renderSnapshots();
          showToast('Снимок удалён');
        };
        list.appendChild(card);
      });
    }

    $('btn-save-snapshot').onclick = () => {
      const s = getActiveStory();
      s.snapshots = s.snapshots || [];
      const txt = (editor.innerText || '').trim();
      const words = txt ? txt.split(/\s+/).filter(Boolean).length : 0;
      s.snapshots.unshift({ time: Date.now(), content: editor.innerHTML, words });
      persistLocal();
      renderSnapshots();
      showToast('Снимок сохранён');
    };

    // =========================================
    // EXPORT & JSON BACKUP
    // =========================================
    function downloadBlob(name, content, mime) {
      const blob = new Blob([content], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function htmlToMarkdown(html) {
      const div = document.createElement('div');
      div.innerHTML = html;
      let md = '';
      div.childNodes.forEach((node) => {
        if (node.nodeType === 3) {
          md += node.textContent;
          return;
        }
        const tag = node.tagName;
        if (tag === 'H2') md += `\n## ${node.innerText.trim()}\n\n`;
        else if (tag === 'HR') md += '\n---\n\n';
        else {
          const line = node.innerHTML
            .replace(/<(b|strong)[^>]*>(.*?)<\/\1>/gi, '**$2**')
            .replace(/<(i|em)[^>]*>(.*?)<\/\1>/gi, '*$2*')
            .replace(/<(s|strike|del)[^>]*>(.*?)<\/\1>/gi, '~~$2~~')
            .replace(/<br\s*\/?>/gi, '\n')
            .replace(/<[^>]+>/g, '');
          const dec = document.createElement('textarea');
          dec.innerHTML = line;
          md += dec.value.trim() + '\n\n';
        }
      });
      return md.trim();
    }

    $('btn-export-txt').onclick = () => {
      const s = getActiveStory();
      downloadBlob(`${s.title || 'story'}.txt`, `${s.title}\n\n${editor.innerText || ''}`, 'text/plain;charset=utf-8');
    };

    $('btn-export-md').onclick = () => {
      const s = getActiveStory();
      downloadBlob(`${s.title || 'story'}.md`, `# ${s.title}\n\n${htmlToMarkdown(editor.innerHTML)}`, 'text/markdown;charset=utf-8');
    };

    $('btn-export-html').onclick = () => {
      const s = getActiveStory();
      const doc = `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(s.title)}</title><style>body{font-family:Georgia,serif;max-width:700px;margin:48px auto;padding:0 20px;line-height:1.85;color:#1c1e21;background:#fafafa;}h1,h2{font-family:Georgia,serif;}hr{border:none;height:2px;background:#222;margin:2em 0;}</style></head><body><h1>${escapeHtml(s.title)}</h1>${s.content}</body></html>`;
      downloadBlob(`${s.title || 'story'}.html`, doc, 'text/html;charset=utf-8');
    };

    $('btn-export-json').onclick = () => {
      commitChange(true);
      downloadBlob(
        `nocturne-ink-backup-${new Date().toISOString().slice(0, 10)}.json`,
        JSON.stringify(state, null, 2),
        'application/json;charset=utf-8'
      );
      showToast('Бэкап библиотеки скачан');
    };

    $('input-import-json').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const data = JSON.parse(reader.result);
          if (!data || !Array.isArray(data.stories) || data.stories.length === 0) {
            throw new Error('Неверный формат');
          }
          state = data;
          if (!state.stories.some((s) => s.id === state.activeId)) {
            state.activeId = state.stories[0].id;
          }
          persistLocal();
          loadActiveStoryUI();
          syncToCloudDebounced();
          showToast('Библиотека успешно импортирована');
        } catch (err) {
          showToast('Ошибка: некорректный JSON-файл');
        }
      };
      reader.readAsText(file);
      e.target.value = '';
    });

    // =========================================
    // THEMES, FOCUS MODE, DRAWERS & TABS
    // =========================================
    const savedTheme = localStorage.getItem(KEYS.THEME) || 'midnight';
    document.documentElement.setAttribute('data-theme', savedTheme);

    $('btn-theme').onclick = (e) => {
      e.stopPropagation();
      $('theme-menu').classList.toggle('hidden');
    };

    document.querySelectorAll('[data-theme-set]').forEach((btn) => {
      btn.onclick = () => {
        const t = btn.dataset.themeSet;
        document.documentElement.setAttribute('data-theme', t);
        localStorage.setItem(KEYS.THEME, t);
        $('theme-menu').classList.add('hidden');
      };
    });

    document.addEventListener('click', () => {
      $('theme-menu').classList.add('hidden');
      $('hl-menu').classList.add('hidden');
    });

    $('btn-focus').onclick = () => document.body.classList.add('focus-mode');
    $('focus-exit-btn').onclick = () => document.body.classList.remove('focus-mode');

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && document.body.classList.contains('focus-mode')) {
        document.body.classList.remove('focus-mode');
      }
    });

    const leftDrawer = $('left-drawer');
    const rightDrawer = $('right-drawer');
    const backdrop = $('backdrop');

    function closeDrawers() {
      leftDrawer.classList.add('drawer-hidden-left');
      rightDrawer.classList.add('drawer-hidden-right');
      backdrop.classList.add('hidden');
    }

    $('btn-open-left').onclick = () => {
      buildTOC();
      renderLibrary();
      leftDrawer.classList.remove('drawer-hidden-left');
      backdrop.classList.remove('hidden');
    };
    $('btn-open-right').onclick = () => {
      renderSnapshots();
      rightDrawer.classList.remove('drawer-hidden-right');
      backdrop.classList.remove('hidden');
    };
    $('btn-close-left').onclick = closeDrawers;
    $('btn-close-right').onclick = closeDrawers;
    backdrop.onclick = closeDrawers;

    function switchTabs(activeBtn, otherBtns, activeView, otherViews) {
      activeBtn.classList.add('active');
      otherBtns.forEach((b) => b.classList.remove('active'));
      activeView.classList.remove('hidden');
      otherViews.forEach((v) => v.classList.add('hidden'));
    }

    $('tab-library').onclick = () => switchTabs($('tab-library'), [$('tab-toc')], $('view-library'), [$('view-toc')]);
    $('tab-toc').onclick = () => {
      buildTOC();
      switchTabs($('tab-toc'), [$('tab-library')], $('view-toc'), [$('view-library')]);
    };
    $('tab-notes').onclick = () => switchTabs($('tab-notes'), [$('tab-snapshots'), $('tab-export')], $('view-notes'), [$('view-snapshots'), $('view-export')]);
    $('tab-snapshots').onclick = () => {
      renderSnapshots();
      switchTabs($('tab-snapshots'), [$('tab-notes'), $('tab-export')], $('view-snapshots'), [$('view-notes'), $('view-export')]);
    };
    $('tab-export').onclick = () => switchTabs($('tab-export'), [$('tab-notes'), $('tab-snapshots')], $('view-export'), [$('view-notes'), $('view-snapshots')]);

    // =========================================
    // FIREBASE CLOUD SYNC (FIRESTORE + RTDB)
    // =========================================
    function setSyncBadge(text, dotClass) {
      $('sync-label').textContent = text;
      $('sync-dot').className = `sync-dot ${dotClass}`;
    }

    function showFbStatus(text, type) {
      const box = $('fb-status-msg');
      box.textContent = text;
      box.className = `status-box ${type}`;
      box.classList.remove('hidden');
    }

    // Accepts strict JSON OR full <script> / const firebaseConfig = { ... } snippet from Firebase Console
    function parseFirebaseConfigInput(raw) {
      const text = raw.trim();
      try {
        return JSON.parse(text);
      } catch (e) {
        // Prefer the object block containing apiKey (handles pasted <script> with import { ... })
        const match = text.match(/\{[^{}]*apiKey[^{}]*\}/) || text.match(/\{[^{}]*\}/);
        if (!match) throw new Error('Не найден объект конфигурации { ... }');
        const normalized = match[0]
          .replace(/^\s*\/\/.*$/gm, '')
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/([{,]\s*)([A-Za-z0-9_]+)\s*:/g, '$1"$2":')
          .replace(/'([^']*)'/g, '"$1"')
          .replace(/,\s*}/g, '}');
        return JSON.parse(normalized);
      }
    }

    function initFirebaseFromStorage() {
      try {
        const raw = localStorage.getItem(KEYS.FB);
        if (!raw) {
          setSyncBadge('Локально (Офлайн)', 'dot-amber');
          return;
        }
        const cfg = JSON.parse(raw);
        if (!cfg.syncKey || !cfg.config || !window.firebase) {
          setSyncBadge('Локально (Офлайн)', 'dot-amber');
          return;
        }

        fbSyncKey = cfg.syncKey;
        fbMode = cfg.dbType || (cfg.config.databaseURL ? 'rtdb' : 'firestore');

        // Re-initialize app cleanly if config changed
        if (firebase.apps.length) {
          const existing = firebase.app();
          if (existing.options.projectId !== cfg.config.projectId || existing.options.databaseURL !== cfg.config.databaseURL) {
            existing.delete().then(() => finishFirebaseInit(cfg.config));
            return;
          }
        }
        finishFirebaseInit(cfg.config);
      } catch (e) {
        console.error('Firebase init error:', e);
        fbFirestore = null;
        fbRtdb = null;
        setSyncBadge('Ошибка облака', 'dot-red');
      }
    }

    function finishFirebaseInit(config) {
      try {
        if (!firebase.apps.length) {
          firebase.initializeApp(config);
        }
        if (fbMode === 'rtdb') {
          if (!config.databaseURL) {
            setSyncBadge('Нет databaseURL', 'dot-red');
            showFbStatus('Для Realtime Database в конфиге обязательно нужно поле "databaseURL".', 'err');
            return;
          }
          fbRtdb = firebase.database();
          fbFirestore = null;
        } else {
          fbFirestore = firebase.firestore();
          fbRtdb = null;
        }

        setSyncBadge(navigator.onLine ? 'Облако подключено' : 'Локально (Офлайн)', navigator.onLine ? 'dot-emerald' : 'dot-amber');
        syncWithCloud(false);
      } catch (e) {
        console.error('Firebase SDK error:', e);
        setSyncBadge('Ошибка облака', 'dot-red');
        showFbStatus(`Ошибка подключения: ${e.message}`, 'err');
      }
    }

    function syncToCloudDebounced() {
      if ((!fbFirestore && !fbRtdb) || !fbSyncKey || !navigator.onLine) return;
      clearTimeout(cloudTimer);
      cloudTimer = setTimeout(() => syncWithCloud(true), 1800);
    }

    async function syncWithCloud(pushOnly = false) {
      if ((!fbFirestore && !fbRtdb) || !fbSyncKey || !navigator.onLine) return;
      try {
        setSyncBadge('Синхронизация...', 'dot-sky');
        const localUpdated = Math.max(...state.stories.map((s) => s.updatedAt || 0), 0);
        const safeRoom = fbSyncKey.replace(/[.#$\[\]/]/g, '_');

        if (fbMode === 'rtdb' && fbRtdb) {
          const ref = fbRtdb.ref(`nocturne_rooms/${safeRoom}/library`);
          if (!pushOnly) {
            const snap = await ref.once('value');
            const remote = snap.val();
            if (remote && remote.updatedAt > localUpdated && Array.isArray(remote.stories) && remote.stories.length > 0) {
              state = { activeId: remote.activeId || remote.stories[0].id, stories: remote.stories };
              persistLocal();
              loadActiveStoryUI();
              setSyncBadge('Облако обновлено', 'dot-emerald');
              return;
            }
          }
          await ref.set({ activeId: state.activeId, stories: state.stories, updatedAt: localUpdated || Date.now() });
          setSyncBadge('Синхронизировано', 'dot-emerald');
        } else if (fbFirestore) {
          const ref = fbFirestore.collection('nocturne_rooms').doc(safeRoom).collection('data').doc('library');
          if (!pushOnly) {
            const snap = await ref.get();
            if (snap.exists) {
              const remote = snap.data();
              if (remote && remote.updatedAt > localUpdated && Array.isArray(remote.stories) && remote.stories.length > 0) {
                state = { activeId: remote.activeId || remote.stories[0].id, stories: remote.stories };
                persistLocal();
                loadActiveStoryUI();
                setSyncBadge('Облако обновлено', 'dot-emerald');
                return;
              }
            }
          }
          await ref.set({ activeId: state.activeId, stories: state.stories, updatedAt: localUpdated || Date.now() });
          setSyncBadge('Синхронизировано', 'dot-emerald');
        }
      } catch (e) {
        console.error('Sync error:', e);
        setSyncBadge('Ошибка синхронизации', 'dot-red');
        showFbStatus(`Ошибка синхронизации: ${e.message}. Проверьте, создана ли выбранная база данных и открыты ли Rules.`, 'err');
      }
    }

    window.addEventListener('online', () => {
      if (fbFirestore || fbRtdb) syncWithCloud(false);
    });
    window.addEventListener('offline', () => setSyncBadge('Локально (Офлайн)', 'dot-amber'));

    const cloudModal = $('cloud-modal-backdrop');
    const openCloudModal = () => {
      $('fb-status-msg').classList.add('hidden');
      try {
        const saved = JSON.parse(localStorage.getItem(KEYS.FB) || '{}');
        $('fb-db-type').value = saved.dbType || 'firestore';
        $('fb-sync-key').value = saved.syncKey || '';
        $('fb-config-json').value = saved.config ? JSON.stringify(saved.config, null, 2) : '';
      } catch (e) {}
      cloudModal.classList.remove('hidden');
    };

    $('btn-open-settings').onclick = openCloudModal;
    $('sync-badge').onclick = openCloudModal;
    $('btn-close-cloud').onclick = () => cloudModal.classList.add('hidden');

    $('btn-fb-save').onclick = () => {
      const dbType = $('fb-db-type').value;
      const syncKey = $('fb-sync-key').value.trim();
      const rawText = $('fb-config-json').value.trim();

      if (!syncKey || !rawText) {
        showFbStatus('Заполните ключ синхронизации и конфигурацию Firebase.', 'warn');
        return;
      }

      try {
        const config = parseFirebaseConfigInput(rawText);
        if (!config.apiKey || !config.projectId) {
          showFbStatus('В конфиге отсутствуют обязательные поля apiKey или projectId.', 'err');
          return;
        }
        if (dbType === 'rtdb' && !config.databaseURL) {
          showFbStatus('Для Realtime Database добавьте поле "databaseURL" из консоли Firebase (или переключитесь на Cloud Firestore).', 'warn');
          return;
        }
        localStorage.setItem(KEYS.FB, JSON.stringify({ dbType, syncKey, config }));
        initFirebaseFromStorage();
        showFbStatus('✅ Конфигурация сохранена. Синхронизация запущена.', 'ok');
        showToast('Облако настроено');
      } catch (e) {
        showFbStatus(`Не удалось распознать конфиг: ${e.message}`, 'err');
      }
    };

    $('btn-fb-sync-now').onclick = () => {
      if (!fbFirestore && !fbRtdb) {
        showFbStatus('Сначала сохраните настройки Firebase.', 'warn');
        return;
      }
      syncWithCloud(false);
      showToast('Синхронизация запущена');
    };

    $('btn-fb-disconnect').onclick = () => {
      localStorage.removeItem(KEYS.FB);
      fbFirestore = null;
      fbRtdb = null;
      fbSyncKey = '';
      setSyncBadge('Локально (Офлайн)', 'dot-amber');
      cloudModal.classList.add('hidden');
      showToast('Облако отключено');
    };

    // =========================================
    // WEB AUDIO API ENGINE (100% OFFLINE)
    // =========================================
    let audioCtx = null;
    const noiseLayers = {};
    let motifTimer = null;
    let activeMotif = null;
    let motifGain = null;
    let motifFilter = null;

    function initAudio() {
      if (!audioCtx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        audioCtx = new AC();
        motifFilter = audioCtx.createBiquadFilter();
        motifFilter.type = 'lowpass';
        motifFilter.frequency.value = 2400;

        motifGain = audioCtx.createGain();
        motifGain.gain.value = (+$('vol-motif').value || 45) / 100;

        motifFilter.connect(motifGain);
        motifGain.connect(audioCtx.destination);
      }
      if (audioCtx.state === 'suspended') {
        audioCtx.resume();
      }
    }

    function makeNoiseBuffer(isWhite) {
      const len = audioCtx.sampleRate * 2;
      const buf = audioCtx.createBuffer(1, len, audioCtx.sampleRate);
      const data = buf.getChannelData(0);
      if (isWhite) {
        for (let i = 0; i < len; i++) {
          data[i] = (Math.random() * 2 - 1) * 0.35;
        }
      } else {
        let last = 0;
        for (let i = 0; i < len; i++) {
          const w = Math.random() * 2 - 1;
          data[i] = (last + 0.04 * w) / 1.04;
          last = data[i];
          data[i] *= 2.2;
        }
      }
      return buf;
    }

    function setNoiseVol(key, pct) {
      $(`val-${key}`).textContent = pct + '%';
      const v = pct / 100;
      if (v <= 0) {
        if (noiseLayers[key] && audioCtx) {
          noiseLayers[key].gain.gain.setTargetAtTime(0, audioCtx.currentTime, 0.12);
        }
        return;
      }
      initAudio();
      if (!noiseLayers[key]) {
        const src = audioCtx.createBufferSource();
        src.buffer = makeNoiseBuffer(key === 'white');
        src.loop = true;

        const filter = audioCtx.createBiquadFilter();
        if (key === 'rain') {
          filter.type = 'bandpass';
          filter.frequency.value = 1150;
          filter.Q.value = 0.5;
        } else if (key === 'wind') {
          filter.type = 'bandpass';
          filter.frequency.value = 340;
          filter.Q.value = 2.5;
        } else if (key === 'fire') {
          filter.type = 'lowpass';
          filter.frequency.value = 400;
        } else {
          filter.type = 'lowpass';
          filter.frequency.value = 4500;
        }

        const g = audioCtx.createGain();
        g.gain.value = 0;
        src.connect(filter);
        filter.connect(g);
        g.connect(audioCtx.destination);
        src.start();
        noiseLayers[key] = { src, filter, gain: g };
      }
      noiseLayers[key].gain.gain.setTargetAtTime(v * 0.3, audioCtx.currentTime, 0.15);
    }

    ['white', 'rain', 'wind', 'fire'].forEach((k) => {
      $(`vol-${k}`).addEventListener('input', (e) => setNoiseVol(k, +e.target.value));
    });

    function playNote(freq, dur, type, peak) {
      if (!audioCtx || !motifFilter) return;
      const now = audioCtx.currentTime;
      const osc = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now);
      g.gain.setValueAtTime(0.0001, now);
      g.gain.exponentialRampToValueAtTime(peak, now + 0.03);
      g.gain.exponentialRampToValueAtTime(0.0001, now + dur);
      osc.connect(g);
      g.connect(motifFilter);
      osc.start(now);
      osc.stop(now + dur + 0.05);
    }

    const MOTIFS = {
      winter: { ms: 220, type: 'sawtooth', peak: 0.07, dur: 0.22, notes: [523.25, 622.25, 783.99, 622.25, 587.33, 739.99, 880, 739.99, 523.25, 622.25, 1046.5, 783.99] },
      elise: { ms: 260, type: 'triangle', peak: 0.16, dur: 0.48, notes: [659.25, 622.25, 659.25, 622.25, 659.25, 493.88, 587.33, 523.25, 440] },
      interstellar: { ms: 1200, type: 'sine', peak: 0.18, dur: 1.7, notes: [220, 261.63, 329.63, 246.94, 329.63, 392, 261.63, 329.63] },
      experience: { ms: 330, type: 'triangle', peak: 0.15, dur: 0.58, notes: [293.66, 440, 587.33, 440, 329.63, 493.88, 659.25, 493.88, 349.23, 523.25, 698.46, 523.25] },
      pool: { ms: 650, type: 'sine', peak: 0.16, dur: 1.2, notes: [392, 493.88, 587.33, 739.99, 659.25, 587.33, 493.88, 440] },
      gojo: { ms: 280, type: 'sawtooth', peak: 0.08, dur: 0.35, notes: [110, 110, 130.81, 110, 146.83, 138.59, 110, 98] }
    };

    function stopMotif() {
      clearInterval(motifTimer);
      motifTimer = null;
      activeMotif = null;
      $('btn-stop-motif').classList.add('hidden');
      document.querySelectorAll('.motif-btn').forEach((b) => {
        b.classList.remove('playing');
        b.querySelector('.motif-icon').textContent = '▶';
      });
    }

    document.querySelectorAll('.motif-btn').forEach((btn) => {
      btn.onclick = () => {
        const key = btn.dataset.motif;
        initAudio();
        if (activeMotif === key) {
          stopMotif();
          return;
        }
        stopMotif();
        activeMotif = key;
        const m = MOTIFS[key];
        let i = 0;
        const tick = () => {
          playNote(m.notes[i % m.notes.length], m.dur, m.type, m.peak);
          i++;
        };
        tick();
        motifTimer = setInterval(tick, m.ms);
        $('btn-stop-motif').classList.remove('hidden');
        btn.classList.add('playing');
        btn.querySelector('.motif-icon').textContent = '⏸';
      };
    });

    $('btn-stop-motif').onclick = stopMotif;
    $('vol-motif').addEventListener('input', (e) => {
      const v = +e.target.value;
      $('val-motif').textContent = v + '%';
      if (motifGain) motifGain.gain.value = v / 100;
    });

    const audioPanel = $('audio-panel');
    $('floating-audio-btn').onclick = () => audioPanel.classList.toggle('hidden');
    $('btn-close-audio').onclick = () => audioPanel.classList.add('hidden');

    const localAudioEl = $('local-audio-el');
    localAudioEl.volume = 0.7;

    $('local-audio-input').addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      localAudioEl.src = URL.createObjectURL(f);
      $('local-audio-name').textContent = f.name;
      $('local-audio-controls').classList.remove('hidden');
      localAudioEl.play().catch(() => {});
      $('btn-local-play').textContent = '⏸ Пауза';
    });

    $('btn-local-play').onclick = () => {
      if (localAudioEl.paused) {
        localAudioEl.play().catch(() => {});
        $('btn-local-play').textContent = '⏸ Пауза';
      } else {
        localAudioEl.pause();
        $('btn-local-play').textContent = '▶ Играть';
      }
    };

    $('local-audio-loop').onchange = (e) => {
      localAudioEl.loop = e.target.checked;
    };

    $('vol-local-audio').addEventListener('input', (e) => {
      localAudioEl.volume = (+e.target.value) / 100;
    });

    // =========================================
    // LITERARY AI TRANSLATOR (SMART CHUNKING)
    // =========================================
    let aiAbort = null;
    let aiSource = '';
    let aiFromSelection = false;
    let aiTargetRange = null;

    const AI_PRESETS = {
      gemini: [
        { id: 'gemini-3.8-flash', label: 'gemini-3.8-flash — Рекомендуется (баланс скорости и стиля)' },
        { id: 'gemini-3.5-flash-lite', label: 'gemini-3.5-flash-lite — Быстрая и лёгкая для больших текстов' },
        { id: 'gemini-helium', label: 'gemini-helium — Высокий интеллект и скорость' },
        { id: 'gemini-4-carbon', label: 'gemini-4-carbon — Флагман для сложной прозы' },
        { id: 'gemma-4-31b-it', label: 'gemma-4-31b-it — Открытая модель Gemma 4' },
        { id: 'custom', label: 'Ввести ID модели вручную…' }
      ],
      groq: [
        { id: 'openai/gpt-oss-120b', label: 'openai/gpt-oss-120b — Мощная и быстрая на Groq' },
        { id: 'qwen/qwen3.8-27b', label: 'qwen/qwen3.8-27b — Отлично переводит художественный текст' },
        { id: 'openai/gpt-oss-20b', label: 'openai/gpt-oss-20b — Сверхбыстрая лёгкая модель' },
        { id: 'custom', label: 'Ввести ID модели вручную…' }
      ]
    };

    const GROQ_ENDPOINT = 'https://api.groq.com/openai/v1/chat/completions';

    const DEFAULT_AI = {
      provider: 'gemini',
      apiKey: '',
      model: 'gemini-3.8-flash',
      baseUrl: 'https://openrouter.ai/api/v1/chat/completions',
      chunkSize: 1500
    };

    function getAiCfg() {
      try {
        return { ...DEFAULT_AI, ...JSON.parse(localStorage.getItem(KEYS.AI) || '{}') };
      } catch (e) {
        return { ...DEFAULT_AI };
      }
    }

    function setAiCfg(cfg) {
      try {
        localStorage.setItem(KEYS.AI, JSON.stringify(cfg));
      } catch (e) {}
    }

    function populateModelSelect(provider, currentModel) {
      const selWrap = $('ai-model-select-wrap');
      const sel = $('ai-model-select');
      const customWrap = $('ai-model-custom-wrap');
      const customInp = $('ai-model-custom');
      const baseWrap = $('ai-baseurl-wrap');

      baseWrap.classList.toggle('hidden', provider !== 'openai');

      if (provider === 'openai') {
        selWrap.classList.add('hidden');
        customWrap.classList.remove('hidden');
        customInp.value = currentModel || '';
        return;
      }

      selWrap.classList.remove('hidden');
      const list = AI_PRESETS[provider] || AI_PRESETS.gemini;
      sel.innerHTML = '';
      list.forEach((item) => {
        const opt = document.createElement('option');
        opt.value = item.id;
        opt.textContent = item.label;
        sel.appendChild(opt);
      });

      const found = list.some((x) => x.id === currentModel && x.id !== 'custom');
      if (found) {
        sel.value = currentModel;
        customWrap.classList.add('hidden');
        customInp.value = '';
      } else if (currentModel) {
        sel.value = 'custom';
        customWrap.classList.remove('hidden');
        customInp.value = currentModel;
      } else {
        sel.value = list[0].id;
        customWrap.classList.add('hidden');
        customInp.value = '';
      }
    }

    function readSelectedModel(provider) {
      if (provider === 'openai') return $('ai-model-custom').value.trim();
      const selVal = $('ai-model-select').value;
      if (selVal === 'custom') return $('ai-model-custom').value.trim();
      return selVal;
    }

    function smartChunk(text, maxLen) {
      const cleaned = (text || '').trim();
      if (!cleaned) return [];
      const paras = cleaned.split(/\n{2,}/);
      const out = [];
      let cur = '';
      const push = (s) => { if (s.trim()) out.push(s.trim()); };

      for (const p of paras) {
        const para = p.trim();
        if (!para) continue;
        if ((cur + (cur ? '\n\n' : '') + para).length <= maxLen) {
          cur = cur ? cur + '\n\n' + para : para;
        } else {
          if (cur) {
            push(cur);
            cur = '';
          }
          if (para.length <= maxLen) {
            cur = para;
          } else {
            const sents = para.match(/[^.!?…\n]+[.!?…\n]*/g) || [para];
            let sbuf = '';
            for (const s of sents) {
              if ((sbuf + s).length <= maxLen) {
                sbuf += s;
              } else {
                if (sbuf.trim()) push(sbuf);
                sbuf = s;
              }
            }
            if (sbuf.trim()) push(sbuf);
          }
        }
      }
      if (cur) push(cur);
      return out;
    }

    function updateAiMeta() {
      const size = parseInt($('ai-chunk-slider').value, 10) || 1500;
      const chunks = smartChunk(aiSource, size);
      $('ai-scope').textContent = aiFromSelection ? 'Выделенный фрагмент' : 'Вся история';
      $('ai-stats').textContent = `${aiSource.length} симв. · ${Math.max(1, chunks.length)} ч.`;
    }

    function openAiModal() {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && editor.contains(sel.anchorNode)) {
        aiSource = sel.toString().trim();
        aiTargetRange = sel.getRangeAt(0).cloneRange();
        aiFromSelection = true;
      } else if (savedRange && !savedRange.collapsed) {
        aiSource = savedRange.toString().trim();
        aiTargetRange = savedRange.cloneRange();
        aiFromSelection = true;
      } else {
        aiSource = (editor.innerText || '').trim();
        aiTargetRange = null;
        aiFromSelection = false;
      }

      if (!aiSource) {
        showToast('Нет текста для перевода');
        return;
      }

      const cfg = getAiCfg();
      $('ai-provider').value = cfg.provider;
      $('ai-key').value = cfg.apiKey;
      $('ai-baseurl').value = cfg.baseUrl || DEFAULT_AI.baseUrl;
      populateModelSelect(cfg.provider, cfg.model);
      $('ai-chunk-slider').value = cfg.chunkSize || 1500;
      $('ai-chunk-val').textContent = `${cfg.chunkSize || 1500} симв.`;

      updateAiMeta();
      $('ai-progress-box').classList.add('hidden');
      $('ai-result-box').classList.add('hidden');
      $('ai-test-msg').classList.add('hidden');
      $('ai-result-text').value = '';
      switchTabs($('ai-tab-main'), [$('ai-tab-api')], $('ai-panel-main'), [$('ai-panel-api')]);
      $('ai-modal-backdrop').classList.remove('hidden');
    }

    function closeAiModal() {
      if (aiAbort) {
        aiAbort.abort();
        aiAbort = null;
      }
      $('ai-modal-backdrop').classList.add('hidden');
    }

    $('btn-close-ai').onclick = closeAiModal;
    $('ai-tab-main').onclick = () => switchTabs($('ai-tab-main'), [$('ai-tab-api')], $('ai-panel-main'), [$('ai-panel-api')]);
    $('ai-tab-api').onclick = () => switchTabs($('ai-tab-api'), [$('ai-tab-main')], $('ai-panel-api'), [$('ai-panel-main')]);

    $('ai-chunk-slider').oninput = (e) => {
      const v = parseInt(e.target.value, 10);
      $('ai-chunk-val').textContent = `${v} симв.`;
      const c = getAiCfg();
      c.chunkSize = v;
      setAiCfg(c);
      updateAiMeta();
    };

    $('ai-lang').onchange = (e) => {
      $('ai-custom-lang').classList.toggle('hidden', e.target.value !== 'custom');
    };

    $('ai-provider').onchange = (e) => {
      const prov = e.target.value;
      const defaultModel = prov === 'gemini' ? 'gemini-3.8-flash' : (prov === 'groq' ? 'openai/gpt-oss-120b' : '');
      populateModelSelect(prov, defaultModel);
    };

    $('ai-model-select').onchange = (e) => {
      const isCustom = e.target.value === 'custom';
      $('ai-model-custom-wrap').classList.toggle('hidden', !isCustom);
      if (isCustom) $('ai-model-custom').focus();
    };

    $('btn-ai-key-eye').onclick = () => {
      const inp = $('ai-key');
      inp.type = inp.type === 'password' ? 'text' : 'password';
    };

    $('btn-ai-save-cfg').onclick = () => {
      const provider = $('ai-provider').value;
      const model = readSelectedModel(provider);
      if (!model) {
        showToast('Укажите ID модели');
        return;
      }
      setAiCfg({
        provider,
        apiKey: $('ai-key').value.trim(),
        model,
        baseUrl: $('ai-baseurl').value.trim() || DEFAULT_AI.baseUrl,
        chunkSize: parseInt($('ai-chunk-slider').value, 10) || 1500
      });
      showToast('Настройки API сохранены');
    };

    async function callAi(systemPrompt, userPrompt, cfg, signal, attempt = 0) {
      let res;
      if (cfg.provider === 'gemini') {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent?key=${encodeURIComponent(cfg.apiKey)}`;
        res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal,
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
            generationConfig: { temperature: 0.7 }
          })
        });
      } else {
        const endpoint = cfg.provider === 'groq' ? GROQ_ENDPOINT : cfg.baseUrl;
        res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${cfg.apiKey}`
          },
          signal,
          body: JSON.stringify({
            model: cfg.model,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: userPrompt }
            ],
            temperature: 0.7
          })
        });
      }

      if ((res.status === 429 || res.status === 503) && attempt < 4) {
        const wait = Math.min(12000, 1500 * Math.pow(2, attempt));
        await new Promise((r, rej) => {
          const t = setTimeout(r, wait);
          if (signal) {
            signal.addEventListener('abort', () => {
              clearTimeout(t);
              rej(new DOMException('Aborted', 'AbortError'));
            }, { once: true });
          }
        });
        return callAi(systemPrompt, userPrompt, cfg, signal, attempt + 1);
      }

      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status}: ${txt.slice(0, 180)}`);
      }

      const data = await res.json();
      const out = cfg.provider === 'gemini'
        ? (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts && data.candidates[0].content.parts[0] && data.candidates[0].content.parts[0].text)
        : (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content);

      if (!out) throw new Error('Пустой ответ от ИИ');
      return out.trim();
    }

    $('btn-ai-test-cfg').onclick = async () => {
      const box = $('ai-test-msg');
      const provider = $('ai-provider').value;
      const model = readSelectedModel(provider);
      const cfg = {
        provider,
        apiKey: $('ai-key').value.trim(),
        model,
        baseUrl: $('ai-baseurl').value.trim() || DEFAULT_AI.baseUrl
      };

      if (!cfg.apiKey) {
        box.textContent = '❌ Введите API-ключ перед проверкой.';
        box.className = 'status-box warn';
        box.classList.remove('hidden');
        return;
      }
      if (!cfg.model) {
        box.textContent = '❌ Укажите ID модели.';
        box.className = 'status-box warn';
        box.classList.remove('hidden');
        return;
      }

      box.textContent = '⏳ Проверка подключения к модели...';
      box.className = 'status-box';
      box.classList.remove('hidden');

      const t0 = performance.now();
      try {
        await callAi('Ответь одним словом.', 'Ответь одним словом: ОК', cfg, new AbortController().signal);
        const ms = Math.round(performance.now() - t0);
        box.textContent = `✅ Подключено! Модель (${cfg.model}) ответила за ${ms} мс`;
        box.className = 'status-box ok';
        setAiCfg({ ...getAiCfg(), ...cfg });
      } catch (e) {
        box.textContent = `❌ Ошибка: ${e.message}`;
        box.className = 'status-box err';
      }
    };

    $('btn-ai-run').onclick = async () => {
      const cfg = getAiCfg();
      if (!cfg.apiKey) {
        showToast('Сначала укажите API-ключ');
        $('ai-tab-api').click();
        return;
      }

      const selLang = $('ai-lang').value;
      const lang = selLang === 'custom' ? ($('ai-custom-lang').value.trim() || 'English') : selLang;
      const style = $('ai-style').value;
      const styles = {
        literary: 'Художественный перевод с полным сохранением эмоций, ритма, метафор и живых диалогов.',
        dark: 'Мрачный, атмосферный и глубокий литературный стиль.',
        poetic: 'Поэтический, образный и выразительный перевод.',
        literal: 'Максимально точный, буквальный перевод.'
      };

      const sysPrompt = `Ты — профессиональный литературный переводчик. Переведи текст на язык: ${lang}. Стиль: ${styles[style]}. Сохраняй абзацы. Возвращай ТОЛЬКО перевод текущего фрагмента, без комментариев и без повторения контекста.`;
      const chunks = smartChunk(aiSource, parseInt($('ai-chunk-slider').value, 10) || 1500);
      if (!chunks.length) return;

      aiAbort = new AbortController();
      $('btn-ai-run').disabled = true;
      $('btn-ai-abort').classList.remove('hidden');
      $('ai-progress-box').classList.remove('hidden');
      $('ai-result-box').classList.remove('hidden');

      const outEl = $('ai-result-text');
      outEl.value = '';

      let prevCtx = '';
      const parts = [];

      try {
        for (let i = 0; i < chunks.length; i++) {
          const pct = Math.round((i / chunks.length) * 100);
          $('ai-progress-text').textContent = `Часть ${i + 1} из ${chunks.length}...`;
          $('ai-progress-pct').textContent = pct + '%';
          $('ai-progress-fill').style.width = pct + '%';

          const userPrompt = prevCtx
            ? `[КОНТЕКСТ ПРЕДЫДУЩЕГО ПЕРЕВОДА — НЕ ПЕРЕВОДИТЬ]:\n${prevCtx}\n\n[ТЕКСТ ДЛЯ ПЕРЕВОДА]:\n${chunks[i]}`
            : chunks[i];

          const translated = await callAi(sysPrompt, userPrompt, cfg, aiAbort.signal);
          parts.push(translated);

          const sents = translated.match(/[^.!?…]+[.!?…]+/g) || [];
          prevCtx = sents.slice(-2).join(' ').trim();
          outEl.value = parts.join('\n\n');
          outEl.scrollTop = outEl.scrollHeight;
        }
        $('ai-progress-text').textContent = `Готово (${chunks.length} из ${chunks.length})`;
        $('ai-progress-pct').textContent = '100%';
        $('ai-progress-fill').style.width = '100%';
        showToast('Перевод завершён');
      } catch (e) {
        $('ai-progress-text').textContent = e.name === 'AbortError' ? 'Перевод отменён.' : `Ошибка: ${e.message}`;
      } finally {
        aiAbort = null;
        $('btn-ai-run').disabled = false;
        $('btn-ai-abort').classList.add('hidden');
      }
    };

    $('btn-ai-abort').onclick = () => {
      if (aiAbort) aiAbort.abort();
    };

    const textToHtml = (txt) => txt
      .split(/\n{2,}/)
      .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
      .join('');

    $('btn-ai-replace').onclick = () => {
      const txt = $('ai-result-text').value.trim();
      if (!txt) return;
      const html = textToHtml(txt);
      if (aiFromSelection && aiTargetRange) {
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(aiTargetRange);
        editor.focus();
        document.execCommand('insertHTML', false, html);
      } else {
        editor.innerHTML = html;
      }
      commitChange(true);
      closeAiModal();
      showToast('Текст заменён');
    };

    $('btn-ai-below').onclick = () => {
      const txt = $('ai-result-text').value.trim();
      if (!txt) return;
      editor.innerHTML += '<hr class="chapter-divider">' + textToHtml(txt);
      commitChange(true);
      closeAiModal();
      showToast('Перевод вставлен ниже');
    };

    $('btn-ai-new').onclick = () => {
      const txt = $('ai-result-text').value.trim();
      if (!txt) return;
      const cur = getActiveStory();
      const lang = $('ai-lang').value;
      const ns = {
        id: 'story-' + Date.now(),
        title: `${cur.title} (${lang === 'custom' ? 'Перевод' : lang})`,
        content: textToHtml(txt),
        notes: '',
        font: cur.font || 'font-lora',
        snapshots: [],
        updatedAt: Date.now()
      };
      state.stories.unshift(ns);
      state.activeId = ns.id;
      persistLocal();
      loadActiveStoryUI();
      closeAiModal();
      showToast('Создана новая история');
    };

    $('btn-ai-copy').onclick = async () => {
      const txt = $('ai-result-text').value;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(txt);
        } else {
          $('ai-result-text').select();
          document.execCommand('copy');
        }
        showToast('Скопировано');
      } catch (e) {
        showToast('Не удалось скопировать');
      }
    };

    // =========================================
    // INIT
    // =========================================
    loadLocal();
    loadActiveStoryUI();
    initFirebaseFromStorage();
  });
})();
