// No message of the product names a container file or a container as the place to act, on the npm install
// (docs/specs/the-npm-install-behaves-as-the-container-did.md, item 11, acceptance 12). The refusal of a stop
// that the Console cannot make names where MCP_PUBLIC_URL lives on each install.
//
// MUTATION: give every install the image's words ("the box's own .env") → the npm case goes red.

import { describe, it, expect } from "vitest";
import { envSourcedRefusal } from "./exposure-routes.js";

const URL = "https://gate.example.ts.net";

describe("the refusal to stop an env-published gate names this install's own place", () => {
  it("on the npm install: settings.env in the home and postern restart, never a .env or a container", () => {
    const text = envSourcedRefusal(URL, "npm");
    expect(text).toContain("MCP_PUBLIC_URL");
    expect(text).toContain("settings.env");
    expect(text).toContain("postern restart");
    expect(text.replace(/settings\.env/g, "")).not.toContain(".env");
    expect(text).not.toMatch(/container|docker|compose|box/i);
  });

  it("on the image: its .env, as before", () => {
    const text = envSourcedRefusal(URL, "image");
    expect(text).toContain("the box's own .env");
    expect(text).toMatch(/restart the gateway/);
  });

  it("from a checkout: the gateway's environment", () => {
    const text = envSourcedRefusal(URL, null);
    expect(text).toContain("this gateway's environment");
    expect(text).not.toContain("settings.env");
  });
});
