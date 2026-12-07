import type { WatchSelector } from '../page-facts';

/** Messages between the background worker and the dedupe banner content script. */
export type BannerShowMessage = {
  type: 'banner.show';
  payload:
    | { kind: 'duplicate'; existingTitle: string; groupTitle?: string; tabId: number; existingTabId: number }
    | { kind: 'undo'; entryId: string; text: string }
    | { kind: 'protected-close'; text: string };
};
export type BannerChoice = 'switch' | 'keep' | 'always-switch-site';
export type BannerChoiceMessage = { type: 'banner.choice'; choice: BannerChoice; tabId: number; existingTabId: number };
export type BannerMessage = BannerShowMessage | BannerChoiceMessage;

export function isBannerChoiceMessage(m: unknown): m is BannerChoiceMessage {
  if (typeof m !== 'object' || m === null) return false;
  const x = m as Record<string, unknown>;
  return (
    x.type === 'banner.choice' &&
    typeof x.tabId === 'number' &&
    typeof x.existingTabId === 'number' &&
    (x.choice === 'switch' || x.choice === 'keep' || x.choice === 'always-switch-site')
  );
}

/** Exact banner copy. */
export function bannerText(groupTitle: string | undefined): string {
  return `Already open in ${groupTitle || 'another tab'}.`;
}

/** The content script's reply to banner.show, sent after the banner is rendered. */
export type BannerAck = { ok: true };

/** Undo toast answer from the banner (no tabId: it refers to a recently-closed entry). */
export type UndoChoiceMessage = { type: 'banner.choice'; choice: 'undo'; entryId: string };
export function isUndoChoiceMessage(m: unknown): m is UndoChoiceMessage {
  if (typeof m !== 'object' || m === null) return false;
  const x = m as Record<string, unknown>;
  return x.type === 'banner.choice' && x.choice === 'undo' && typeof x.entryId === 'string';
}

// ---- watch content script <-> worker (M2 T7, ruling R12: a content-script channel, never createHandler) ----

/** Watch -> worker on load, back/forward-cache restore and same-document navigation: asks for its config, re-reports formEdited (D34). */
export type WatchHelloMessage = { type: 'watch.hello'; formEdited: boolean };
/** The worker's answer to watch.hello: what to look for on this page (PageFacts.watchConfigFor). */
export type WatchConfigMessage = { type: 'watch.config'; needles: string[]; selectors: WatchSelector[] };
/** Watch -> worker when the facts change. `texts` holds only the matched needles, never the page text (privacy). */
export type PageFactsMessage = {
  type: 'page.facts';
  texts: string[];
  extracts: Record<string, string>;
  formEdited: boolean;
};

/** Bounds on what a page.facts message may carry (the watch never sends more; anything larger is not ours). */
export const MAX_FACT_ITEMS = 200;
export const MAX_FACT_TEXT = 500;
export const MAX_EXTRACT_VALUE = 256;

export function isWatchHello(m: unknown): m is WatchHelloMessage {
  if (typeof m !== 'object' || m === null) return false;
  const x = m as Record<string, unknown>;
  return x.type === 'watch.hello' && typeof x.formEdited === 'boolean';
}

export function isPageFactsMessage(m: unknown): m is PageFactsMessage {
  if (typeof m !== 'object' || m === null) return false;
  const x = m as Record<string, unknown>;
  if (x.type !== 'page.facts' || typeof x.formEdited !== 'boolean' || !Array.isArray(x.texts)) return false;
  if (x.texts.length > MAX_FACT_ITEMS || !x.texts.every((t) => typeof t === 'string' && t.length <= MAX_FACT_TEXT))
    return false;
  if (typeof x.extracts !== 'object' || x.extracts === null || Array.isArray(x.extracts)) return false;
  const vals = Object.entries(x.extracts as Record<string, unknown>);
  return (
    vals.length <= MAX_FACT_ITEMS &&
    vals.every(([k, v]) => k.length <= MAX_FACT_TEXT && typeof v === 'string' && v.length <= MAX_EXTRACT_VALUE)
  );
}

/**
 * A page.facts message as the worker stores it (I2): undefined unless it is one with a boolean formEdited; otherwise
 * `texts` or `extracts` that break the bounds (or are malformed) are dropped as a whole, and formEdited is kept, so
 * one oversized field never loses the form-edit safety fact.
 */
export function pageFactsOf(m: unknown): PageFactsMessage | undefined {
  if (typeof m !== 'object' || m === null) return undefined;
  const x = m as Record<string, unknown>;
  if (x.type !== 'page.facts' || typeof x.formEdited !== 'boolean') return undefined;
  const texts = isPageFactsMessage({ ...x, extracts: {} }) ? (x.texts as string[]) : [];
  const extracts = isPageFactsMessage({ ...x, texts: [] }) ? (x.extracts as Record<string, string>) : {};
  return { type: 'page.facts', texts, extracts, formEdited: x.formEdited };
}

/** Protected-close banner copy (D22): "Close this tab? [Close] [Keep]". Keep is the default: no answer keeps the tab. */
export const PROTECTED_CLOSE_TEXT = 'Close this tab?';

/**
 * Protected-close banner -> worker (D22, ruling R12): the answer for the sending tab. A content-script message on the
 * sender-checked createContentHandler channel; the existing banner.choice guards are untouched.
 */
export type CloseChoiceMessage = { type: 'banner.closeChoice'; choice: 'close' | 'keep' };
export function isCloseChoiceMessage(m: unknown): m is CloseChoiceMessage {
  if (typeof m !== 'object' || m === null) return false;
  const x = m as Record<string, unknown>;
  return x.type === 'banner.closeChoice' && (x.choice === 'close' || x.choice === 'keep');
}

/** Undo toast copy. */
export function undoText(e: { title: string; url: string; reason: string }): string {
  return `Closed "${e.title || e.url}" (${e.reason}).`;
}

export const UNDO_NOTIFICATION_PREFIX = 'undo:';
