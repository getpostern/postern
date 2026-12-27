<!-- SPDX-License-Identifier: Apache-2.0 -->

# The release says what is new

## The problem

Since the last image, Postern learned to tell an agent that something changed. Before, an agent had to ask, again and again, and read everything to find the difference. Now it can ask "what changed since I last looked?", and it can ask to be told: about a change in what it may read, and about a source that stopped delivering. This is the main thing the next release brings, and the three places a stranger meets Postern do not say it.

- **The GitHub page** has the facts and buries them. A visitor reads one dense paragraph in the middle of the agent section and does not learn that the agent no longer has to poll.
- **The website** tells only the old story: the agent asks. It lists seven tools. The page written for agents does not name the eighth tool or the events.
- **The docs site** describes the last image. It has no page on being told, and several reference pages state things that are no longer true.

The three places also disagree with each other. A person who reads two of them gets two products.

## Evidence

An inventory of all three places against the code, made on 24 December 2026, found:

1. "Seven tools" on the website's page for agents, in its `llms.txt`, and on four pages of the docs site. There are eight, and the agent port also serves the five event methods (`events/list`, `events/poll`, `events/stream`, `events/subscribe`, `events/unsubscribe`).
2. "Tools are the entire surface" on the docs site. The event methods are not tools.
3. "Postern checks the key once, when the agent connects" on two docs pages, and "revocation is next session" in the website's own claim rules. Under revision `2026-07-28` there is no session, the key is checked on every request, and a revoke bites on the next call (`SECURITY.md`).
4. An old shape of `describe_context` on the docs site: no `health_word`, no `alarm`, no `error.retrying`, no `error.needs_person`.
5. Five routes in the REST read mirror on two docs pages. There are six, with `POST /api/changes`.
6. `README.md`, first paragraph: "Nothing leaves the box unless you ask it to." Postern now calls an address that an agent names. The call carries no content, and it is made at an agent's request, not the person's.
7. `README.md`, the agent section: "Postern calls the agent's own public `https` address." It also calls private `https` origins that the person lists.
8. `README.md`: the website is called the place for "a field guide for every provider". The guides moved to the docs site.
9. Every surface frames the product as pull only: "AI assistants ask Postern", "The agent asks for what it needs."
10. The docs FAQ lists what ships and names none of: `get_changes`, wake-ups, source health. It still says "beta".
11. The pinned-version example `POSTERN_VERSION=v0.1.0` in `docker-compose.yml` and on the docs install page. The image workflow strips the `v` from the tag, so this form probably names no image.
12. Three docs pages tell a person to put an agent key in a project's `.mcp.json`. The setup contract in this repository says that file is made to be committed.

Confirm each item in the file before you change it. The inventory can be wrong in a detail.

## Who has this problem

- **A developer who decides in two minutes** whether to try Postern. They must leave knowing: an agent can be told, and what it is told carries no content.
- **A person who builds or configures an agent.** They need one address that says how to ask for changes and how to ask to be told: the methods, the two events, the arguments, what arrives, and the limits.
- **An agent that reads the page for agents.** It must find the eighth tool and the event methods there, in the form it can act on.
- **The owner of an install.** They must learn that Postern now calls out, to whom, and where they see and stop it.

## Acceptance

1. **One story on all three.** A reader of any one place learns the same four facts, in that place's own voice: (a) an agent can ask what changed since it last looked; (b) an agent can ask to be told, in three ways: it polls, it holds a stream, or Postern calls an address; (c) there are two things to be told about: a change in what the agent may read, and the health of the sources behind it; (d) a wake-up never carries the content: the agent reads the change itself, with its own key, and gets only what it may read.
2. **Nothing false stays.** Every item under Evidence is corrected where it stands, or is shown to be true after all.
3. **Every claim traces to code.** For each new or changed statement about what Postern does, the builder's report names the file and line in this repository that makes it true. A statement that cannot be traced is not written.
4. **The limits are said where the feature is said.** Not real time: a wake-up comes at most once per interval the agent chose. Postern tries to tell and does not promise that the agent heard. Being told needs a client that speaks MCP Events on revision `2026-07-28`; every client can ask for changes with `get_changes`. No agent product is named as working.
5. **The count is in one place per surface.** After the change, a search for "seven" finds no stale count, and each surface names the tools the same way.
6. **A cold reader gets it.** A reader with no knowledge of Postern, given only the new section or page, can say in their own words what changed for an agent, and has no term they could not decode alone.
7. **Each place keeps its own rules.** The website's claim rules and locked copy, the docs site's dictionary and house style, and this repository's scrub and link checks all pass.

## Constraints that bind

- **Lead with what the agent gets, not with what Postern holds.** The mechanism (positions, the record of changes, signatures) comes second.
- **You-voice for the product. One idea per sentence. Short sentences, simple words, active voice.** No em dashes in new short copy. A figure of speech stays only if a stranger decodes it alone in one read.
- **Agent clients are not named** in this repository's text. Say "agent clients".
- **No promise of a paid or hosted version**, and nothing that reads as one.
- **No speed or cost number.** State the mechanism.
- **Permission precision.** An agent sees only what its key allows. Never write that it "gets everything".
- **The version number is not fixed yet.** Write no version number in new copy, except where a page already has one that must change; mark those places in your report.
- **Nothing is published by the builder.** Work stays on a branch. No deploy, no merge, no push.

## Traps already paid for

- **Exact became long.** The Console's texts grew because each review demanded a caveat in every sentence. Say a limit once, in the place a reader needs it.
- **A name can carry a claim.** If one word names both what exists and what is planned, the reader believes the plan is built. Keep future things labelled.
- **The docs site quotes the Console.** On-screen strings are traced to source lines there. The Console's texts are about to be shortened, so pages that quote the Console (the Google guide, the Wake-ups section for the owner) are NOT part of this unit. They follow the Console change.
- **A wake-up is a hint.** Earlier drafts said "Postern sends the change". It does not. It sends counts, kinds, sectors and a position.
- **"Needs you" is narrow.** A source that fails and is retried does not need the person. Only `needs_person` does.

## Out of scope

- The Google guide and every page that shows or quotes a Console screen.
- The release notes and the announcement. They are written with the tag.
- Any change to the product.
