/**
 * The owner's default wording for every campaign message.
 *
 * This is the single source for pre-filled text: the campaign builder starts
 * new campaigns with these as real, editable values, and the worker, preview
 * and detail page fall back to them when a saved campaign has no text of its
 * own. Written in the owner's DM voice (short, warm, English, 🙌 ⬇️), learned
 * from their own outgoing Instagram DMs.
 *
 * Button labels must stay within Instagram's 20-character button title limit.
 */
export const CAMPAIGN_DEFAULTS = {
  dmMessage: "Yo thanks for commenting {username}! 🙌\n\nHere's the guide I mentioned ⬇️",
  linkButtonLabel: "Get the guide",
  secondaryButtonLabel: "Open link",
  /** DM body used when the owner's message is only a {link} placeholder. */
  linkIntro: "Here you go ⬇️",

  openingDmMessage:
    "Hey {username}! Thanks for commenting 🙌\n\nTap the button below and I'll send it over ⬇️",
  openingDmButtonLabel: "Send it to me",

  followPromptMessage:
    "Hey {username}! Almost there 🙌\n\nFollow me first, then tap the button below and I'll send it straight to you ⬇️",
  followPromptButtonLabel: "Done, I followed ✅",

  publicReplyMessages: [
    "Sent! Check your DMs 📩",
    "Done! Check your inbox 🙌",
    "Just DM'd you, enjoy ⬇️",
  ],

  followUpMessage:
    "Hope the guide helps! 🙌 If you have any questions, just reply here, I read every message.",

  // Reminder DMs (docs/reminders.md). {item} is what the person asked for.
  itemFallback: "the link you asked for",
  followReminderMessage:
    "Hey {username}! Do you still want {item}? 👀\n\nJust follow me, then tap the button below and I'll send it over ⬇️",
  followReminderDelayMinutes: 180,
  linkReminderMessage:
    "Hey {username}! I see you haven't opened {item} yet, don't forget it 👇\n\nTap it first and watch it when you're free. After 24 hours I can't send it to you anymore 🙏",
  linkReminderDelayMinutes: 1200,
} as const;
