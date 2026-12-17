import type { Theme } from '@earendil-works/pi-coding-agent';
import { KeybindingsManager, TUI_KEYBINDINGS, type Component, type TUI } from '@earendil-works/pi-tui';

export const dialogTui = { terminal: { rows: 80 }, requestRender() {} } as unknown as TUI;
export const dialogTheme = { fg: (_: string, value: string) => value, bg: (_: string, value: string) => value } as unknown as Theme;
export const dialogKeys = new KeybindingsManager(TUI_KEYBINDINGS);

export function mockDialog(
  decide: (title: string, detail: string, summary: string) => boolean | Promise<boolean> = () => true,
  show: (title: string, body: string) => void = () => {},
) {
  return (factory: (tui: TUI, theme: Theme, kb: KeybindingsManager, done: (accepted: boolean) => void) => Component,
    options: { blocked: { kind: string; message: string } }) => new Promise<boolean>((resolve, reject) => {
    const component = factory(dialogTui, dialogTheme, dialogKeys, resolve);
    const rendered = () => component.render(160).join('\n');
    const { message, kind } = options.blocked;
    if (kind !== 'permission') { show(message, rendered()); component.handleInput!('\x1b'); return; }
    const summary = rendered();
    component.handleInput!('\x1b[B'); component.handleInput!('\r');
    const detail = rendered();
    component.handleInput!('\x1b'); rendered();
    Promise.resolve().then(() => decide(message, detail, summary)).then(accepted => {
      if (accepted) { component.handleInput!('\x1b[B'); component.handleInput!('\x1b[B'); }
      component.handleInput!('\r');
    }, reject);
  });
}
