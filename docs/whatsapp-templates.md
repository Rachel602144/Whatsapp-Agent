# WhatsApp message templates to submit

WhatsApp only lets a business send free-form messages within **24 hours of the guest's last message**. Anything later needs a template that Meta has approved. The bot works without templates, but these features then stop working outside the 24-hour window:

| Feature | Without a template |
| --- | --- |
| Check-in reminder (day before) | Sent only if the guest wrote in the last 24 hours |
| Site visit / call reminder | Same |
| Team alerts to staff numbers | Delivered only to staff who messaged the business number in the last 24 hours |
| Follow-up after 24 hours | Skipped (follow-ups inside 24 hours work without a template) |

Create these in **WhatsApp Manager → Message templates → Create template**. You can also ask Claude Desktop to do it through Meta's official *WhatsApp Business Tools* MCP connector, which handles templates. Once a template is approved, enter its exact name in **Settings → WhatsApp templates**.

The variable order below matches what the code sends. Don't reorder `{{1}}`, `{{2}}` and `{{3}}`.

---

## 1. Check-in reminder

- **Name:** `checkin_reminder`
- **Category:** Utility
- **Language:** English (`en`)
- **Body:**

  ```
  Hi {{1}}, this is a reminder that your check-in at {{3}} is on {{2}}. Please confirm your arrival.
  ```
  Sample values: `Rahul`, `Sat, 12 Dec 2026`, `V2 Paradise Resort and Villas`
- **Buttons (Quick reply, in this order):** `Confirm`, `Need changes`

The code attaches payloads `CHECKIN_CONFIRM:<booking id>` and `CHECKIN_CHANGE:<booking id>` to the two buttons, so taps are handled automatically.

## 2. Site visit / call reminder

- **Name:** `visit_reminder`
- **Category:** Utility
- **Language:** English (`en`)
- **Body:**

  ```
  Hi {{1}}, a reminder of your {{2}} with V2 Paradise Resort and Villas on {{3}}. Please confirm or reschedule.
  ```
  Sample values: `Neha`, `site visit`, `Sat, 14 Feb 2027, 11:00 am`
- **Buttons (Quick reply, in this order):** `Confirm`, `Reschedule`

## 3. Team alert

- **Name:** `team_alert`
- **Category:** Utility
- **Language:** English (`en`)
- **Body:**

  ```
  New update from the V2 Paradise booking assistant: {{1}}. Details: {{2}}. Please check the dashboard.
  ```
  Sample values: `New lead: Rahul (+919812345678)`, `First message: rooms for Saturday`

Meta may decide this one is not "utility" because staff are not customers. If it's rejected or recategorised, a free alternative is for each staff member to send the business number any message once a day. That keeps their 24-hour window open, so alerts arrive as normal messages.

## 4. Follow-up after 24 hours (optional)

- **Name:** `booking_follow_up`
- **Category:** Marketing (it nudges a sale, so Meta will treat it as marketing, which is the most expensive category)
- **Language:** English (`en`)
- **Body:**

  ```
  Hi {{1}}, thank you for your interest in {{2}}. Would you like us to hold your preferred dates? Reply here and we will help you right away.
  ```
  Sample values: `Rahul`, `V2 Paradise Resort and Villas`

Leave this empty in Settings if you don't want paid follow-ups. Follow-ups inside the 24-hour window are written by Claude and don't need it.

---

### Notes

- Hinglish wording in templates is usually submitted under English (`en`). Meta reviews every template and may ask for changes. I can't guarantee approval.
- Template variables can't contain line breaks. The code flattens them automatically.
- Payments: the WhatsApp **order card** (`order_details`) is a normal interactive message inside the 24-hour window, so it needs no template.
