import { describe, expect, it } from "vitest";
import { CAMPAIGN_DEFAULTS } from "@/lib/automations/defaults";
import {
  renderReminderMessage,
  resolveItemName,
} from "@/lib/automations/reminder-text";

describe("resolveItemName", () => {
  it("prefers the campaign's own item name", () => {
    expect(resolveItemName({ itemName: " the parking map ", dmMessage: "Here's the guide" })).toBe(
      "the parking map"
    );
  });

  it("reads the item from the DM, up to the first emoji", () => {
    expect(
      resolveItemName({
        dmMessage:
          "Yo thanks for commenting {username}! 🙌\n\nHere's the full workflow behind the Girls' Night 3D video 🎬\n\n✅ The prompts",
      })
    ).toBe("the full workflow behind the Girls' Night 3D video");
    expect(resolveItemName({ dmMessage: CAMPAIGN_DEFAULTS.dmMessage })).toBe("the guide");
  });

  it("falls back to neutral wording", () => {
    expect(resolveItemName({ dmMessage: "Tap the button below ⬇️" })).toBe(
      CAMPAIGN_DEFAULTS.itemFallback
    );
    expect(resolveItemName({ dmMessage: "Here's 👇 {link}" })).toBe(CAMPAIGN_DEFAULTS.itemFallback);
  });
});

describe("renderReminderMessage", () => {
  it("fills the name and item", () => {
    expect(
      renderReminderMessage({
        message: "Hey {username}! Still want {item}?",
        commenterName: "mei",
        itemName: "the $& pack",
      })
    ).toBe("Hey mei! Still want the $& pack?");
  });
});
