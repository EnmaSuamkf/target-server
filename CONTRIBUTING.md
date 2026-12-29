# Contributing to target-server

Everyone may try target-server and contribute to it. The project is open source
under the [MIT License](LICENSE). You do not need to write code to help.

## Help without writing code

- **Try it and say what was hard.** Run it on your machine, following
  [Run it on your own machine](README.md#run-it-on-your-own-machine), and note every
  point where you got stuck: a step that was unclear, an error message that did
  not help, a page you could not follow. That report is one of the most useful
  things you can send.
- **Open an issue.** Bugs, missing features and questions are welcome. Say what
  you did, what you expected and what happened instead. Leave out anything from
  [What never to publish](#what-never-to-publish).
- **Tell us about the public page.** It explains the project and asks for access
  to the deployed server. If a sentence on it is not true of the code, say which
  sentence and what the code does. Its texts are in
  [`landing/`](landing/README.md).

## Run it from a clone

The steps are in [Run it on your own machine](README.md#run-it-on-your-own-machine).
In short, from the repository root:

```bash
npm ci                    # once: installs the server's dependencies
npm run ui:install        # once: installs and builds the dashboard
npm start                 # the server, at http://127.0.0.1:8900
```

You need Node 24 (see `.nvmrc`). The dashboard's built files are not in git: run
`npm run build` after you change anything in `ui/`.

## Checks before a pull request

Run these from the repository root:

```bash
npm run typecheck        # type-checks the dashboard
npm test                 # the whole test suite
npm run build            # builds the dashboard into public/dist
```

To run one test file:

```bash
node --test test/<file>.test.mjs
```

## Pull requests

- Open them against `main`.
- Title them `type(scope): summary`, as the commit history does, for example
  `feat(landing): ...`. The types in use are `feat`, `fix`, `test`, `docs` and
  `perf`.
- Say what changed and why, and list the checks you ran.
- Keep one change per pull request.
- Do not commit a built dashboard, a database or a mail outbox: they are ignored
  on purpose.

## What never to publish

Issues, pull requests, commits, screenshots and attached files are all public.
Never include:

- tokens or passwords of any kind: the server's admin password, the ingest token,
  the Resend or SMTP keys, the hub's admin token (in `~/.target/config.json`),
  recovery links, GitHub or Slack tokens;
- the contents of a database, of a mail outbox, of `~/.target`, or anything copied
  from them;
- real e-mail addresses, account ids or names of people. Use `example.com`
  addresses in examples and test data, and no personal names in code, texts,
  tests or reports;
- conversations, prompts or data that belong to a customer or to another person.

If one of these has already been published, change or revoke it first: deleting
a line does not remove it from the git history. Do not repeat it in an issue or a
pull request, not even to report it. Open an issue that says only that something
was exposed and when; the maintainers will ask for the details privately.

## License

By contributing, you agree that your contribution is released under the
[MIT License](LICENSE), the same license as the rest of the project. The fonts of
the public page keep their own licenses, the SIL Open Font License, which travel
with them in [`landing/assets/fonts/`](landing/assets/fonts/).
