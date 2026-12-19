import { createRequire } from "module";

if (typeof window === "undefined") {
  const nodeReq = createRequire(import.meta.url);
  (globalThis as unknown as { window: { require: typeof nodeReq } }).window = Object.assign(
    globalThis,
    { require: nodeReq }
  );
}

export const requestUrl = async (_req?: unknown) => ({
  status: 200,
  headers: {} as Record<string, string>,
  text: "{}",
  json: {} as any,
  arrayBuffer: new ArrayBuffer(0),
});
export const Platform = { isDesktopApp: true };
export class TAbstractFile {
  path = "";
  name = "";
}
export class TFile extends TAbstractFile {}
export class TFolder extends TAbstractFile {}
export class FileSystemAdapter {
  constructor(private basePath = "") {}
  getBasePath(): string {
    return this.basePath;
  }
}
export const mockNotices: string[] = [];
export class Notice {
  constructor(public message: string, public timeout?: number) {
    mockNotices.push(message);
  }
}
export class Plugin {
  app: any;
  manifest: any;
  constructor(app?: any, manifest?: any) {
    this.app = app;
    this.manifest = manifest ?? { id: "omnisync", dir: ".obsidian/plugins/omnisync" };
  }
  addStatusBarItem() {
    return {
      text: "",
      setText(t: string) {
        this.text = t;
      },
    };
  }
  addRibbonIcon() {}
  addCommand() {}
  addSettingTab() {}
  async loadData(): Promise<any> {
    return null;
  }
  async saveData(): Promise<void> {}
}
export class TextComponent {
  inputEl: any = {
    type: "text",
    value: "",
    listeners: {} as Record<string, Array<() => void>>,
    addEventListener(ev: string, fn: () => void) {
      this.listeners[ev] = this.listeners[ev] || [];
      this.listeners[ev].push(fn);
    },
    trigger(ev: string) {
      for (const fn of this.listeners[ev] || []) fn();
    },
  };
  onChangeFn?: (val: string) => any;
  setPlaceholder() {
    return this;
  }
  setValue(v: string) {
    this.inputEl.value = v;
    return this;
  }
  onChange(fn: (val: string) => any) {
    this.onChangeFn = fn;
    return this;
  }
}
export class PluginSettingTab {
  containerEl: any;
  settingsCreated: Setting[] = [];
  constructor(public app: any, public plugin: any) {
    const tab = this;
    this.containerEl = {
      children: [] as any[],
      empty() {
        this.children = [];
        tab.settingsCreated = [];
      },
      createEl(tag: string, opts?: any) {
        const el = { tag, ...opts };
        this.children.push(el);
        return el;
      },
    };
    (globalThis as any).__omnisyncLastTab = this;
  }
}
export class Setting {
  name = "";
  desc = "";
  buttons: Array<{ text: string; disabled?: boolean; onClick?: () => any }> = [];
  texts: TextComponent[] = [];
  toggles: Array<{ value: boolean; onChange?: (v: boolean) => any }> = [];
  dropdowns: Array<{ value: string; onChange?: (v: string) => any }> = [];
  constructor() {
    const tab = (globalThis as any).__omnisyncLastTab as PluginSettingTab | undefined;
    if (tab) tab.settingsCreated.push(this);
  }
  setName(n: string) {
    this.name = n;
    return this;
  }
  setDesc(d: string) {
    this.desc = d;
    return this;
  }
  setHeading() {
    return this;
  }
  addButton(cb: (btn: any) => any) {
    const b: any = {
      text: "",
      setButtonText(t: string) {
        this.text = t;
        return this;
      },
      setCta() {
        return this;
      },
      setWarning() {
        return this;
      },
      setDisabled(d: boolean) {
        this.disabled = d;
        return this;
      },
      onClick(fn: () => any) {
        this.onClick = fn;
        return this;
      },
    };
    cb(b);
    this.buttons.push(b);
    return this;
  }
  addText(cb: (t: TextComponent) => any) {
    const t = new TextComponent();
    cb(t);
    this.texts.push(t);
    return this;
  }
  addToggle(cb: (tg: any) => any) {
    const tg: any = {
      value: false,
      setValue(v: boolean) {
        this.value = v;
        return this;
      },
      onChange(fn: (v: boolean) => any) {
        this.onChange = fn;
        return this;
      },
    };
    cb(tg);
    this.toggles.push(tg);
    return this;
  }
  addDropdown(cb: (dd: any) => any) {
    const dd: any = {
      value: "",
      addOption() {
        return this;
      },
      setValue(v: string) {
        this.value = v;
        return this;
      },
      onChange(fn: (v: string) => any) {
        this.onChange = fn;
        return this;
      },
    };
    cb(dd);
    this.dropdowns.push(dd);
    return this;
  }
  addTextArea(cb: (area: TextComponent) => any) {
    const a = new TextComponent();
    cb(a);
    this.texts.push(a);
    return this;
  }
}
export class Modal {
  contentEl: any = {
    empty() {},
    createEl() {
      return { setText() {} };
    },
    createDiv() {
      return {
        createEl() {},
        createDiv() {
          return { createSpan() {} };
        },
        setText() {},
        appendChild() {},
      };
    },
  };
  constructor(public app: any) {}
  open() {}
  close() {}
}
export class App {}
