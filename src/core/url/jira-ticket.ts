// Where Jira serves a ticket's own page (#300): `/browse/<KEY>` (Jira Server and Data Center, older Jira Cloud links)
// and `/jira/browse/<KEY>` (Jira Cloud's address today). The code that recognises a ticket page reads it from here; the
// built-in recipes' ticket rules and dedupe patterns spell the same two paths in YAML.

/** The path prefixes of a ticket page, before its key. */
export const JIRA_TICKET_PATH_PREFIXES = ['/browse/', '/jira/browse/'] as const;

/** A regex source matching any one of the prefixes (they hold only letters and `/`, so none needs escaping). */
export const JIRA_TICKET_PATH_RE = `(?:${JIRA_TICKET_PATH_PREFIXES.join('|')})`;

/** Whether `url`'s path is the ticket page of `key` (a trailing `/` aside): a ticket tab, unlike any other page of its site. */
export function isJiraTicketPage(url: string, key: string): boolean {
  let path: string;
  try {
    path = decodeURIComponent(new URL(url).pathname).replace(/\/$/, '');
  } catch {
    return false;
  }
  return JIRA_TICKET_PATH_PREFIXES.some((p) => path === `${p}${key}`);
}

/**
 * Whether `url` shows the ticket `key`: its ticket page, or a board with it open in its popup (`?selectedIssue=<KEY>`,
 * the ticket rule's boardPopups). Either way the tab's host is the ticket's site (M3-R110), unlike any other page.
 */
export function isJiraTicketTab(url: string, key: string): boolean {
  if (isJiraTicketPage(url, key)) return true;
  try {
    return new URL(url).searchParams.get('selectedIssue')?.toUpperCase() === key.toUpperCase();
  } catch {
    return false;
  }
}
