# Team wiki (Docmost or AppFlowy)

The team's own wiki and docs, an alternative to Notion or Confluence. Component `wiki` in
config/components.json, one of (Stack page, or `pnpm run infra -- add wiki`):

- **install**: [Docmost](https://github.com/docmost/docmost) Community edition (AGPL-3.0 core, run
  unmodified, free) on the company's server. Spaces, pages with a rich editor, real-time
  co-editing, comments, page history, Markdown and Notion import, full-text search. The rest of
  this page is about it.
- **connect**: the [AppFlowy](https://github.com/AppFlowy-IO/AppFlowy) you already run, AppFlowy
  Cloud or your licensed self-host. You give its address (`WIKI_PUBLIC_URL`); the console's Stack
  page links to it and checks that it answers. Nothing else is wired: no sign-in with the app, no
  data exchange. We never install AppFlowy: its server is now
  [AppFlowy-SelfHost-Commercial](https://github.com/AppFlowy-IO/AppFlowy-SelfHost-Commercial)
  under its own commercial license (the open-source AppFlowy-Cloud server is archived), and its
  free self-hosted tier has one user seat, so a team needs a paid AppFlowy licence or plan
  (checked 2026-11-23). Its data lives with that AppFlowy, outside our backups.
- **skip**: no wiki.

Tracker: ORGFOLD-121.

## Where it runs and where its data lives

- Site: `WIKI_PUBLIC_URL` (default `https://docs.<your domain>`), through Caddy
  (`deploy/sites/docmost.caddy`).
- Pages, users, spaces: role and database `docmost` on the stack's Postgres (the `docmost-db`
  one-shot creates them), so the backups cover them (docs/backups.md).
- Attachments and images: the stack's S3 (the `s3` component, installed or connected), in the bucket
  `DOCMOST_S3_BUCKET` (default `docmost`). Docmost creates it at start when it is missing; with a
  connected S3 whose key cannot create buckets, create it yourself. Files go through Docmost, so
  the bucket stays private. The backup overlay copies `docmost` with the app's buckets.
- Queues and live editing: the stack's Redis, db 5.
- Memory: limit 768 MiB. Measured on the demo server on 2026-11-23: about 430 MiB idle after
  setup, a page and an upload.

## Sign-in

Docmost keeps its own login (email and password). SSO (SAML, OIDC, LDAP) and two-factor are in its
paid Business edition ([pricing](https://docmost.com/pricing), checked 2026-11-23), so it is not
wired to the app's sign-in (docs/sso.md). On the installed wiki's Stack card, **Set up wiki owner**
shows the operator command. Pass a private JSON file with `workspaceName`, `name`, `email` and
`password` (at least eight characters) on stdin, then sign in on the wiki:

```sh
pnpm run infra -- init-wiki production < /path/to/private-wiki-owner.json
```

Use the environment name from the installation. The command sends the JSON over SSH to Docmost's
loopback interface after verifying that the running wiki has the setup guard. If it asks for an
upgrade, deploy the current Orgfold release before continuing. The wiki's public address refuses
first-owner setup. You can also pipe JSON directly from a protected password-manager entry.
Invite people from **Settings → Members**. The installed Docmost can send invitations using the
company's `smtps://` mail profile and sender. Set `DOCMOST_SMTP_*` and `DOCMOST_MAIL_FROM` in the
encrypted deployment environment if the wiki needs its own mail configuration.
`DOCMOST_SMTP_SECURE=true` uses implicit TLS for that connection. Orgfold does not copy its
STARTTLS settings to Docmost because Docmost cannot require STARTTLS. If the wiki has no mail
configured, copy the invitation link and send it yourself.
[ORGFOLD-98](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-98/)

## Knowledge base: git is the source, the wiki is for reading

Agents read files, people read pages. So the team keeps one source and two views:

- **Source.** Every rule, playbook and decision lives as Markdown in the git repository it belongs
  to. Agents read it there, changes go through review, history is git history.
- **Navigator.** One wiki page (a Docmost space home, or a page in your tracker) lists the shared
  topics and links each project's segment. It holds no rules of its own.
- **Segments.** A topic's page sits in the space of the project closest to it, not in a separate
  knowledge-base project. Each page starts with a link to its Markdown source, links back to the
  navigator, and links the sibling segments in other projects.
- **Backlinks.** The Markdown file names its wiki page under the heading it covers, so a reader in
  the repository can find the reading view.
- **Edits.** Change the Markdown first, then refresh the page. A page that drifts from its source
  is corrected from the source, never the other way.

A wiki with an open API lets an agent refresh pages from git automatically. Docmost Community has
no public REST API (it is in the paid edition), so with the installed wiki the refresh is manual.
or scripted against its internal endpoints. [ORGFOLD-159](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-159/)

## Usage data

`DISABLE_TELEMETRY=true`: Docmost sends no usage data. Checked on the demo on 2026-11-23: its pages
loaded nothing from other hosts. Embeds someone puts into a page (a video, a diagram) load from
their own sites.
