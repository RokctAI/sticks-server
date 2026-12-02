# When someone is upset with a Stick

Goal: people should not end up swearing at their Sticks, and when they do, the Stick handles it well.
We never block, scold or filter what the owner types.

## What exists today
Nothing. No anger handling in the default instructions, no feedback button on Stick answers, no filter on
Stick-to-Stick or customer messages.

## Slices
1. **Calm reply (this PR).** One line in `templates/stick-defaults.md` (and its copy in `first-boot.ts`):
   stay calm, say sorry in one line, fix it or ask one clear question, offer another Stick or a person when
   it keeps going wrong, never repeat swearing to other Sticks or customers. Every Stick gets it at next boot.
2. **"That was wrong" button.** One tap beside every Stick answer in the Sticks app. Sends a short note back
   to the Stick ("The owner marked your last answer wrong") so it apologises and retries, and counts it per
   Stick. UI goes to Ray with a picture first; any sheet uses the shared sheet.
3. **Repeated bad answers.** After three "wrong" marks or upset messages in one chat, the app offers
   "Try another Stick" or "Ask a person". Counts live in the engine overlay, not the app.
4. **Outgoing filter.** Swear words stripped from Stick-to-Stick and customer-facing messages only
   (overlay hook on send). The owner's own text is never changed.
