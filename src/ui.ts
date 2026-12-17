import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { formatTokens } from "./io.ts";
import { searchModels, type IndexedModel, type ModelIndex } from "./search.ts";
import type { MenuItem } from "./types.ts";

type Theme = {
  fg(name: string, text: string): string;
  bold(text: string): string;
};

type Done<T> = (value: T) => void;

interface OverlayContext {
  ui: {
    custom<T>(
      factory: (tui: any, theme: Theme, keybindings: any, done: Done<T>) => { render(width: number): string[]; handleInput(data: string): void; invalidate?(): void },
      options?: { overlay?: boolean; blocked?: { kind: "question"; message: string } },
    ): Promise<T>;
  };
}

function padToWidth(text: string, width: number): string {
  const clipped = visibleWidth(text) > width ? truncateToWidth(text, width) : text;
  return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

export function boxLines(theme: Theme, width: number, title: string, body: string[], footer?: string): string[] {
  const safeWidth = Math.max(12, width);
  const innerWidth = safeWidth - 2;
  const border = (text: string): string => theme.fg("border", text);
  const lines: string[] = [];
  lines.push(border(`╭${"─".repeat(innerWidth)}╮`));

  const titleText = truncateToWidth(title, Math.max(4, innerWidth - 4));
  const titlePad = Math.max(1, Math.floor((innerWidth - visibleWidth(titleText)) / 2));
  lines.push(
    border("│") +
      padToWidth(" ".repeat(titlePad) + theme.bold(theme.fg("accent", titleText)), innerWidth) +
      border("│"),
  );
  lines.push(border(`├${"─".repeat(innerWidth)}┤`));
  lines.push(border("│") + padToWidth("", innerWidth) + border("│"));

  for (const row of body) {
    const content = row ? `  ${row}` : "";
    lines.push(border("│") + padToWidth(content, innerWidth) + border("│"));
  }

  lines.push(border("│") + padToWidth("", innerWidth) + border("│"));
  if (footer) {
    const footerWidth = Math.max(12, innerWidth - 4);
    const footerLines = wrapFooter(footer, footerWidth);
    for (const footerLine of footerLines) {
      const centeredPadding = Math.max(1, Math.floor((innerWidth - visibleWidth(footerLine)) / 2));
      lines.push(
        border("│") +
          padToWidth(" ".repeat(centeredPadding) + theme.fg("dim", footerLine), innerWidth) +
          border("│"),
      );
    }
  }
  lines.push(border(`╰${"─".repeat(innerWidth)}╯`));
  return lines;
}

function wrapFooter(text: string, width: number): string[] {
  if (visibleWidth(text) <= width) return [text];
  const parts = text.split(" | ");
  const lines: string[] = [];
  let current = "";
  for (const part of parts) {
    const candidate = current ? `${current} | ${part}` : part;
    if (visibleWidth(candidate) <= width) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      current = part;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function sanitizeInputChunk(chunk: string, pending: { value: string }): string {
  const source = pending.value + chunk;
  pending.value = "";
  let output = "";
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    const code = char.charCodeAt(0);
    if (char === "\x1b") {
      if (index + 1 >= source.length) {
        pending.value = source.slice(index);
        break;
      }
      const next = source[index + 1];
      if (next === "[") {
        let cursor = index + 2;
        while (cursor < source.length) {
          const byte = source.charCodeAt(cursor);
          if (byte >= 0x40 && byte <= 0x7e) break;
          cursor++;
        }
        if (cursor >= source.length) {
          pending.value = source.slice(index);
          break;
        }
        index = cursor;
        continue;
      }
      if (next === "]") {
        let cursor = index + 2;
        let closed = false;
        while (cursor < source.length) {
          if (source[cursor] === "\x07") {
            closed = true;
            break;
          }
          if (source[cursor] === "\x1b" && source[cursor + 1] === "\\") {
            cursor++;
            closed = true;
            break;
          }
          cursor++;
        }
        if (!closed) {
          pending.value = source.slice(index);
          break;
        }
        index = cursor;
        continue;
      }
      if (next === "P" || next === "^" || next === "_") {
        let cursor = index + 2;
        let closed = false;
        while (cursor < source.length) {
          if (source[cursor] === "\x1b" && source[cursor + 1] === "\\") {
            cursor++;
            closed = true;
            break;
          }
          cursor++;
        }
        if (!closed) {
          pending.value = source.slice(index);
          break;
        }
        index = cursor;
        continue;
      }
      index++;
      continue;
    }
    if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f)) continue;
    output += char;
  }
  return output.replace(/^\[?200~/, "").replace(/\[?201~$/, "");
}

function isEnter(data: string): boolean {
  return matchesKey(data, "return") || matchesKey(data, "enter");
}

function overlay<T>(
  ctx: OverlayContext,
  title: string,
  renderComponent: (tui: any, theme: Theme, done: Done<T | undefined>) => { render(width: number): string[]; handleInput(data: string): void },
) {
  return ctx.ui.custom<T | undefined>(
    (tui, theme, _keybindings, done) => {
      const component = renderComponent(tui, theme, done);
      return {
        render: component.render,
        handleInput: component.handleInput,
        invalidate: () => component.invalidate?.(),
      };
    },
    {
      overlay: true,
      blocked: { kind: "question", message: title },
    },
  );
}

export async function showInput(
  ctx: OverlayContext,
  title: string,
  options: {
    hint?: string;
    value?: string;
    mask?: boolean;
    width?: number;
  } = {},
): Promise<string | undefined> {
  return overlay<string>(ctx, title, (tui, theme, done) => {
    let text = options.value ?? "";
    let cursor = text.length;
    let viewStart = 0;
    const pending = { value: "" };
    const mask = options.mask ?? false;
    const maxLength = 4096;

    const visibleText = (value: string): string => (mask ? "•".repeat(value.length) : value);

    const insert = (chunk: string): void => {
      const clean = sanitizeInputChunk(chunk, pending);
      if (!clean) return;
      const remaining = maxLength - text.length;
      if (remaining <= 0) return;
      const clipped = clean.length > remaining ? clean.slice(0, remaining) : clean;
      text = text.slice(0, cursor) + clipped + text.slice(cursor);
      cursor += clipped.length;
      tui.requestRender();
    };

    const deleteWord = (): void => {
      if (cursor <= 0) return;
      let start = cursor;
      while (start > 0 && /\s/.test(text[start - 1])) start--;
      while (start > 0 && !/\s/.test(text[start - 1])) start--;
      text = text.slice(0, start) + text.slice(cursor);
      cursor = start;
      tui.requestRender();
    };

    const handleInput = (data: string): void => {
      if (matchesKey(data, "escape")) {
        done(undefined);
        return;
      }
      if (isEnter(data)) {
        done(text.trim());
        return;
      }
      if (matchesKey(data, "home") || matchesKey(data, "ctrl+a")) {
        cursor = 0;
        tui.requestRender();
      } else if (matchesKey(data, "end") || matchesKey(data, "ctrl+e")) {
        cursor = text.length;
        tui.requestRender();
      } else if (matchesKey(data, "ctrl+u")) {
        text = "";
        cursor = 0;
        tui.requestRender();
      } else if (matchesKey(data, "ctrl+w") || matchesKey(data, "alt+backspace") || matchesKey(data, "ctrl+backspace")) {
        deleteWord();
      } else if (matchesKey(data, "backspace")) {
        if (cursor > 0) {
          text = text.slice(0, cursor - 1) + text.slice(cursor);
          cursor--;
          tui.requestRender();
        }
      } else if (matchesKey(data, "delete")) {
        if (cursor < text.length) {
          text = text.slice(0, cursor) + text.slice(cursor + 1);
          tui.requestRender();
        }
      } else if (matchesKey(data, "left")) {
        cursor = Math.max(0, cursor - 1);
        tui.requestRender();
      } else if (matchesKey(data, "right")) {
        cursor = Math.min(text.length, cursor + 1);
        tui.requestRender();
      } else if (!matchesKey(data, "up") && !matchesKey(data, "down")) {
        const before = text.length;
        insert(data);
        if (text.length !== before) viewStart = Math.max(0, Math.min(viewStart, cursor));
      }
    };

    const render = (width: number): string[] => {
      const boxWidth = Math.max(24, Math.min(options.width ?? 76, width - 4));
      const prefix = "  >  ";
      const fieldWidth = Math.max(8, boxWidth - 4 - visibleWidth(prefix));
      const shown = visibleText(text);
      const body: string[] = [];

      if (text.length === 0) {
        const hint = (options.hint ?? "").slice(0, Math.max(0, fieldWidth - 1));
        body.push(theme.fg("text", prefix) + "\x1b[7m \x1b[27m" + theme.fg("dim", hint));
      } else {
        if (cursor < viewStart) viewStart = cursor;
        if (cursor >= viewStart + fieldWidth) viewStart = cursor - fieldWidth + 1;
        viewStart = Math.max(0, Math.min(viewStart, Math.max(0, shown.length - fieldWidth)));
        const cursorInView = cursor - viewStart;
        const view = shown.slice(viewStart, viewStart + fieldWidth);
        const before = view.slice(0, cursorInView);
        const currentChar = cursor < shown.length ? shown[cursor] ?? " " : " ";
        const after = cursor < shown.length ? view.slice(cursorInView + 1) : "";
        body.push(theme.fg("text", prefix + before + "\x1b[7m" + currentChar + "\x1b[27m" + after));
      }
      if (options.hint && text.length > 0) {
        body.push("");
        body.push(theme.fg("dim", options.hint));
      }
      return boxLines(theme, boxWidth, title, body, "Enter confirm  |  Esc cancel  |  Ctrl+U clear");
    };

    return { render, handleInput };
  });
}

export async function showConfirm(
  ctx: OverlayContext,
  title: string,
  message: string,
  options: { defaultNo?: boolean } = {},
): Promise<boolean | undefined> {
  const result = await overlay<string>(ctx, title, (tui, theme, done) => {
    let selected = options.defaultNo ? 1 : 0;

    const handleInput = (data: string): void => {
      if (matchesKey(data, "escape")) {
        done(undefined);
        return;
      }
      if (isEnter(data)) {
        done(selected === 0 ? "yes" : "no");
        return;
      }
      if (matchesKey(data, "up") || matchesKey(data, "left")) {
        selected = 0;
        tui.requestRender();
      } else if (matchesKey(data, "down") || matchesKey(data, "right")) {
        selected = 1;
        tui.requestRender();
      } else if (data.toLowerCase() === "y") {
        done("yes");
      } else if (data.toLowerCase() === "n") {
        done("no");
      }
    };

    const render = (width: number): string[] => {
      const boxWidth = Math.max(24, Math.min(64, width - 4));
      const messageLines = message.split("\n");
      const body: string[] = [];
      for (const line of messageLines) body.push(theme.fg("text", line));
      body.push("");
      body.push(`${selected === 0 ? theme.fg("accent", "▶") : " "} ${theme.fg("success", "Yes")}`);
      body.push(`${selected === 1 ? theme.fg("accent", "▶") : " "} ${theme.fg("error", "No")}`);
      return boxLines(theme, boxWidth, title, body, "↑↓ select  |  Enter confirm  |  Esc cancel");
    };

    return { render, handleInput };
  });
  return result === undefined ? undefined : result === "yes";
}

export async function showMenu<T>(
  ctx: OverlayContext,
  title: string,
  items: MenuItem<T>[],
  options: {
    initialIndex?: number;
    maxVisible?: number;
    width?: number;
    footer?: string;
    initialQuery?: string;
  } = {},
): Promise<T | undefined> {
  return overlay<T>(ctx, title, (tui, theme, done) => {
    let query = options.initialQuery ?? "";
    let selected = Math.max(0, Math.min(options.initialIndex ?? 0, Math.max(0, items.length - 1)));
    let scroll = 0;
    const maxVisible = options.maxVisible ?? 12;
    const pending = { value: "" };

    const filtered = (): Array<{ item: MenuItem<T>; index: number }> => {
      if (!query.trim()) return items.map((item, index) => ({ item, index }));
      const needle = query.trim().toLowerCase();
      return items
        .map((item, index) => ({ item, index }))
        .filter(({ item }) => `${item.label} ${item.description ?? ""}`.toLowerCase().includes(needle));
    };

    const ensureVisible = (): void => {
      if (selected < scroll) scroll = selected;
      if (selected >= scroll + maxVisible) scroll = selected - maxVisible + 1;
    };

    const handleInput = (data: string): void => {
      if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
        done(undefined);
        return;
      }
      const current = filtered();
      if (isEnter(data)) {
        const chosen = current[selected]?.item;
        if (chosen) done(chosen.value);
        return;
      }
      if (matchesKey(data, "up")) {
        selected = Math.max(0, selected - 1);
        ensureVisible();
        tui.requestRender();
        return;
      }
      if (matchesKey(data, "down")) {
        selected = Math.min(Math.max(0, current.length - 1), selected + 1);
        ensureVisible();
        tui.requestRender();
        return;
      }
      if (matchesKey(data, "pageup")) {
        selected = Math.max(0, selected - maxVisible);
        ensureVisible();
        tui.requestRender();
        return;
      }
      if (matchesKey(data, "pagedown")) {
        selected = Math.min(Math.max(0, current.length - 1), selected + maxVisible);
        ensureVisible();
        tui.requestRender();
        return;
      }
      if (matchesKey(data, "backspace")) {
        if (query.length > 0) {
          query = query.slice(0, -1);
          selected = 0;
          scroll = 0;
          tui.requestRender();
        }
        return;
      }
      if (matchesKey(data, "ctrl+u")) {
        if (query.length > 0) {
          query = "";
          selected = 0;
          scroll = 0;
          tui.requestRender();
        }
        return;
      }
      if (matchesKey(data, "home")) {
        selected = 0;
        ensureVisible();
        tui.requestRender();
        return;
      }
      if (matchesKey(data, "end")) {
        selected = Math.max(0, current.length - 1);
        ensureVisible();
        tui.requestRender();
        return;
      }
      if (!matchesKey(data, "left") && !matchesKey(data, "right") && !matchesKey(data, "tab")) {
        const clean = sanitizeInputChunk(data, pending);
        if (clean) {
          query += clean;
          selected = 0;
          scroll = 0;
          tui.requestRender();
        }
      }
    };

    const render = (width: number): string[] => {
      const current = filtered();
      selected = Math.max(0, Math.min(selected, Math.max(0, current.length - 1)));
      ensureVisible();
      const boxWidth = Math.max(24, Math.min(options.width ?? 92, width - 4));
      const body: string[] = [];

      if (query) {
        body.push(theme.fg("dim", `Filter: ${query}  (${current.length}/${items.length})`));
        body.push("");
      }

      if (current.length === 0) {
        body.push(theme.fg("warning", "No matches"));
      } else {
        const visible = current.slice(scroll, scroll + maxVisible);
        for (let row = 0; row < visible.length; row++) {
          const position = scroll + row;
          const { item } = visible[row];
          const isSelected = position === selected;
          const arrow = isSelected ? theme.fg("accent", "▶ ") : "  ";
          const label = isSelected ? theme.fg("accent", item.label) : theme.fg("text", item.label);
          const description = item.description ? `  ${theme.fg("dim", item.description)}` : "";
          body.push(arrow + label + description);
        }
        if (current.length > maxVisible) {
          body.push(theme.fg("dim", `  ${scroll + 1}-${Math.min(current.length, scroll + maxVisible)} of ${current.length}`));
        }
      }

      return boxLines(
        theme,
        boxWidth,
        title,
        body,
        options.footer ?? "Type to filter  |  ↑↓ navigate  |  Enter select  |  Esc cancel",
      );
    };

    return { render, handleInput };
  });
}

export interface ModelPickerOptions {
  title?: string;
  initialQuery?: string;
  preferredProvider?: string;
  currentReference?: string;
  maxVisible?: number;
  width?: number;
}

function describeModelForPicker(model: IndexedModel, currentReference?: string): string {
  const parts: string[] = [];
  if (model.name) parts.push(model.name);
  parts.push(`ctx ${formatTokens(model.contextWindow)}`, `out ${formatTokens(model.maxTokens)}`);
  if (model.reasoning) parts.push("reasoning");
  if (model.input.includes("image")) parts.push("image");
  if (currentReference && model.ref === currentReference) {
    if (!parts.includes("active")) parts.push("active");
  }
  if (model.source === "catalog") parts.push("catalog");
  else if (model.source === "registry" && !model.configured) parts.push("registry");
  return parts.join(" · ");
}

export async function showModelPicker(
  ctx: OverlayContext,
  index: ModelIndex,
  options: ModelPickerOptions = {},
): Promise<IndexedModel | undefined> {
  const maxVisible = options.maxVisible ?? 12;
  const searchLimit = Math.max(500, maxVisible * 20);
  return overlay<IndexedModel>(ctx, options.title ?? "Select model", (tui, theme, done) => {
    let query = options.initialQuery ?? "";
    let selected = 0;
    let scroll = 0;
    const pending = { value: "" };
    let result = searchModels(index, query, { limit: searchLimit, preferredProvider: options.preferredProvider });

    const recompute = (): void => {
      result = searchModels(index, query, { limit: searchLimit, preferredProvider: options.preferredProvider });
      selected = 0;
      scroll = 0;
    };

    const ensureVisible = (): void => {
      if (selected < scroll) scroll = selected;
      if (selected >= scroll + maxVisible) scroll = selected - maxVisible + 1;
    };

    const appendQuery = (chunk: string): void => {
      const clean = sanitizeInputChunk(chunk, pending);
      if (!clean) return;
      query += clean;
      recompute();
      tui.requestRender();
    };

    const handleInput = (data: string): void => {
      if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
        done(undefined);
        return;
      }
      if (isEnter(data)) {
        const chosen = result.items[selected];
        if (chosen) done(chosen);
        return;
      }
      if (matchesKey(data, "up")) {
        selected = Math.max(0, selected - 1);
        ensureVisible();
        tui.requestRender();
        return;
      }
      if (matchesKey(data, "down")) {
        selected = Math.min(Math.max(0, result.items.length - 1), selected + 1);
        ensureVisible();
        tui.requestRender();
        return;
      }
      if (matchesKey(data, "pageup")) {
        selected = Math.max(0, selected - maxVisible);
        ensureVisible();
        tui.requestRender();
        return;
      }
      if (matchesKey(data, "pagedown")) {
        selected = Math.min(Math.max(0, result.items.length - 1), selected + maxVisible);
        ensureVisible();
        tui.requestRender();
        return;
      }
      if (matchesKey(data, "home")) {
        selected = 0;
        ensureVisible();
        tui.requestRender();
        return;
      }
      if (matchesKey(data, "end")) {
        selected = Math.max(0, result.items.length - 1);
        ensureVisible();
        tui.requestRender();
        return;
      }
      if (matchesKey(data, "ctrl+u")) {
        if (query) {
          query = "";
          recompute();
          tui.requestRender();
        }
        return;
      }
      if (matchesKey(data, "backspace")) {
        if (query.length > 0) {
          query = query.slice(0, -1);
          recompute();
          tui.requestRender();
        }
        return;
      }
      if (!matchesKey(data, "left") && !matchesKey(data, "right") && !matchesKey(data, "tab")) {
        appendQuery(data);
      }
    };

    const render = (width: number): string[] => {
      selected = Math.max(0, Math.min(selected, Math.max(0, result.items.length - 1)));
      ensureVisible();
      const boxWidth = Math.max(24, Math.min(options.width ?? 104, width - 4));
      const body: string[] = [];

      const count = result.total;
      const shownText = result.truncated
        ? `${result.items.length} of ${count} matches`
        : `${count} model${count === 1 ? "" : "s"}`;
      if (query) {
        body.push(theme.fg("text", `Search: ${query}`) + theme.fg("dim", `  (${shownText})`));
      } else {
        body.push(theme.fg("dim", `Type to search · ${shownText}`));
      }
      body.push("");

      if (result.items.length === 0) {
        body.push(theme.fg("warning", "No matching models"));
      } else {
        const visible = result.items.slice(scroll, scroll + maxVisible);
        for (let row = 0; row < visible.length; row++) {
          const position = scroll + row;
          const model = visible[row];
          const isSelected = position === selected;
          const arrow = isSelected ? theme.fg("accent", "▶ ") : "  ";
          const providerPrefix = theme.fg("dim", `${model.provider}/`);
          const idText = isSelected ? theme.fg("accent", model.id) : theme.fg("text", model.id);
          const description = theme.fg("dim", `  ${describeModelForPicker(model, options.currentReference)}`);
          body.push(arrow + providerPrefix + idText + description);
        }
        if (result.items.length > maxVisible) {
          body.push(theme.fg("dim", `  ${scroll + 1}-${Math.min(result.items.length, scroll + maxVisible)} of ${result.items.length}`));
        }
      }

      return boxLines(
        theme,
        boxWidth,
        options.title ?? "Select model",
        body,
        "Type fuzzy name  |  ↑↓ navigate  |  Enter select  |  Esc cancel",
      );
    };

    return { render, handleInput };
  });
}
