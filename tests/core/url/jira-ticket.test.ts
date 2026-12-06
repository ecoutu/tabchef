import { describe, expect, it } from 'vitest';
import { isJiraTicketTab } from '../../../src/core/url/jira-ticket';

describe('isJiraTicketTab', () => {
  it('a ticket page of the key', () => {
    expect(isJiraTicketTab('https://acme.atlassian.net/browse/SCRUM-8', 'SCRUM-8')).toBe(true);
    expect(isJiraTicketTab('https://acme.atlassian.net/jira/browse/SCRUM-8/', 'SCRUM-8')).toBe(true);
    expect(isJiraTicketTab('https://acme.atlassian.net/browse/SCRUM-9', 'SCRUM-8')).toBe(false);
  });

  it('R8-BOARDSITE: a board with the key open in its popup, in any case; not with another key or none', () => {
    const board = 'https://other.atlassian.net/jira/software/projects/SCRUM/boards/1';
    expect(isJiraTicketTab(`${board}?selectedIssue=SCRUM-8`, 'SCRUM-8')).toBe(true);
    expect(isJiraTicketTab(`${board}?selectedIssue=scrum-8`, 'SCRUM-8')).toBe(true);
    expect(isJiraTicketTab(`${board}?selectedIssue=SCRUM-9`, 'SCRUM-8')).toBe(false);
    expect(isJiraTicketTab(board, 'SCRUM-8')).toBe(false);
  });

  it('a malformed URL is no ticket tab', () => {
    expect(isJiraTicketTab('not a url?selectedIssue=SCRUM-8', 'SCRUM-8')).toBe(false);
  });
});
