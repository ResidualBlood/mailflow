import { afterEach, describe, expect, it, vi } from 'vitest';
import { pageLink } from './telegramPageLink.js';

const ISSUE = 'https://github.example/acme/app/issues/12';
const github = (subject, fields) => pageLink({ fromEmail: 'notifications@github.example', subject, ...fields });
const a = (...hrefs) => hrefs.map(href => `<a href="${href}">link</a>`).join(' ');
const footer = 'https://github.example/notifications/unsubscribe-auth/SECRET https://github.example/settings/notifications https://apps.example.net/app';

afterEach(() => vi.unstubAllEnvs());

describe('pageLink', () => {
  it('links an issue comment to its comment, dropping the query string', () => {
    const html = a(`${ISSUE}?email_source=notifications&email_token=SECRET#issuecomment-77`, ISSUE, footer);
    expect(github('Re: [acme/app] Sync is slow (Issue #12)', { html, text: footer }))
      .toBe(`${ISSUE}#issuecomment-77`);
  });

  it('reads a text-only mail', () => {
    expect(github('Re: [acme/app] Fix sync (PR #13)', { text: `Reply or view it on GitHub:\nhttps://github.example/acme/app/pull/13?token=SECRET.\n${footer}` }))
      .toBe('https://github.example/acme/app/pull/13');
  });

  it('takes the number of the subject, not another one the body mentions', () => {
    const html = a('https://github.example/acme/app/issues/3', 'https://github.example/acme/app/pull/4#issuecomment-1', 'https://github.example/other/app/issues/12', ISSUE, footer);
    expect(github('Re: [acme/app] Follow up on #3 (Issue #12)', { html })).toBe(ISSUE);
  });

  it('links the page itself when the body points at more than one comment on it', () => {
    expect(github('Re: [acme/app] Sync (Issue #12)', { html: a(`${ISSUE}#issuecomment-1`, `${ISSUE}#issuecomment-2`) })).toBe(ISSUE);
  });

  it('links a review of new commits to the pull request', () => {
    const base = 'https://github.example/acme/app';
    expect(github('Re: [acme/app] Fix (PR #13)', { html: a(`${base}/commit/0123456789abcdef`, `${base}/pull/13/changes/0123456789..abcdef0123`) }))
      .toBe(`${base}/pull/13`);
  });

  it('links a failed CI run, also one of a pull request', () => {
    const run = 'https://github.example/acme/app/actions/runs/900';
    expect(github('[acme/app] Run failed: CI - main (6a94a1f)', { html: a(run, footer) })).toBe(run);
    expect(github('[acme/app] PR run failed: CI - Fix sync (#13)', { html: a(run, footer) })).toBe(run);
  });

  it('links a release by the tag in the subject, past the pages its notes mention', () => {
    const base = 'https://github.example/acme/app';
    const html = a(`${base}/pull/1`, `${base}/pull/2`, `${base}/releases/tag/v1.2.0`, footer);
    expect(github('[acme/app] Release v1.2.0', { html })).toBe(`${base}/releases/tag/v1.2.0`);
    expect(github('[acme/app] Release v1.2.0 - fixes #7', { html })).toBe(`${base}/releases/tag/v1.2.0`);
    // Its notes hold the page of that very number: which one is meant cannot be told.
    expect(github('[acme/app] Release v1.2.0 - fixes #1', { html })).toBeNull();
    expect(github('[acme/app] Sync v1.2.0 #12', { html: a(`${base}/releases/tag/v1.2.0`, `${ISSUE}#issuecomment-77`) })).toBeNull();
  });

  it('links a Gitea pull request comment on a subdomain of the sender, not its CI run or attachment', () => {
    const base = 'https://git.example.org/team/board';
    const text = `( ${base}/actions/runs/15 ) ( https://git.example.org/attachments/abc )\n${base}/pulls/27#issuecomment-965\nhttps://git.example.org/`;
    expect(pageLink({ fromEmail: 'git@example.org', subject: 'Re: [team/board] BOM (#27)', text })).toBe(`${base}/pulls/27#issuecomment-965`);
  });

  it('links the run of a Gitea CI mail that lists its jobs', () => {
    const run = 'https://git.example.org/team/board/actions/runs/16';
    expect(pageLink({ fromEmail: 'git@example.org', subject: '[team/board] failed: release.yaml (v1.0 - 1299f249dc)', text: `${run}/jobs/1 ${run}/jobs/2` })).toBe(run);
  });

  it('links a Redmine issue by the number in the bracket', () => {
    expect(pageLink({ fromEmail: 'redmine@example.org', subject: '[Board - Bug #5] (New) Same as #9', text: 'https://redmine.example.org/issues/5#change-3 https://redmine.example.org/issues/9' }))
      .toBe('https://redmine.example.org/issues/5#change-3');
  });

  it('never links another domain than the sender’s, http, or a lookalike', () => {
    for (const href of ['https://github.example.attacker.example/acme/app/issues/12', 'https://evilgithub.example/acme/app/issues/12',
      'http://github.example/acme/app/issues/12', 'https://github.example@attacker.example/acme/app/issues/12']) {
      expect(github('[acme/app] Sync (Issue #12)', { html: a(href) })).toBeNull();
    }
    expect(pageLink({ fromEmail: '', subject: 'x', html: a(ISSUE) })).toBeNull();
  });

  it('holds to the number at the end of the subject over a release, a run or another number', () => {
    const base = 'https://github.example/acme/app';
    const comment = `${ISSUE}#issuecomment-7`;
    expect(github('[acme/app] Bug in v1.2.0 (Issue #12)', { html: a(comment, `${base}/releases/tag/v1.2.0`) })).toBe(comment);
    expect(github('[acme/app] [Fix #3] Regression (PR #12)', { html: a(`${base}/issues/3`, comment) })).toBe(comment);
    expect(github('[acme/app] Sync (Issue #12)', { html: a(`${base}/actions/runs/9`) })).toBeNull();
    expect(github('[acme/app] Sync #14 again', { html: a(ISSUE) })).toBeNull();
  });

  it('gives no link to an address that is not one plain mailbox, or to an oversized page', () => {
    const html = a('https://other.example/acme/app/issues/12');
    expect(pageLink({ fromEmail: 'alerts@other.example@sender.example', subject: 'x', html })).toBeNull();
    expect(github('[acme/app] Release', { html: a(`https://github.example/acme/app/releases/tag/${'x'.repeat(33_000)}`) })).toBeNull();
  });

  it('takes the comment over an anchor that points at none', () => {
    expect(github('[acme/app] Sync (Issue #12)', { html: a(`${ISSUE}#issue-12`, `${ISSUE}#issuecomment-77`) })).toBe(`${ISSUE}#issuecomment-77`);
  });

  it('prefers a comment to an event, keeps a lone event, and drops an oversized anchor', () => {
    expect(github('[acme/app] Sync (Issue #12)', { html: a(`${ISSUE}#event-3`, `${ISSUE}#issuecomment-77`) })).toBe(`${ISSUE}#issuecomment-77`);
    expect(github('[acme/app] Sync (Issue #12)', { html: a(`${ISSUE}#event-3`, ISSUE) })).toBe(`${ISSUE}#event-3`);
    expect(github('[acme/app] Sync (Issue #12)', { html: a(`${ISSUE}#issuecomment-${'1'.repeat(33_000)}`) })).toBe(ISSUE);
  });

  it('keeps no user name, query string or unknown anchor', () => {
    for (const anchor of ['#token=SECRET', '#token-123456']) {
      expect(github('[acme/app] Sync (Issue #12)', { html: a(`https://user:SECRET@github.example/acme/app/issues/12?t=SECRET${anchor}`) })).toBe(ISSUE);
    }
  });

  it('gives no link when it is not clear which page is meant', () => {
    expect(github('Weekly digest', { html: a(ISSUE, 'https://github.example/acme/app/issues/13') })).toBeNull();
    expect(github('[acme/app] Sync (Issue #14)', { html: a(ISSUE) })).toBeNull();
    expect(github('[acme/app] Sync', { html: a('https://github.example/acme/app', footer) })).toBeNull();
  });

  it('trusts a paired page host for exactly that sender and host', () => {
    vi.stubEnv('TELEGRAM_PAGE_HOSTS', ' Tracker@example.com=git.example.org ');
    const page = 'https://git.example.org/team/site/pulls/6';
    const mail = { subject: '[team/site] Review (#6)', html: a('https://demo.example.org/pending/products/1/', page) };
    expect(pageLink({ ...mail, fromEmail: 'tracker@example.com' })).toBe(page);
    expect(pageLink({ ...mail, fromEmail: 'other@example.com' })).toBeNull();
    for (const host of ['sub.git.example.org', 'example.org']) {
      expect(pageLink({ ...mail, fromEmail: 'tracker@example.com', html: a(`https://${host}/team/site/pulls/6`) })).toBeNull();
    }
  });
});
