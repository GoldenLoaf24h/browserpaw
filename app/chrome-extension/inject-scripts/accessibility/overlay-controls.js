import { escapeCssToken } from './dom-selection.js';
import { getOrAssignElementRef } from './element-refs.js';

export function createOverlayHandlers() {
  let activePickerCancel = null;

  return {
    overlay(request, sendResponse) {
      try {
        const cmd = request.cmd || 'init';
        let root = document.getElementById('__rr_overlay_root');
        if (!root) {
          root = document.createElement('div');
          root.id = '__rr_overlay_root';
          Object.assign(root.style, {
            position: 'fixed',
            right: '8px',
            bottom: '8px',
            zIndex: 2_147_483_647,
            maxWidth: '40vw',
            maxHeight: '40vh',
            overflow: 'auto',
            background: 'rgba(0,0,0,0.6)',
            color: '#fff',
            fontFamily:
              'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
            fontSize: '12px',
            padding: '8px',
            borderRadius: '6px',
            boxShadow: '0 2px 8px rgba(0,0,0,0.3)',
          });
          const title = document.createElement('div');
          title.textContent = 'Record-Replay Execution Log';
          Object.assign(title.style, { fontWeight: 'bold', marginBottom: '6px' });
          const body = document.createElement('div');
          body.id = '__rr_overlay_body';
          root.appendChild(title);
          root.appendChild(body);
          document.documentElement.appendChild(root);
        }
        const body = document.getElementById('__rr_overlay_body');
        if (cmd === 'append' && body) {
          const line = document.createElement('div');
          line.textContent = String(request.text || '');
          body.appendChild(line);
          body.scrollTop = body.scrollHeight;
        }
        if (cmd === 'done' && root) {
          root.style.opacity = '0.5';
        }
        sendResponse({ success: true });
        return false;
      } catch (e) {
        sendResponse({ success: false, error: String(e && e.message ? e.message : e) });
        return false;
      }
    },
    startPicker(request, sendResponse) {
      let responded = false;
      const respondOnce = (payload) => {
        if (responded) return;
        responded = true;
        try {
          sendResponse(payload);
        } catch {}
      };
      try {
        if (typeof activePickerCancel === 'function') {
          try {
            activePickerCancel('preempted');
          } catch {}
          activePickerCancel = null;
        }
        // state
        const state = { active: true };
        const hostId = '__rr_picker_host__';
        let host = document.getElementById(hostId);
        if (host) host.remove();
        host = document.createElement('div');
        host.id = hostId;
        Object.assign(host.style, {
          position: 'fixed',
          inset: '0',
          zIndex: 2147483646,
          cursor: 'crosshair',
          background: 'rgba(0,0,0,0.0)',
        });
        const box = document.createElement('div');
        Object.assign(box.style, {
          position: 'fixed',
          border: '2px solid #3b82f6',
          background: 'rgba(59,130,246,0.15)',
          pointerEvents: 'none',
        });
        const tip = document.createElement('div');
        tip.textContent = 'Click to select element (Esc to cancel)';
        Object.assign(tip.style, {
          position: 'fixed',
          top: '10px',
          left: '10px',
          background: 'rgba(0,0,0,0.7)',
          color: '#fff',
          padding: '6px 10px',
          borderRadius: '6px',
          fontSize: '12px',
          fontFamily: 'system-ui,-apple-system,Segoe UI,Roboto,Arial',
        });
        host.appendChild(box);
        host.appendChild(tip);
        document.documentElement.appendChild(host);

        const cleanup = () => {
          try {
            host.remove();
          } catch {}
          try {
            document.removeEventListener('mousemove', onMove, true);
          } catch {}
          try {
            document.removeEventListener('click', onClick, true);
          } catch {}
          try {
            document.removeEventListener('keydown', onKey, true);
          } catch {}
          state.active = false;
          if (activePickerCancel === cancelPicker) {
            activePickerCancel = null;
          }
        };

        const cancelPicker = (reason) => {
          cleanup();
          respondOnce({ success: false, cancelled: true, reason });
        };

        const onMove = (e) => {
          if (!state.active) return;
          const el = e.target instanceof Element ? e.target : null;
          if (!el) return;
          try {
            const r = el.getBoundingClientRect();
            Object.assign(box.style, {
              left: `${Math.round(r.left)}px`,
              top: `${Math.round(r.top)}px`,
              width: `${Math.round(Math.max(0, r.width))}px`,
              height: `${Math.round(Math.max(0, r.height))}px`,
              display: r.width > 0 && r.height > 0 ? 'block' : 'none',
            });
          } catch {}
        };
        const uniqueClassSelector = (node) => {
          try {
            const classes = Array.from(node.classList || []).filter(
              (c) => c && /^[a-zA-Z0-9_-]+$/.test(c),
            );
            for (const cls of classes) {
              const sel = `.${escapeCssToken(cls)}`;
              if (document.querySelectorAll(sel).length === 1) return sel;
            }
            const tag = node.tagName ? node.tagName.toLowerCase() : '';
            for (const cls of classes) {
              const sel = `${tag}.${escapeCssToken(cls)}`;
              if (document.querySelectorAll(sel).length === 1) return sel;
            }
            for (let i = 0; i < Math.min(classes.length, 3); i++) {
              for (let j = i + 1; j < Math.min(classes.length, 3); j++) {
                const sel = `.${escapeCssToken(classes[i])}.${escapeCssToken(classes[j])}`;
                if (document.querySelectorAll(sel).length === 1) return sel;
              }
            }
          } catch {}
          return '';
        };
        const computeCandidates = (el) => {
          const cands = [];
          // css by id / class / short path
          if (el.id) {
            const idSel = `#${escapeCssToken(el.id)}`;
            if (document.querySelectorAll(idSel).length === 1)
              cands.push({ type: 'css', value: idSel });
          }
          const classSel = uniqueClassSelector(el);
          if (classSel) cands.push({ type: 'css', value: classSel });
          // data-* and name
          for (const attr of ['data-testid', 'data-cy', 'name']) {
            const val = el.getAttribute(attr);
            if (val) {
              const s = `[${attr}="${escapeCssToken(val)}"]`;
              if (document.querySelectorAll(s).length === 1) cands.push({ type: 'attr', value: s });
            }
          }
          // aria
          const aria = el.getAttribute && el.getAttribute('aria-label');
          if (aria) cands.push({ type: 'aria', value: `textbox[name=${aria}]` });
          // text for clickable
          const tag = (el.tagName || '').toLowerCase();
          if (['button', 'a', 'summary'].includes(tag)) {
            const text = (el.textContent || '').trim();
            if (text) cands.push({ type: 'text', value: text.substring(0, 64) });
          }
          // fallback path selector
          const gen = (node) => {
            if (!(node instanceof Element)) return '';
            let path = '';
            let current = node;
            while (
              current &&
              current.nodeType === Node.ELEMENT_NODE &&
              current.tagName !== 'BODY'
            ) {
              let sel = current.tagName.toLowerCase();
              const parent = current.parentElement;
              if (parent) {
                const siblings = Array.from(parent.children).filter(
                  (child) => child.tagName === current.tagName,
                );
                if (siblings.length > 1) {
                  const index = siblings.indexOf(current) + 1;
                  sel += `:nth-of-type(${index})`;
                }
              }
              path = path ? `${sel} > ${path}` : sel;
              current = parent;
            }
            return path ? `body > ${path}` : 'body';
          };
          const pathSel = gen(el);
          if (pathSel) cands.push({ type: 'css', value: pathSel });
          return cands;
        };
        const onClick = (e) => {
          if (!state.active) return;
          e.preventDefault();
          e.stopPropagation();
          const el = e.target instanceof Element ? e.target : null;
          if (!el) {
            cleanup();
            respondOnce({ success: false, error: 'no element' });
            return;
          }
          // create ref
          let refId = null;
          try {
            refId = getOrAssignElementRef(el);
          } catch {}
          const cands = computeCandidates(el);
          cleanup();
          respondOnce({ success: true, ref: refId, candidates: cands });
        };
        const onKey = (e) => {
          if (e.key === 'Escape') {
            cleanup();
            respondOnce({ success: false, cancelled: true });
          }
        };
        activePickerCancel = cancelPicker;
        document.addEventListener('mousemove', onMove, true);
        document.addEventListener('click', onClick, true);
        document.addEventListener('keydown', onKey, true);
        return true; // async
      } catch (e) {
        respondOnce({ success: false, error: String(e && e.message ? e.message : e) });
        return false;
      }
    },
    stopPicker(request, sendResponse) {
      try {
        if (typeof activePickerCancel === 'function') {
          try {
            activePickerCancel('stopped');
          } catch {}
          activePickerCancel = null;
        }
        const host = document.getElementById('__rr_picker_host__');
        if (host) host.remove();
        sendResponse({ success: true });
        return false;
      } catch (e) {
        sendResponse({ success: false, error: String(e && e.message ? e.message : e) });
        return false;
      }
    },
  };
}

export function collectVariables(request, sendResponse) {
  try {
    let vars = Array.isArray(request.variables) ? request.variables : [];
    if ((!vars || vars.length === 0) && request.payload) {
      try {
        const p = JSON.parse(String(request.payload || '{}'));
        if (Array.isArray(p.variables)) vars = p.variables;
      } catch {}
    }
    const useOverlay = request.useOverlay !== false; // default true
    const values = {};
    if (!useOverlay) {
      for (const v of vars) {
        const key = String(v && v.key ? v.key : '');
        if (!key) continue;
        const label = v.label || key;
        const def = v.default || '';
        const promptText = `Please enter parameter ${label} (${key})`;
        let val = window.prompt(promptText, def);
        if (typeof val !== 'string') val = def;
        values[key] = val;
      }
      sendResponse({ success: true, values });
      return false;
    }
    // Build overlay form
    const hostId = '__rr_var_overlay__';
    let host = document.getElementById(hostId);
    if (host) host.remove();
    host = document.createElement('div');
    host.id = hostId;
    Object.assign(host.style, {
      position: 'fixed',
      inset: '0',
      background: 'rgba(0,0,0,0.35)',
      zIndex: 2147483646,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
    });
    const panel = document.createElement('div');
    Object.assign(panel.style, {
      background: '#fff',
      borderRadius: '8px',
      width: 'min(520px, 96vw)',
      maxHeight: '80vh',
      overflow: 'auto',
      boxShadow: '0 8px 24px rgba(0,0,0,0.2)',
      padding: '16px',
      fontFamily: 'system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif',
    });
    const title = document.createElement('div');
    title.textContent = 'Please enter replay parameters';
    Object.assign(title.style, { fontSize: '16px', fontWeight: '600', marginBottom: '12px' });
    const form = document.createElement('form');
    for (const v of vars) {
      const row = document.createElement('div');
      Object.assign(row.style, { marginBottom: '10px' });
      const label = document.createElement('label');
      label.textContent = `${v.label || v.key}${v.sensitive ? ' (sensitive)' : ''}`;
      Object.assign(label.style, {
        display: 'block',
        marginBottom: '6px',
        fontWeight: '500',
      });
      const input = document.createElement('input');
      input.type = v.sensitive ? 'password' : 'text';
      input.name = String(v.key);
      input.value = String(v.default || '');
      Object.assign(input.style, {
        width: '100%',
        boxSizing: 'border-box',
        padding: '8px 10px',
        border: '1px solid #d0d7de',
        borderRadius: '6px',
        outline: 'none',
      });
      row.appendChild(label);
      row.appendChild(input);
      form.appendChild(row);
    }
    const actions = document.createElement('div');
    Object.assign(actions.style, { display: 'flex', gap: '8px', marginTop: '12px' });
    const ok = document.createElement('button');
    ok.type = 'submit';
    ok.textContent = 'OK';
    Object.assign(ok.style, {
      background: '#0969da',
      color: '#fff',
      border: 'none',
      padding: '8px 16px',
      borderRadius: '6px',
      cursor: 'pointer',
    });
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = 'Cancel';
    Object.assign(cancel.style, {
      background: '#f3f4f6',
      color: '#111',
      border: '1px solid #d0d7de',
      padding: '8px 16px',
      borderRadius: '6px',
      cursor: 'pointer',
    });
    actions.appendChild(ok);
    actions.appendChild(cancel);
    panel.appendChild(title);
    panel.appendChild(form);
    panel.appendChild(actions);
    host.appendChild(panel);
    document.documentElement.appendChild(host);

    const cleanup = () => {
      try {
        host.remove();
      } catch {}
    };
    cancel.onclick = () => {
      cleanup();
      sendResponse({ success: false, cancelled: true });
    };
    form.onsubmit = (e) => {
      e.preventDefault();
      for (const v of vars) {
        const el = form.querySelector(`input[name="${escapeCssToken(String(v.key))}"]`);
        if (el) values[v.key] = /** @type {HTMLInputElement} */ (el).value;
      }
      cleanup();
      sendResponse({ success: true, values });
    };
    return true; // async
  } catch (e) {
    sendResponse({ success: false, error: String(e && e.message ? e.message : e) });
    return false;
  }
}
