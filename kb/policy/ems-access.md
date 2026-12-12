# EMS portal access (https://ems.cyart.io)

EMS is the official platform for attendance (clock in / clock out), daily plans, task updates, end-of-day reports and leave records.

## First login: /link
1. In the Discord server type `/link`.
2. The bot replies privately with the portal link, your login email and a temporary password.
3. Sign in at https://ems.cyart.io and set your own password.
- The temporary password expires 48 hours after it is issued.
- Run `/link` from the Discord account you registered in the intern form.
- "Verify my details": enter the email and phone number from your intern form.
- "Not on the intern roster": choose "I filled the form"; your request is reviewed.
- "Already linked": use `/reset-password`.
- "Too many tries": wait a while, then try again.

## Forgotten password: /reset-password
Type `/reset-password` in the server and enter your portal email. A new temporary password is sent privately.
- Up to two resets per day.
- A reset signs you out on all devices.

## Login keeps looping
Hard-reload the page with Ctrl + Shift + R.

## Still not working
If `/link` and `/reset-password` both fail, reply in your ticket with your registered email and the exact error message; it is passed to the Manager.

Never share your password or screenshots of the bot's reply.
