import type { Response } from './protocol';
import type { HandlerDeps } from './handlers/deps';

export interface MessageSender {
  id?: string;
  url?: string;
  tab?: { id?: number; url?: string; discarded?: boolean; frozen?: boolean };
  frameId?: number;
  documentId?: string;
}

/** True for the extension's own pages (popup, options, side panel); false for content scripts and other extensions. */
export function isExtensionPage(sender: MessageSender, d: Pick<HandlerDeps, 'runtimeId' | 'extensionOrigin'>): boolean {
  if (sender.id !== d.runtimeId) return false;
  if (!sender.tab) return true;
  return (
    typeof sender.url === 'string' &&
    (sender.url === d.extensionOrigin || sender.url.startsWith(`${d.extensionOrigin}/`))
  );
}

export interface OnMessageDeps {
  runtimeId: string;
  handleRequest: (req: unknown, sender: MessageSender) => Promise<Response>;
  /** Handles banner messages from content scripts; returns true when the message was one of them. */
  handleBanner: (msg: unknown, sender: MessageSender) => boolean;
  /** Content-script requests that need an answer (createContentHandler); undefined when the message is not one. */
  handleContent?: (msg: unknown, sender: MessageSender) => Promise<unknown> | undefined;
}

/**
 * runtime.onMessage listener: banner messages stay fire-and-forget, content-script requests (watch) are answered by
 * handleContent, everything else by handleRequest (extension pages only), all via sendResponse.
 */
export function createOnMessage(d: OnMessageDeps) {
  return (msg: unknown, sender: MessageSender, sendResponse: (r: unknown) => void): boolean | undefined => {
    if (sender.id !== d.runtimeId) return undefined;
    if (d.handleBanner(msg, sender)) return undefined;
    const content = d.handleContent?.(msg, sender);
    if (content) {
      content.then(sendResponse, (e: unknown) => sendResponse({ ok: false, error: String(e) }));
      return true;
    }
    d.handleRequest(msg, sender).then(sendResponse, (e: unknown) => sendResponse({ ok: false, error: String(e) }));
    return true;
  };
}
