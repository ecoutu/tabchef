import type { Program } from '../../core/lang/types';
import type { EarlyReport, PageFacts } from '../page-facts';
import type { SafetyService } from '../safety';
import {
  isCloseChoiceMessage,
  isWatchHello,
  pageFactsOf,
  type CloseChoiceMessage,
  type WatchConfigMessage,
  type WatchHelloMessage,
} from './content';
import { isExtensionPage, type MessageSender } from './router';

export interface ContentDeps {
  runtimeId: string;
  /** e.g. `chrome-extension://<id>` */
  extensionOrigin: string;
  getProgram: () => Promise<Program>;
  pageFacts: Pick<
    PageFacts,
    'set' | 'onHello' | 'watchConfigFor' | 'isCurrentDocument' | 'isRetiredDocument' | 'buffer'
  >;
  safety: Pick<SafetyService, 'markFormEdited' | 'clearFormEdited'>;
  /** Reconciler.schedule. */
  schedule: (reason: string) => void;
  /** New facts for a tab (CloseExecutor.onFacts, M2 T9). */
  onFacts?: (tabId: number) => void;
  /** The protected-close banner's answer for the sending tab (CloseExecutor.onCloseChoice, D22). */
  onCloseChoice?: (tabId: number, choice: CloseChoiceMessage['choice']) => void;
}

/** What an accepted report changes besides the stored facts: form state, then (with facts) a re-plan and onFacts. */
function applyReport(d: Pick<ContentDeps, 'safety' | 'schedule' | 'onFacts'>, tabId: number, r: EarlyReport): void {
  if (r.formEdited) d.safety.markFormEdited(tabId, r.url);
  else if (r.facts) d.safety.clearFormEdited(tabId);
  if (!r.facts) return;
  d.schedule('pageFacts');
  d.onFacts?.(tabId);
}

/**
 * PageFactsDeps.onAdopt: a document's early report (its hello or page.facts arrived before its commit) adopted by
 * that commit is applied as if it had been accepted then. PageFacts has already stored its facts.
 */
export function adoptReport(
  d: Pick<ContentDeps, 'safety' | 'schedule' | 'onFacts'>,
  tabId: number,
  r: EarlyReport,
): void {
  applyReport(d, tabId, r);
}

/** A content script in a real tab's top frame: never an extension page (those use createHandler). */
export function isTabContentScript(
  sender: MessageSender,
  d: Pick<ContentDeps, 'runtimeId' | 'extensionOrigin'>,
): boolean {
  if (sender.id !== d.runtimeId || typeof sender.tab?.id !== 'number') return false;
  if (sender.frameId !== undefined && sender.frameId !== 0) return false;
  return !isExtensionPage(sender, d);
}

/**
 * The worker side of the watch content script (ruling R12): `watch.hello` is answered with the pulled watch config,
 * `page.facts` stores the facts and re-plans. Also the protected-close banner's `banner.closeChoice` (D22). Returns
 * undefined for any other message.
 */
export function createContentHandler(
  d: ContentDeps,
): (msg: unknown, sender: MessageSender) => Promise<unknown> | undefined {
  const forbidden = { ok: false, error: 'forbidden' };
  /** The tab's current document (or none is known), and not one a commit retired. */
  const isCurrent = (tabId: number, documentId: string | undefined): boolean =>
    d.pageFacts.isCurrentDocument(tabId, documentId) && !d.pageFacts.isRetiredDocument(tabId, documentId);
  return (msg, sender) => {
    if (isCloseChoiceMessage(msg)) {
      if (!isTabContentScript(sender, d)) return Promise.resolve(forbidden);
      d.onCloseChoice?.(sender.tab!.id!, msg.choice);
      return Promise.resolve({ ok: true });
    }
    const hello = isWatchHello(msg);
    const pf = hello ? undefined : pageFactsOf(msg);
    if (!hello && !pf) return undefined;
    if (!isTabContentScript(sender, d)) return Promise.resolve(forbidden);
    const tabId = sender.tab!.id!;
    // The frame's URL at send time: after pushState the tab's URL may not have caught up yet.
    const url = sender.url ?? sender.tab?.url ?? '';
    if (hello) {
      const m = msg as WatchHelloMessage;
      // Always answered with the config: the watch keeps it for its document's life (a bfcache-restored page's hello can
      // beat its own commit). Only commits change or retire the tab's document. A hello from the current document (or
      // where none is known) starts a new page state (load, back/forward-cache restore, same-document navigation,
      // which fires no onCommitted): drop the previous facts and hold until the fresh report that follows the answer.
      // A hello from any other document (retired, or not committed yet) leaves the current page's facts alone.
      // Its form state is kept for that document (PageFacts.buffer) and applied if it commits: Back to an edited page
      // can deliver the pageshow hello before the restore's commit.
      if (isCurrent(tabId, sender.documentId)) {
        d.pageFacts.onHello(tabId);
        if (m.formEdited) d.safety.markFormEdited(tabId, url);
      } else {
        d.pageFacts.buffer(tabId, sender.documentId!, { formEdited: m.formEdited, url });
      }
      return d
        .getProgram()
        .then((p): WatchConfigMessage => ({ type: 'watch.config', ...d.pageFacts.watchConfigFor(url, p, sender.tab) }));
    }
    const m = pf!;
    const pageFacts = { texts: [...m.texts], extracts: { ...m.extracts }, formEdited: m.formEdited };
    // Sent by a document that is not the tab's current one: not this page's facts. Kept for that document in case it
    // commits after all (its report beat its commit); a previous document's report is never applied to this one.
    if (!isCurrent(tabId, sender.documentId)) {
      d.pageFacts.buffer(tabId, sender.documentId!, { facts: pageFacts, formEdited: m.formEdited, url });
      return Promise.resolve({ ok: false, error: 'stale document' });
    }
    d.pageFacts.set(tabId, pageFacts);
    applyReport(d, tabId, { facts: pageFacts, formEdited: m.formEdited, url });
    return Promise.resolve({ ok: true });
  };
}
