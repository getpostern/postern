# Three places where a first user got stuck in the Console

These come from watching one person, who had never seen Postern, set it up with an agent's help. Each one stopped them or caused a mistake. All three are still in the code.

## 1. After the first source, Home has no way to add another

The first-run screen on Home offers "Add your first source" (`apps/web/src/pages/gatehouse/FirstRun.tsx:49`). When one source exists, that screen is gone. What is left is a small "add one" link on the card of each sector that is still empty, and nothing at all when every sector has a source. "Add a source" as a named control lives only on the Sources page.

What happened: the person went to a provider's site to create an app password, came back to Home with a password that is shown only once, and could not find where to paste it. They said so in those words. The agent had to search the served bundle to find the path.

What must be true at the end: from Home, on an install that already has a source, a person can reach "Add a source" in one obvious step, without knowing the Sources page exists.

## 2. "Copy config · key included" does not look like a secret

On the page that shows a new agent key once, a button copies a config block with the live key inside (`apps/web/src/pages/agents/MintKeyPage.tsx:183-201`). The warning comes after the click, in a toast.

What happened: the person copied the block and pasted it, key included, into the chat with their agent, and asked the agent to apply it. The key was exposed and later had to be replaced.

What must be true at the end:

- Before the click, the control is marked as carrying a secret, in the same way the key itself is marked.
- The page says where the block goes and where it must never go: only into a config file of the agent that stays on that machine, never into a file that is committed or pushed, a chat, an issue, a support request or a feedback report. Review found that the page named Claude Code's `.mcp.json`, a project file that is made to be committed, so the page and the setup guide now point at `claude mcp add` instead.
- The page is honest that the block has one config shape. Some agents use different field names or another format, and there the block may not work and may fail without a clear error. Say so near the control.

## 3. The Home Assistant steps skip the Security tab

The steps on the Home Assistant card say to open your profile and scroll to Long-Lived Access Tokens (`apps/web/src/pages/connect/catalog.ts:227-232`). In current Home Assistant releases the tokens are on the **Security** tab of the profile page. Scrolling the default tab never reaches them. Home Assistant's own documentation says "User profile > Security tab".

In the same run the person could not tell which address to use for the instance URL, because Home Assistant's network page shows several.

What must be true at the end: the steps name the Security tab, and the instance URL field gives enough of a hint that a person picks an address that Postern can reach.

## Limits that bind

- `docs/design/soul.md` is the constitution for this UI. Styles are CSS Modules with tokens as custom properties, and inline `style` is banned for anything a stylesheet can express (ADR 0031).
- Use the components, tokens, type sizes and colours that are already in `apps/web`. This change introduces no new colour, size or icon. If a problem cannot be solved without one, stop and say so.
- The page that shows a key must still never write the key anywhere but the screen and the clipboard.
- Wording is plain and short. No sentence that only makes sense to somebody who has read the code.

## What this change will not do

- It does not change how a key is minted or what the config block contains.
- It does not redesign Home. It adds one path.
- It does not touch the Gmail and Google cards. Those change with the Google app-password work, which is a separate change.

## Traps

- A test that only checks that some text is on the page proves little. For the first problem, the test must show that the path is absent before the change: render Home for an install with one source and follow the path to the add-a-source screen.
- `catalog.test.ts` has assertions about step wording. Read them before changing the steps, and do not weaken one to make it pass.
- The setup guide for agents, `setup-with-your-agent.md`, describes these screens in words. If a label or a path changes, the guide must match in the same change.
