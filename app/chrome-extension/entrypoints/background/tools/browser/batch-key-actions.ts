import type { BatchActionItem } from 'chrome-mcp-shared';
import { throwIfAborted } from '@/utils/action-abort';
import { cdpSessionManager } from '@/utils/cdp-session-manager';
import { isCdpOutcomeUncertainError, raceCdp as raceCdpBatch } from '@/utils/race-cdp';
import { setAgentCursorNote } from './agent-cursor';

const KEY_ALIASES: Record<string, { key: string; code?: string; text?: string }> = {
  enter: { key: 'Enter', code: 'Enter' },
  return: { key: 'Enter', code: 'Enter' },
  backspace: { key: 'Backspace', code: 'Backspace' },
  delete: { key: 'Delete', code: 'Delete' },
  tab: { key: 'Tab', code: 'Tab' },
  escape: { key: 'Escape', code: 'Escape' },
  esc: { key: 'Escape', code: 'Escape' },
  space: { key: ' ', code: 'Space', text: ' ' },
  pageup: { key: 'PageUp', code: 'PageUp' },
  pagedown: { key: 'PageDown', code: 'PageDown' },
  home: { key: 'Home', code: 'Home' },
  end: { key: 'End', code: 'End' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp' },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown' },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft' },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight' },
};

function resolveKey(token: string): { key: string; code?: string; text?: string } {
  const t = (token || '').toLowerCase();
  if (KEY_ALIASES[t]) return KEY_ALIASES[t];
  if (/^f([1-9]|1[0-2])$/.test(t)) {
    return { key: t.toUpperCase(), code: t.toUpperCase() };
  }
  if (token.length === 1) {
    const upper = token.toUpperCase();
    return { key: token, code: `Key${upper}`, text: token };
  }
  return { key: token, code: token };
}

const KEY_VK_CODES: Record<string, number> = {
  Enter: 13,
  Backspace: 8,
  Delete: 46,
  Tab: 9,
  Escape: 27,
  ' ': 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Shift: 16,
  Control: 17,
  Alt: 18,
  Meta: 91,
};

function virtualKeyCode(key: string, code?: string): number | undefined {
  if (key in KEY_VK_CODES) return KEY_VK_CODES[key];
  if (/^F([1-9]|1[0-2])$/.test(key)) return 112 + Number(key.slice(1)) - 1;
  if (/^Key[A-Z]$/.test(code || '')) return 65 + (code as string).charCodeAt(3) - 65;
  if (/^Digit[0-9]$/.test(code || '')) return 48 + Number((code as string).slice(5));
  return undefined;
}

interface ModifierDef {
  key: string;
  code: string;
  vk: number;
  mask: number;
}

const MODIFIER_DEFS: Record<string, ModifierDef> = {
  Control: { key: 'Control', code: 'ControlLeft', vk: 17, mask: 2 },
  Meta: { key: 'Meta', code: 'MetaLeft', vk: 91, mask: 4 },
  Alt: { key: 'Alt', code: 'AltLeft', vk: 18, mask: 1 },
  Shift: { key: 'Shift', code: 'ShiftLeft', vk: 16, mask: 8 },
};

const MODIFIER_TOKENS: Record<string, 'Control' | 'Meta' | 'Alt' | 'Shift'> = {
  ctrl: 'Control',
  control: 'Control',
  meta: 'Meta',
  cmd: 'Meta',
  command: 'Meta',
  win: 'Meta',
  windows: 'Meta',
  alt: 'Alt',
  option: 'Alt',
  shift: 'Shift',
};

function parseKeyCombo(rawKey: string): {
  keyDef: { key: string; code?: string; text?: string };
  modifierDefs: ModifierDef[];
  modifiersMask: number;
} {
  const parts = (rawKey || '')
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);
  const modifierDefs: ModifierDef[] = [];
  let modifiersMask = 0;
  let mainToken = rawKey || '';
  if (parts.length > 1) {
    mainToken = parts[parts.length - 1];
    for (let i = 0; i < parts.length - 1; i++) {
      const modName = MODIFIER_TOKENS[parts[i].toLowerCase()];
      if (!modName) throw new Error('Unsupported key combo part: ' + parts[i]);
      modifierDefs.push(MODIFIER_DEFS[modName]);
      modifiersMask |= MODIFIER_DEFS[modName].mask;
    }
  }
  return { keyDef: resolveKey(mainToken), modifierDefs, modifiersMask };
}

export async function pressBatchKey(tabId: number, item: BatchActionItem, signal?: AbortSignal) {
  const keyNote =
    (item as any).note || (item as any).actionNote || `Pressing ${item.key || 'Enter'}`;
  await setAgentCursorNote(tabId, keyNote);
  const { keyDef, modifierDefs, modifiersMask } = parseKeyCombo(item.key || 'Enter');
  const vk = virtualKeyCode(keyDef.key, keyDef.code);
  throwIfAborted(signal, 'before click action');
  await cdpSessionManager.withSession(tabId, 'batch-actions', async () => {
    if (!modifierDefs.length && keyDef.text && keyDef.text.length === 1) {
      try {
        await raceCdpBatch(tabId, 'Input.insertText', { text: keyDef.text });
      } catch (insertErr) {
        // Uncertain delivery may already have inserted the text; never
        // issue the key event fallback in that case or it doubles.
        if (isCdpOutcomeUncertainError(insertErr)) {
          throw insertErr;
        }
        await raceCdpBatch(tabId, 'Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: keyDef.key,
          code: keyDef.code,
          text: keyDef.text,
          windowsVirtualKeyCode: vk,
        });
        await raceCdpBatch(tabId, 'Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: keyDef.key,
          code: keyDef.code,
          windowsVirtualKeyCode: vk,
        });
      }
    } else if (!modifierDefs.length) {
      // keyDown (not rawKeyDown) so browser default actions fire:
      // Tab focus traversal, Enter button activation, Escape dialog
      // dismissal all rely on the keydown default behavior. Enter
      // additionally needs text='\r' to generate the keypress that
      // triggers activation (matches Puppeteer semantics).
      await raceCdpBatch(tabId, 'Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: keyDef.key,
        code: keyDef.code,
        text: keyDef.key === 'Enter' ? '\r' : undefined,
        windowsVirtualKeyCode: vk,
      });
      await raceCdpBatch(tabId, 'Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: keyDef.key,
        code: keyDef.code,
        windowsVirtualKeyCode: vk,
      });
    } else {
      const pressedModifiers: ModifierDef[] = [];
      let heldMask = 0;
      let mainKeyDownAttempted = false;
      try {
        for (const mod of modifierDefs) {
          pressedModifiers.push(mod);
          heldMask |= mod.mask;
          await raceCdpBatch(tabId, 'Input.dispatchKeyEvent', {
            type: 'rawKeyDown',
            key: mod.key,
            code: mod.code,
            windowsVirtualKeyCode: mod.vk,
            modifiers: heldMask,
          });
        }
        mainKeyDownAttempted = true;
        await raceCdpBatch(tabId, 'Input.dispatchKeyEvent', {
          type: 'rawKeyDown',
          key: keyDef.key,
          code: keyDef.code,
          windowsVirtualKeyCode: vk,
          modifiers: modifiersMask,
        });
        await raceCdpBatch(tabId, 'Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: keyDef.key,
          code: keyDef.code,
          windowsVirtualKeyCode: vk,
          modifiers: modifiersMask,
        });
        mainKeyDownAttempted = false;
      } finally {
        if (mainKeyDownAttempted) {
          try {
            await raceCdpBatch(tabId, 'Input.dispatchKeyEvent', {
              type: 'keyUp',
              key: keyDef.key,
              code: keyDef.code,
              windowsVirtualKeyCode: vk,
              modifiers: modifiersMask,
            });
          } catch (keyUpErr) {
            console.warn(
              `Failed to release batch key ${keyDef.key} after dispatch failure:`,
              keyUpErr,
            );
          }
        }
        for (let i = pressedModifiers.length - 1; i >= 0; i--) {
          const mod = pressedModifiers[i];
          try {
            await raceCdpBatch(tabId, 'Input.dispatchKeyEvent', {
              type: 'keyUp',
              key: mod.key,
              code: mod.code,
              windowsVirtualKeyCode: mod.vk,
              modifiers: heldMask,
            });
          } catch (releaseErr) {
            console.warn(
              `Failed to release batch modifier ${mod.key} after dispatch failure:`,
              releaseErr,
            );
          } finally {
            heldMask &= ~mod.mask;
          }
        }
      }
    }
  });
  return { pressedKey: keyDef.key, modifiers: modifiersMask };
}
